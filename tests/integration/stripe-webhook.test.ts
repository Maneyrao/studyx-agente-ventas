import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { NextRequest } from 'next/server';
import { sql } from '@/lib/db/orchestrator';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { reservePayment } from '@/features/payments/application/reserve-payment';
import { createCheckout } from '@/features/payments/application/create-checkout';
import { FakePaymentProvider } from '@/features/payments/adapters/fake-payment-provider';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { processStripeWebhook, recoverSandboxCheckout } from '@/features/payments/application/process-stripe-webhook';
import {
  reservePaymentLink,
  reserveStripeVerificationLink,
} from '@/features/payments/application/reserve-payment-link';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end();await sql.end(); });
const deferredWebhookWork=vi.hoisted(()=>[] as Array<()=>Promise<void>>);
vi.mock('next/server',async importOriginal=>({
  ...await importOriginal<typeof import('next/server')>(),after:(work:()=>Promise<void>)=>{deferredWebhookWork.push(work);},
}));

const WEBHOOK_SECRET = 'whsec_test_secret_for_vitest';
const stripe = new Stripe('sk_test_dummy_key_never_used_for_network');

async function paymentFixture() {
  const workspaces = await db!<Array<{ id: string }>>`
    INSERT INTO workspaces (slug, display_name)
    VALUES (${`test-wh-${randomUUID().slice(0, 8)}`}, 'Webhook Test') RETURNING id
  `;
  const contacts = await db!<Array<{ id: string }>>`
    INSERT INTO contacts (phone, status, channel_origin)
    VALUES (${`+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`}, 'prospecto', 'whatsapp')
    RETURNING id
  `;
  const offerings = await db!<Array<{ id: string }>>`
    INSERT INTO offerings (
      workspace_id, code, display_name, offering_type, status, description,
      price_type, price_amount, currency, billing_interval
    ) VALUES (
      ${workspaces[0].id}::uuid, ${`OFF-${randomUUID().slice(0, 8)}`}, 'Curso', 'course',
      'active', 'desc', 'fixed', '150000.00', 'ARS', 'one_time'
    ) RETURNING id
  `;
  await db!`
    INSERT INTO offering_payment_configs (offering_id, provider, stripe_price_id, checkout_mode, environment)
    VALUES (${offerings[0].id}::uuid, 'stripe', 'price_test', 'payment', 'test')
  `;
  const reserved = await reservePayment(db!, {
    workspace_id: workspaces[0].id,
    contact_id: contacts[0].id,
    offering_id: offerings[0].id,
    idempotency_key: `reserve:${randomUUID()}`,
  });
  return {
    workspaceId: workspaces[0].id,
    contactId: contacts[0].id,
    offeringId: offerings[0].id,
    paymentId: reserved.payment_id,
  };
}

async function pendingPaymentFixture() {
  const fixture = await paymentFixture();
  const checkout = await createCheckout(
    db!,
    { payment_id: fixture.paymentId },
    { provider: new FakePaymentProvider() }
  );
  return { ...fixture, sessionId: checkout.provider_session_id! };
}

function sessionEvent(input: {
  eventId?: string;
  type: string;
  sessionId: string;
  paymentId: string;
  workspaceId: string;
  offeringId: string;
  paymentStatus?: 'paid' | 'unpaid';
  amountTotalCents?: number;
  currency?: string;
  useClientReference?: boolean;
  mode?: 'payment' | 'subscription';
  livemode?: boolean;
}) {
  return JSON.stringify({
    id: input.eventId ?? `evt_${randomUUID().replaceAll('-', '')}`,
    object: 'event',
    livemode: input.livemode ?? false,
    type: input.type,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        object: 'checkout.session',
        id: input.sessionId,
        client_reference_id: input.useClientReference ? input.paymentId : null,
        mode: input.mode,
        payment_status: input.paymentStatus ?? 'paid',
        amount_total: input.amountTotalCents ?? 15_000_000,
        currency: (input.currency ?? 'ars').toLowerCase(),
        metadata: input.useClientReference ? {} : {
          payment_id: input.paymentId,
          workspace_id: input.workspaceId,
          offering_id: input.offeringId,
        },
      },
    },
  });
}

function signed(payload: string) {
  return stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
}

async function deliver(payload: string, signature: string | null) {
  return processStripeWebhook(payload, signature, {
    db: db!,
    stripe,
    webhookSecret: WEBHOOK_SECRET,
  });
}

async function paymentStatus(paymentId: string) {
  const rows = await db!<Array<{ status: string }>>`
    SELECT status FROM payments WHERE id = ${paymentId}::uuid
  `;
  return rows[0].status;
}

async function fulfillmentCount(paymentId: string) {
  const rows = await db!<Array<{ n: string }>>`
    SELECT count(*)::text AS n FROM fulfillment_jobs WHERE payment_id = ${paymentId}::uuid
  `;
  return Number(rows[0].n);
}

run('stripe payment webhook', () => {
  it('verifies raw signed HTTP callbacks and keeps one fulfillment after replay and out-of-order expiry', async () => {
    const fixture=await pendingPaymentFixture();
    vi.stubEnv('STRIPE_WEBHOOK_SECRET',WEBHOOK_SECRET);
    vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');}));
    try {
      const {POST}=await import('@/app/api/webhooks/payments/stripe/route');
      const callback=async(payload:string,signature=signed(payload))=>POST(new NextRequest('http://localhost/api/webhooks/payments/stripe',{
        method:'POST',headers:{'stripe-signature':signature,'content-type':'application/json'},body:payload,
      }));
      const paid=sessionEvent({type:'checkout.session.completed',...fixture});
      expect((await callback(paid,signed(paid+' '))).status).toBe(400);
      expect(await paymentStatus(fixture.paymentId)).toBe('pending');
      expect(await fulfillmentCount(fixture.paymentId)).toBe(0);
      expect((await callback(paid)).status).toBe(200);
      expect((await callback(paid)).status).toBe(200);
      const expired=sessionEvent({type:'checkout.session.expired',...fixture,paymentStatus:'unpaid'});
      expect((await callback(expired)).status).toBe(200);
      expect(await paymentStatus(fixture.paymentId)).toBe('paid');
      expect(await fulfillmentCount(fixture.paymentId)).toBe(1);
      expect(deferredWebhookWork.length).toBeGreaterThan(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(await db!`SELECT id FROM central_enrollments WHERE payment_id=${fixture.paymentId}::uuid`).toHaveLength(0);
    } finally {vi.unstubAllEnvs();vi.unstubAllGlobals();deferredWebhookWork.length=0;}
  });
  it.each([
    ['monthly_12', 3000, 'subscription'],
    ['monthly_6', 6000, 'subscription'],
    ['one_time', 36000, 'payment'],
  ] as const)('correlates sandbox %s with its customer, course and first payment', async (plan, cents, mode) => {
    const fixture = await paymentFixture();
    const input = {
      workspace_id: fixture.workspaceId, contact_id: fixture.contactId, offering_id: fixture.offeringId,
      plan_code: plan, idempotency_key: `sandbox:${randomUUID()}`,
      payment_link_url: `https://buy.stripe.com/test_${plan}`,
    };
    const reserved = await reservePaymentLink(db!, input);
    expect(new URL(reserved.url).searchParams.get('client_reference_id')).toBe(reserved.payment_id);
    expect(await reservePaymentLink(db!, input)).toEqual(reserved);
    await expect(reservePaymentLink(db!, { ...input, payment_link_url: 'https://buy.stripe.com/live_link' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    const row = await db!`
      SELECT contact_id, offering_id, environment FROM payments WHERE id = ${reserved.payment_id}::uuid
    `;
    expect(row[0]).toMatchObject({ contact_id: fixture.contactId, offering_id: fixture.offeringId, environment: 'test' });
    const payload = sessionEvent({
      ...fixture, paymentId: reserved.payment_id, sessionId: `cs_test_${randomUUID()}`,
      type: 'checkout.session.completed', amountTotalCents: cents, currency: 'usd', mode, useClientReference: true,
    });
    // Simultaneous delivery plus subsequent retries must produce a single job.
    const results = await Promise.all(Array.from({ length: 4 }, () => deliver(payload, signed(payload))));
    expect(results.every(result => result.status === 200)).toBe(true);
    expect(await paymentStatus(reserved.payment_id)).toBe('paid');
    expect(await fulfillmentCount(reserved.payment_id)).toBe(1);
  });

  it.each(['test', 'live'] as const)('ignores a signed event from the opposite environment before attaching a session (%s)', async environment => {
    const fixture = await paymentFixture();
    const reserved = await reservePaymentLink(db!, {
      workspace_id: fixture.workspaceId, contact_id: fixture.contactId, offering_id: fixture.offeringId,
      plan_code: 'one_time', idempotency_key: `env:${randomUUID()}`,
      payment_link_url: environment === 'test' ? 'https://buy.stripe.com/test_link' : 'https://buy.stripe.com/live_link',
    });
    const payload = sessionEvent({
      ...fixture, paymentId: reserved.payment_id, sessionId: `cs_${randomUUID()}`,
      type: 'checkout.session.completed', amountTotalCents: 36000, currency: 'usd', mode: 'payment',
      useClientReference: true, livemode: environment === 'test',
    });
    const result = await deliver(payload, signed(payload));
    expect(result.body).toEqual({ outcome: 'environment_mismatch' });
    expect(result.verifiedPaymentId).toBeUndefined();
    const row = await db!`
      SELECT status, provider_session_id FROM payments WHERE id = ${reserved.payment_id}::uuid
    `;
    expect(row[0]).toMatchObject({ status: 'reserved', provider_session_id: null });
    expect(await fulfillmentCount(reserved.payment_id)).toBe(0);
  });

  it('rejects a live event at the sandbox endpoint before any database call', async () => {
    const payload = sessionEvent({
      type: 'checkout.session.completed', sessionId: 'cs_live', paymentId: randomUUID(),
      workspaceId: randomUUID(), offeringId: randomUUID(), livemode: true,
    });
    const result = await processStripeWebhook(payload, signed(payload), {
      db: (() => { throw new Error('Database must not be touched'); }) as unknown as NonNullable<typeof db>,
      stripe, webhookSecret: WEBHOOK_SECRET, expectedEnvironment: 'test',
    });
    expect(result.body).toEqual({ outcome: 'environment_mismatch' });
  });

  it('recovers only the matching sandbox purchase and deduplicates a later signed webhook', async () => {
    const fixture = await paymentFixture();
    await db!`UPDATE contacts SET email='test@example.org' WHERE id=${fixture.contactId}::uuid`;
    const reserved = await reservePaymentLink(db!, {
      workspace_id: fixture.workspaceId, contact_id: fixture.contactId, offering_id: fixture.offeringId,
      plan_code: 'one_time', idempotency_key: randomUUID(), payment_link_url: 'https://buy.stripe.com/test_link',
    });
    const session = { id: 'cs_test_' + randomUUID(), status: 'complete', payment_status: 'paid', livemode: false,
      payment_link: 'plink_test', client_reference_id: reserved.payment_id, currency: 'usd', amount_total: 36000,
      mode: 'payment', customer_details: { email: 'test@example.org' } };
    const event = { id: 'evt_' + randomUUID(), type: 'checkout.session.completed', livemode: false, data: { object: session } };
    const api = { events: { retrieve: async () => event },
      checkout: { sessions: { retrieve: async () => session } },
      paymentLinks: { retrieve: async () => ({ url: 'https://buy.stripe.com/test_link', livemode: false }) } } as unknown as Stripe;
    const input = { eventId: event.id, paymentId: reserved.payment_id, contactId: fixture.contactId };
    const recover = (contactId = input.contactId) => recoverSandboxCheckout({ db: db!, stripe: api }, { ...input, contactId });
    await expect(recover(randomUUID())).rejects.toThrow('SANDBOX_PAYMENT_MISMATCH');
    event.livemode = true;
    await expect(recover()).rejects.toThrow('UNEXPECTED_STRIPE_EVENT');
    event.livemode = false;
    session.amount_total = 1;
    await expect(recover()).rejects.toThrow('SANDBOX_PAYMENT_MISMATCH');
    expect(await paymentStatus(input.paymentId)).toBe('reserved');
    session.amount_total = 36000;
    await expect(recover()).resolves.toMatchObject({ verifiedPaymentId: input.paymentId });
    const payload = JSON.stringify(event);
    await expect(deliver(payload, signed(payload))).resolves.toMatchObject({ body: { outcome: 'duplicate', status: 'paid' } });
    expect(await fulfillmentCount(input.paymentId)).toBe(1);
  });

  it('correlates a shared Payment Link by client_reference_id and applies its first paid charge', async () => {
    const fixture = await paymentFixture();
    const reserved = await reservePaymentLink(db!, {
      workspace_id: fixture.workspaceId,
      contact_id: (await db!<Array<{ contact_id: string }>>`
        SELECT contact_id FROM payments WHERE id = ${fixture.paymentId}::uuid
      `)[0].contact_id,
      offering_id: fixture.offeringId,
      plan_code: 'one_time',
      idempotency_key: `payment-link:${randomUUID()}`,
      payment_link_url: 'https://buy.stripe.com/test_link',
    });
    const payload = sessionEvent({
      type: 'checkout.session.completed',
      sessionId: `cs_payment_link_${randomUUID().slice(0, 8)}`,
      paymentId: reserved.payment_id,
      workspaceId: fixture.workspaceId,
      offeringId: fixture.offeringId,
      amountTotalCents: 36_000,
      currency: 'usd',
      useClientReference: true,
      mode: 'payment',
    });

    const result = await deliver(payload, signed(payload));
    expect(result).toMatchObject({ status: 200, body: { outcome: 'applied', status: 'paid' } });
    expect(await paymentStatus(reserved.payment_id)).toBe('paid');
    expect(await fulfillmentCount(reserved.payment_id)).toBe(1);
  });

  it('recovers a Payment Link payment whose attachment was cut after the session UPDATE (X-01)', async () => {
    const fixture = await paymentFixture();
    const contact = await db!<Array<{ contact_id: string }>>`
      SELECT contact_id FROM payments WHERE id = ${fixture.paymentId}::uuid
    `;
    const reserved = await reservePaymentLink(db!, {
      workspace_id: fixture.workspaceId,
      contact_id: contact[0].contact_id,
      offering_id: fixture.offeringId,
      plan_code: 'one_time',
      idempotency_key: `payment-link:${randomUUID()}`,
      payment_link_url: 'https://buy.stripe.com/test_link',
    });
    const sessionId = `cs_cut_${randomUUID().slice(0, 8)}`;
    // Simulate a crash after `checkout_creation_started` + the session UPDATE, before `checkout_created`.
    await recordPaymentEvent(db!, {
      payment_id: reserved.payment_id, provider: 'internal',
      provider_event_id: `internal:webhook_checkout_started:${sessionId}`,
      event: { type: 'checkout_creation_started' }, payload: {},
    });
    await db!`UPDATE payments SET provider_session_id = ${sessionId} WHERE id = ${reserved.payment_id}::uuid`;
    expect(await paymentStatus(reserved.payment_id)).toBe('creating_checkout');

    const payload = sessionEvent({
      type: 'checkout.session.completed', sessionId, paymentId: reserved.payment_id,
      workspaceId: fixture.workspaceId, offeringId: fixture.offeringId,
      amountTotalCents: 36_000, currency: 'usd', useClientReference: true, mode: 'payment',
    });
    const result = await deliver(payload, signed(payload));
    expect(result).toMatchObject({ status: 200, body: { outcome: 'applied', status: 'paid' } });
    expect(await paymentStatus(reserved.payment_id)).toBe('paid');
    expect(await fulfillmentCount(reserved.payment_id)).toBe(1);
  });

  it('correlates the operator-only USD 0.50 verification link without exposing a public plan', async () => {
    const fixture = await paymentFixture();
    const contact = await db!<Array<{ contact_id: string }>>`
      SELECT contact_id FROM payments WHERE id = ${fixture.paymentId}::uuid
    `;
    const reserved = await reserveStripeVerificationLink(db!, {
      workspace_id: fixture.workspaceId,
      contact_id: contact[0].contact_id,
      offering_id: fixture.offeringId,
      idempotency_key: `stripe-verification:${randomUUID()}`,
      payment_link_url: 'https://buy.stripe.com/internal-verification',
    });
    const payload = sessionEvent({
      type: 'checkout.session.completed',
      sessionId: `cs_verification_${randomUUID().slice(0, 8)}`,
      livemode: true,
      paymentId: reserved.payment_id,
      workspaceId: fixture.workspaceId,
      offeringId: fixture.offeringId,
      amountTotalCents: 50,
      currency: 'usd',
      useClientReference: true,
      mode: 'payment',
    });

    const result = await deliver(payload, signed(payload));
    expect(result).toMatchObject({
      status: 200,
      body: { outcome: 'applied', status: 'paid' },
      verifiedPaymentId: reserved.payment_id,
    });
    const row = await db!<Array<{ plan_code: string | null; amount: string }>>`
      SELECT plan_code, amount::text AS amount FROM payments WHERE id = ${reserved.payment_id}::uuid
    `;
    expect(row).toEqual([{ plan_code: null, amount: '0.50' }]);
  });

  it('rejects a missing or invalid signature without touching the ledger', async () => {
    const fixture = await pendingPaymentFixture();
    const payload = sessionEvent({ type: 'checkout.session.completed', ...fixture });

    const missing = await deliver(payload, null);
    expect(missing.status).toBe(400);

    const invalid = await deliver(payload, 't=1,v1=deadbeef');
    expect(invalid.status).toBe(400);

    expect(await paymentStatus(fixture.paymentId)).toBe('pending');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(0);
  });

  it('a completed paid session marks paid and enqueues exactly one fulfillment job', async () => {
    const fixture = await pendingPaymentFixture();
    const payload = sessionEvent({ type: 'checkout.session.completed', ...fixture });

    const result = await deliver(payload, signed(payload));
    expect(result.status).toBe(200);
    expect(await paymentStatus(fixture.paymentId)).toBe('paid');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(1);
  });

  it('replaying the same webhook 10 times never duplicates payment or fulfillment', async () => {
    const fixture = await pendingPaymentFixture();
    const payload = sessionEvent({ type: 'checkout.session.completed', ...fixture });
    const signature = signed(payload);

    for (let i = 0; i < 10; i++) {
      const result = await deliver(payload, signature);
      expect(result.status).toBe(200);
    }
    expect(await paymentStatus(fixture.paymentId)).toBe('paid');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(1);
  });

  it('a completed session with payment_status unpaid stays pending until the async payment succeeds', async () => {
    const fixture = await pendingPaymentFixture();
    const completedUnpaid = sessionEvent({
      type: 'checkout.session.completed', paymentStatus: 'unpaid', ...fixture,
    });
    await deliver(completedUnpaid, signed(completedUnpaid));
    expect(await paymentStatus(fixture.paymentId)).toBe('pending');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(0);

    const succeeded = sessionEvent({
      type: 'checkout.session.async_payment_succeeded', ...fixture,
    });
    await deliver(succeeded, signed(succeeded));
    expect(await paymentStatus(fixture.paymentId)).toBe('paid');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(1);
  });

  it('an async payment failure closes the payment as failed', async () => {
    const fixture = await pendingPaymentFixture();
    const failed = sessionEvent({
      type: 'checkout.session.async_payment_failed', paymentStatus: 'unpaid', ...fixture,
    });
    await deliver(failed, signed(failed));
    expect(await paymentStatus(fixture.paymentId)).toBe('failed');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(0);
  });

  it('an expired session closes the payment; out-of-order expiry never regresses paid', async () => {
    const fixture = await pendingPaymentFixture();
    const paid = sessionEvent({ type: 'checkout.session.completed', ...fixture });
    await deliver(paid, signed(paid));

    const expired = sessionEvent({ type: 'checkout.session.expired', paymentStatus: 'unpaid', ...fixture });
    const result = await deliver(expired, signed(expired));
    expect(result.status).toBe(200);
    expect(await paymentStatus(fixture.paymentId)).toBe('paid');

    const fresh = await pendingPaymentFixture();
    const freshExpired = sessionEvent({ type: 'checkout.session.expired', paymentStatus: 'unpaid', ...fresh });
    await deliver(freshExpired, signed(freshExpired));
    expect(await paymentStatus(fresh.paymentId)).toBe('expired');
  });

  it('a manipulated amount or currency never marks paid', async () => {
    const wrongAmount = await pendingPaymentFixture();
    const tampered = sessionEvent({
      type: 'checkout.session.completed', amountTotalCents: 100, ...wrongAmount,
    });
    await deliver(tampered, signed(tampered));
    expect(await paymentStatus(wrongAmount.paymentId)).toBe('pending');
    expect(await fulfillmentCount(wrongAmount.paymentId)).toBe(0);

    const wrongCurrency = await pendingPaymentFixture();
    const tamperedCurrency = sessionEvent({
      type: 'checkout.session.completed', currency: 'usd', ...wrongCurrency,
    });
    await deliver(tamperedCurrency, signed(tamperedCurrency));
    expect(await paymentStatus(wrongCurrency.paymentId)).toBe('pending');
  });

  it('a session id that does not match the payment is ignored fail-closed', async () => {
    const fixture = await pendingPaymentFixture();
    const foreign = sessionEvent({
      type: 'checkout.session.completed',
      ...fixture,
      sessionId: `cs_foreign_${randomUUID().slice(0, 8)}`,
    });
    const result = await deliver(foreign, signed(foreign));
    expect(result.status).toBe(200);
    expect(await paymentStatus(fixture.paymentId)).toBe('pending');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(0);
  });

  it('resolves a creation_ambiguous payment when the session webhook arrives', async () => {
    const fixture = await paymentFixture();
    // The checkout call died with an unknown outcome: no session persisted.
    const provider = new FakePaymentProvider();
    provider.failNextWith(Object.assign(new Error('timeout'), { name: 'AmbiguousCheckoutError', code: 'PROVIDER_TIMEOUT' }));
    await db!`
      UPDATE payments SET status = 'creating_checkout' WHERE id = ${fixture.paymentId}::uuid
    `;
    await db!`
      UPDATE payments SET status = 'creation_ambiguous' WHERE id = ${fixture.paymentId}::uuid
    `;

    const payload = sessionEvent({
      type: 'checkout.session.completed',
      sessionId: `cs_recovered_${randomUUID().slice(0, 8)}`,
      paymentId: fixture.paymentId,
      workspaceId: fixture.workspaceId,
      offeringId: fixture.offeringId,
    });
    const result = await deliver(payload, signed(payload));
    expect(result.status).toBe(200);
    expect(await paymentStatus(fixture.paymentId)).toBe('paid');
    expect(await fulfillmentCount(fixture.paymentId)).toBe(1);
  });

  it('an unrelated event type is acknowledged without touching the ledger', async () => {
    const fixture = await pendingPaymentFixture();
    const payload = JSON.stringify({
      id: `evt_${randomUUID().replaceAll('-', '')}`,
      object: 'event',
      type: 'invoice.created',
      data: { object: { object: 'invoice', id: 'in_123' } },
    });
    const result = await deliver(payload, signed(payload));
    expect(result.status).toBe(200);
    expect(await paymentStatus(fixture.paymentId)).toBe('pending');
  });
});
