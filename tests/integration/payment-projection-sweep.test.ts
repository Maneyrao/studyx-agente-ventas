import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { reservePayment } from '@/features/payments/application/reserve-payment';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { sweepPaymentProjections } from '@/features/payments/application/sweep-payment-projections';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });

async function paidPayment(paidHoursAgo = 1) {
  const [ws] = await db!<Array<{ id: string }>>`INSERT INTO workspaces (slug, display_name) VALUES (${`sw-${randomUUID().slice(0, 8)}`}, 'Sweep') RETURNING id`;
  const [contact] = await db!<Array<{ id: string }>>`INSERT INTO contacts (phone, status, channel_origin) VALUES (${`+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`}, 'prospecto', 'whatsapp') RETURNING id`;
  const [offering] = await db!<Array<{ id: string }>>`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status, description, price_type, price_amount, currency, billing_interval)
    VALUES (${ws.id}::uuid, ${`OFF-${randomUUID().slice(0, 8)}`}, 'Curso', 'course', 'active', 'd', 'fixed', '100.00', 'ARS', 'one_time') RETURNING id`;
  await db!`INSERT INTO offering_payment_configs (offering_id, provider, stripe_price_id, checkout_mode, environment) VALUES (${offering.id}::uuid, 'stripe', 'price_test', 'payment', 'test')`;
  const reserved = await reservePayment(db!, { workspace_id: ws.id, contact_id: contact.id, offering_id: offering.id, idempotency_key: `reserve:${randomUUID()}` });
  const payment = { id: reserved.payment_id };
  for (const type of ['checkout_creation_started', 'checkout_created', 'checkout_completed_paid'] as const) {
    await recordPaymentEvent(db!, { payment_id: payment.id, provider: 'internal', provider_event_id: `${type}:${payment.id}`, event: { type }, payload: {} });
  }
  await db!`UPDATE payments SET paid_at = now() - make_interval(hours => ${paidHoursAgo}) WHERE id = ${payment.id}::uuid`;
  return { ws: ws.id, contact: contact.id, payment: payment.id };
}

async function leadRow(f: { ws: string; contact: string }, pago: string) {
  await db!`INSERT INTO sheet_projection_rows (projection_key, workspace_id, projection_type, spreadsheet_id, tab_name, row_number, payload, payload_hash)
    VALUES (${`lead:${f.ws}:${f.contact}`}, ${f.ws}::uuid, 'lead', ${`sheet-${randomUUID()}`}, 'tab', 2, ${db!.json({ pago })}, ${'a'.repeat(64)})`;
}

run('payment projection sweep (C-22)', () => {
  it('projects only recent paid sales whose lead row is missing or unpaid', async () => {
    const missing = await paidPayment();
    const unpaid = await paidPayment(); await leadRow(unpaid, 'No');
    const done = await paidPayment(); await leadRow(done, 'Sí');
    const old = await paidPayment(72);
    const seen: string[] = [];
    const result = await sweepPaymentProjections({
      db: db!, limit: 500,
      project: async ({ paymentId }) => { seen.push(paymentId); return 'created_or_updated'; },
    });
    expect(seen).toContain(missing.payment);
    expect(seen).toContain(unpaid.payment);
    expect(seen).not.toContain(done.payment);
    expect(seen).not.toContain(old.payment);
    expect(result.projected).toBe(seen.length);
  });

  it('never sweeps a payment that needs reconciliation or is quarantined', async () => {
    const quarantined = await paidPayment();
    await db!`UPDATE payments SET pilot_quarantined_at = now() WHERE id = ${quarantined.payment}::uuid`;
    const seen: string[] = [];
    await sweepPaymentProjections({ db: db!, limit: 500, project: async ({ paymentId }) => { seen.push(paymentId); return 'skipped'; } });
    expect(seen).not.toContain(quarantined.payment);
  });
});
