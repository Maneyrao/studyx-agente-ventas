import { randomUUID } from 'node:crypto';
import type Stripe from 'stripe';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import {
  loadSandboxReconcilerStripe, reconcileSandboxPayments, resetSandboxReconcilerWarningForTests,
} from '@/features/payments/application/reconcile-sandbox-payments';
import { logger } from '@/lib/observability/structured-log';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
afterEach(() => { vi.restoreAllMocks(); });

const LINK = 'https://buy.stripe.com/test_link';

async function reservedPayment(email = 'test@example.org') {
  const [workspace] = await db!<Array<{ id: string }>>`INSERT INTO workspaces (slug, display_name)
    VALUES (${`recon-${randomUUID().slice(0, 8)}`}, 'Recon') RETURNING id`;
  const [contact] = await db!<Array<{ id: string }>>`INSERT INTO contacts (phone, status, channel_origin, email)
    VALUES (${`+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`}, 'prospecto', 'whatsapp', ${email}) RETURNING id`;
  const [offering] = await db!<Array<{ id: string }>>`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status,
      description, price_type, price_amount, currency, billing_interval)
    VALUES (${workspace.id}::uuid, ${`OFF-${randomUUID().slice(0, 8)}`}, 'Curso', 'course', 'active', 'desc', 'fixed', '360.00', 'USD', 'one_time') RETURNING id`;
  await db!`INSERT INTO offering_payment_configs (offering_id, provider, stripe_price_id, checkout_mode, environment)
    VALUES (${offering.id}::uuid, 'stripe', 'price_test', 'payment', 'test')`;
  const reserved = await reservePaymentLink(db!, {
    workspace_id: workspace.id, contact_id: contact.id, offering_id: offering.id,
    plan_code: 'one_time', idempotency_key: randomUUID(), payment_link_url: LINK,
  });
  return { paymentId: reserved.payment_id, contactId: contact.id };
}
const age = (paymentId: string, minutes: number) =>
  db!`UPDATE payments SET created_at = now() - make_interval(mins => ${minutes}) WHERE id = ${paymentId}::uuid`;
const status = async (paymentId: string) => (await db!`SELECT status FROM payments WHERE id=${paymentId}::uuid`)[0].status;

function fakeStripe(paymentId: string, email = 'test@example.org') {
  const session = { id: 'cs_test_' + randomUUID(), status: 'complete', payment_status: 'paid', livemode: false,
    payment_link: 'plink_test', client_reference_id: paymentId, currency: 'usd', amount_total: 36000,
    mode: 'payment', customer_details: { email } };
  const event = { id: 'evt_' + randomUUID(), type: 'checkout.session.completed', livemode: false, data: { object: session } };
  const noise = { id: 'evt_' + randomUUID(), type: 'checkout.session.completed', livemode: false,
    data: { object: { ...session, id: 'cs_other', client_reference_id: randomUUID() } } };
  const list = vi.fn(async () => ({ data: [noise, event], has_more: false }));
  const api = { events: { list, retrieve: async () => event },
    checkout: { sessions: { retrieve: async () => session } },
    paymentLinks: { retrieve: async () => ({ url: LINK, livemode: false }) } } as unknown as Stripe;
  return { api, list, event };
}

run('sandbox payment reconciler', () => {
  it('recovers a reserved payment older than 15 minutes from Stripe events, once', async () => {
    const f = await reservedPayment();
    await age(f.paymentId, 30);
    const { api, list } = fakeStripe(f.paymentId);
    const onRecovered = vi.fn(async () => undefined);
    const first = await reconcileSandboxPayments({ db: db!, stripe: api, onRecovered });
    expect(first).toMatchObject({ matched: 1, recovered: 1, errors: 0 });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ type: 'checkout.session.completed', created: { gte: expect.any(Number) } }));
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith(f.paymentId);
    expect(await status(f.paymentId)).toBe('paid');
    expect(await db!`SELECT 1 FROM fulfillment_jobs WHERE payment_id=${f.paymentId}::uuid`).toHaveLength(1);
    // No longer reserved: a second sweep finds nothing to do.
    expect(await reconcileSandboxPayments({ db: db!, stripe: api, onRecovered })).toMatchObject({ matched: 0, recovered: 0 });
    expect(onRecovered).toHaveBeenCalledOnce();
  });

  it('leaves a payment younger than 15 minutes alone', async () => {
    const f = await reservedPayment();
    await age(f.paymentId, 5);
    const { api } = fakeStripe(f.paymentId);
    expect(await reconcileSandboxPayments({ db: db!, stripe: api })).toMatchObject({ recovered: 0 });
    expect(await status(f.paymentId)).toBe('reserved');
  });

  it('logs and skips, without failing, when the Stripe email differs from the registration email', async () => {
    const f = await reservedPayment();
    await age(f.paymentId, 30);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { api } = fakeStripe(f.paymentId, 'other@example.org');
    expect(await reconcileSandboxPayments({ db: db!, stripe: api })).toMatchObject({ email_mismatch: 1, recovered: 0, errors: 0 });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'payments.sandbox_reconciler.email_mismatch', payment_id: f.paymentId }));
    expect(await status(f.paymentId)).toBe('reserved');
  });

  it('does not let email mismatches consume the recovery limit', async () => {
    const mismatched = await reservedPayment('registered@example.org');
    const good = await reservedPayment();
    await age(mismatched.paymentId, 30);
    await age(good.paymentId, 30);
    const bad = fakeStripe(mismatched.paymentId, 'someone-else@example.org');
    const ok = fakeStripe(good.paymentId);
    const api = { ...ok.api, events: { list: async () => ({ data: [bad.event, ok.event], has_more: false }), retrieve: async () => ok.event } } as unknown as Stripe;
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const result = await reconcileSandboxPayments({ db: db!, stripe: api, batchSize: 1 });
    expect(result).toMatchObject({ email_mismatch: 1, recovered: 1 });
    expect(await status(good.paymentId)).toBe('paid');
  });

  it('stops before the next recovery when the time budget is gone', async () => {
    const f = await reservedPayment();
    await age(f.paymentId, 30);
    const { api } = fakeStripe(f.paymentId);
    const result = await reconcileSandboxPayments({ db: db!, stripe: api, hasBudget: () => false });
    expect(result).toMatchObject({ recovered: 0 });
    expect(await status(f.paymentId)).toBe('reserved');
  });

  it('counts a failed verification and keeps going', async () => {
    const f = await reservedPayment();
    await age(f.paymentId, 30);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const { api } = fakeStripe(f.paymentId);
    (api as unknown as { paymentLinks: { retrieve: () => Promise<unknown> } }).paymentLinks.retrieve = async () => ({ url: 'https://buy.stripe.com/other', livemode: false });
    expect(await reconcileSandboxPayments({ db: db!, stripe: api })).toMatchObject({ recovered: 0, errors: 1 });
    expect(await status(f.paymentId)).toBe('reserved');
  });
});

describe('sandbox reconciler configuration', () => {
  it('does nothing and logs once without a test-mode key', () => {
    resetSandboxReconcilerWarningForTests();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(loadSandboxReconcilerStripe({})).toBeNull();
    expect(loadSandboxReconcilerStripe({ STRIPE_SANDBOX_SECRET_KEY: 'sk_live_abc' })).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(loadSandboxReconcilerStripe({ STRIPE_SANDBOX_SECRET_KEY: 'sk_test_abc' })).not.toBeNull();
    expect(loadSandboxReconcilerStripe({ STRIPE_SANDBOX_SECRET_KEY: 'rk_test_abc' })).not.toBeNull();
  });
});
