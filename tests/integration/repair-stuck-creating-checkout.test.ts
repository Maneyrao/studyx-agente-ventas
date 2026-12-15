import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Stripe from 'stripe';
import { sql } from '@/lib/db/orchestrator';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { processStripeWebhook } from '@/features/payments/application/process-stripe-webhook';
import { repairStuckCreatingCheckout } from '@/features/payments/application/repair-stuck-creating-checkout';
import { lockPaymentSaleV1, paymentSaleScopeV1 } from '@/features/payments/application/negotiation-payment-state';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
const SECRET = 'whsec_test_secret_for_vitest';
const stripe = new Stripe('sk_test_dummy_key_never_used_for_network');

async function stuckPayment(evidence: { session?: string; paymentStatus?: string } = {}) {
  const [w] = await db!<Array<{ id: string }>>`INSERT INTO workspaces (slug, display_name)
    VALUES (${`test-rp-${randomUUID().slice(0, 8)}`}, 'Repair') RETURNING id`;
  const [c] = await db!<Array<{ id: string }>>`INSERT INTO contacts (phone, status, channel_origin)
    VALUES (${`+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`}, 'prospecto', 'whatsapp') RETURNING id`;
  const [o] = await db!<Array<{ id: string }>>`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status,
      description, price_type, price_amount, currency, billing_interval)
    VALUES (${w.id}::uuid, ${`OFF-${randomUUID().slice(0, 8)}`}, 'Curso', 'course', 'active', 'd', 'fixed', '150000.00', 'ARS', 'one_time')
    RETURNING id`;
  await db!`INSERT INTO offering_payment_configs (offering_id, provider, stripe_price_id, checkout_mode, environment)
    VALUES (${o.id}::uuid, 'stripe', 'price_test', 'payment', 'test')`;
  const reserved = await reservePaymentLink(db!, {
    workspace_id: w.id, contact_id: c.id, offering_id: o.id, plan_code: 'one_time',
    idempotency_key: `payment-link:${randomUUID()}`, payment_link_url: 'https://buy.stripe.com/test_link',
  });
  const sessionId = `cs_stuck_${randomUUID().slice(0, 8)}`;
  await recordPaymentEvent(db!, { payment_id: reserved.payment_id, provider: 'internal',
    provider_event_id: `internal:webhook_checkout_started:${sessionId}`, event: { type: 'checkout_creation_started' }, payload: {} });
  await db!`UPDATE payments SET provider_session_id = ${sessionId} WHERE id = ${reserved.payment_id}::uuid`;
  // The victim: the paid event was recorded but ignored while the payment sat in creating_checkout.
  const eventId = `evt_${randomUUID().replaceAll('-', '')}`;
  const ignored = await recordPaymentEvent(db!, { payment_id: reserved.payment_id, provider: 'stripe',
    provider_event_id: eventId, event: { type: 'checkout_completed_paid' },
    payload: { type: 'checkout.session.completed', session_id: evidence.session ?? sessionId, payment_status: evidence.paymentStatus ?? 'paid' } });
  expect(ignored.outcome).toBe('ignored');
  return { workspaceId: w.id, offeringId: o.id, paymentId: reserved.payment_id, sessionId, eventId };
}
const status = async (id: string) => (await db!<Array<{ status: string }>>`SELECT status FROM payments WHERE id=${id}::uuid`)[0].status;
const jobs = async (id: string) => Number((await db!`SELECT count(*)::int AS n FROM fulfillment_jobs WHERE payment_id=${id}::uuid`)[0].n);

run('X-01 repair of already stuck payments', () => {
  it('resending the stored Stripe event does NOT repair it (reproduces the gap)', async () => {
    const s = await stuckPayment();
    const payload = JSON.stringify({ id: s.eventId, object: 'event', livemode: false, type: 'checkout.session.completed',
      created: Math.floor(Date.now() / 1000), data: { object: { object: 'checkout.session', id: s.sessionId,
        client_reference_id: s.paymentId, mode: 'payment', payment_status: 'paid', amount_total: 36_000, currency: 'usd', metadata: {} } } });
    const result = await processStripeWebhook(payload, stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET }),
      { db: db!, stripe, webhookSecret: SECRET });
    expect(result.body.outcome).toBe('duplicate');
    expect(await status(s.paymentId)).not.toBe('paid');
    expect(await jobs(s.paymentId)).toBe(0);
  });

  it('dry-run reports without mutating; apply moves it to paid with one fulfillment job and audit; rerun is a no-op', async () => {
    const s = await stuckPayment();
    const dry = await repairStuckCreatingCheckout(db!, { apply: false, minutes: 0, paymentId: s.paymentId });
    expect(dry).toMatchObject([{ payment_id: s.paymentId, action: 'repair', applied: false, source_event_id: s.eventId }]);
    expect(await status(s.paymentId)).toBe('creating_checkout');
    expect(await jobs(s.paymentId)).toBe(0);

    const done = await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: s.paymentId, operator: 'test' });
    expect(done).toMatchObject([{ applied: true, final_status: 'paid' }]);
    expect(await status(s.paymentId)).toBe('paid');
    expect(await jobs(s.paymentId)).toBe(1);
    const audit = await db!`SELECT provider, provider_event_id, payload FROM payment_events
      WHERE payment_id=${s.paymentId}::uuid AND provider_event_id LIKE 'repair:%' ORDER BY provider_event_id`;
    expect(audit.map(r => r.provider_event_id)).toEqual([`repair:${s.eventId}`, `repair:${s.eventId}:attach`]);
    expect(audit[0].payload).toMatchObject({ repair: 'X-01', source_event_id: s.eventId, operator: 'test' });

    expect(await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: s.paymentId })).toEqual([]);
    expect(await jobs(s.paymentId)).toBe(1);
  });

  it('repairs a payment that a re-delivery re-attached to pending (paid event still a duplicate)', async () => {
    const s = await stuckPayment();
    await recordPaymentEvent(db!, { payment_id: s.paymentId, provider: 'stripe',
      provider_event_id: `internal:webhook_attach:${s.sessionId}`, event: { type: 'checkout_created' }, payload: {} });
    expect(await status(s.paymentId)).toBe('pending');
    expect(await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: s.paymentId })).toMatchObject([{ applied: true, final_status: 'paid' }]);
    expect(await jobs(s.paymentId)).toBe(1);
  });

  it('finishes a half-repaired payment (attach applied, paid not)', async () => {
    const s = await stuckPayment();
    await recordPaymentEvent(db!, { payment_id: s.paymentId, provider: 'internal',
      provider_event_id: `repair:${s.eventId}:attach`, event: { type: 'checkout_created' }, payload: {} });
    expect(await status(s.paymentId)).toBe('pending');
    const done = await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: s.paymentId });
    expect(done).toMatchObject([{ applied: true, final_status: 'paid' }]);
    expect(await jobs(s.paymentId)).toBe(1);
  });

  it('never repairs without a stored paid event for the saved session', async () => {
    const other = await stuckPayment({ session: 'cs_other' });
    expect(await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: other.paymentId })).toEqual([]);
    expect(await status(other.paymentId)).toBe('creating_checkout');
    const unpaid = await stuckPayment({ paymentStatus: 'unpaid' });
    expect(await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: unpaid.paymentId })).toEqual([]);
    expect(await status(unpaid.paymentId)).toBe('creating_checkout');
  });

  it('skips (manual case) when the same sale already has another paid payment', async () => {
    const a = await stuckPayment();
    const [pay] = await db!<Array<{ contact_id: string; workspace_id: string; offering_id: string }>>`
      SELECT contact_id, workspace_id, offering_id FROM payments WHERE id=${a.paymentId}::uuid`;
    const [other] = await db!<Array<{ id: string }>>`SELECT id FROM payments WHERE id=${a.paymentId}::uuid`;
    // Fabricate a second paid payment for the same sale by cloning the row with triggers off (fixture only).
    await db!.begin(async tx => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO payments (workspace_id, contact_id, offering_id, status, paid_at, amount, currency, idempotency_key, environment, provider, checkout_mode)
        SELECT workspace_id, contact_id, offering_id, 'paid', now(), amount, currency, ${`dup:${randomUUID()}`}, environment, provider, checkout_mode
        FROM payments WHERE id=${other.id}::uuid`;
    });
    const res = await repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: a.paymentId });
    expect(res).toMatchObject([{ action: 'skip', applied: false, skip_reason: 'ALREADY_PAID_ELSEWHERE' }]);
    expect(await status(a.paymentId)).toBe('creating_checkout');
    void pay;
  });

  it('script refuses DATABASE_URL, remote hosts and defaults to dry-run', async () => {
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_ENV: 'test' as const };
    const call = (extra: Record<string, string>, args: string[] = []) => spawnSync('npx', ['tsx', 'scripts/repair-stuck-creating-checkout.mts', ...args],
      { env: { ...env, ...extra }, encoding: 'utf8' });
    expect(call({ DATABASE_URL: process.env.TEST_DATABASE_URL! }).stderr).toContain('REPAIR_EXPLICIT_DATABASE_REQUIRED');
    expect(call({ REPAIR_DATABASE_URL: 'postgres://u@db.example.com:5432/x' }).stderr).toContain('REPAIR_REMOTE_HOST_REQUIRES_ALLOW_REMOTE');
    const s = await stuckPayment();
    const out = call({ REPAIR_DATABASE_URL: process.env.TEST_DATABASE_URL! }, ['--minutes', '0', '--payment-id', s.paymentId]);
    expect(JSON.parse(out.stdout)).toMatchObject({ mode: 'dry-run', results: [{ payment_id: s.paymentId, applied: false }] });
    expect(await status(s.paymentId)).toBe('creating_checkout');
  });

  it('rechecks another paid sale after waiting for its transaction instead of repairing a stale candidate', async () => {
    const s = await stuckPayment();
    const writer = openLocalTestDatabase();
    const observer = openLocalTestDatabase();
    let unlock!: () => void;
    let locked!: () => void;
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const [{ pid }] = await db!`SELECT pg_backend_pid() AS pid`;
    const competingPayment = writer.begin(async tx => {
      const scope = (await paymentSaleScopeV1(tx, s.paymentId))!;
      await tx`SELECT id FROM contacts WHERE id=${scope.contact_id}::uuid FOR UPDATE`;
      await lockPaymentSaleV1(tx, scope);
      await tx`SET LOCAL session_replication_role=replica`;
      await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,status,paid_at,amount,currency,
        idempotency_key,environment,provider,checkout_mode)
        SELECT workspace_id,contact_id,offering_id,'paid',now(),amount,currency,${randomUUID()},environment,provider,checkout_mode
        FROM payments WHERE id=${s.paymentId}::uuid`;
      locked();
      await release;
    });
    try {
      await ready;
      const repair = repairStuckCreatingCheckout(db!, { apply: true, minutes: 0, paymentId: s.paymentId });
      let waiting = false;
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const [activity] = await observer`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`;
        if (activity?.wait_event_type === 'Lock') { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      unlock();
      await competingPayment;
      expect(waiting).toBe(true);
      expect(await repair).toMatchObject([{ action: 'skip', applied: false, skip_reason: 'ALREADY_PAID_ELSEWHERE' }]);
      expect(await status(s.paymentId)).toBe('creating_checkout');
      expect(await jobs(s.paymentId)).toBe(0);
    } finally {
      unlock();
      await competingPayment;
      await Promise.all([writer.end(), observer.end()]);
    }
  });
});
