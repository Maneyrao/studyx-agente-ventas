import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { reservePayment } from '@/features/payments/application/reserve-payment';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { sweepPaymentProjections } from '@/features/payments/application/sweep-payment-projections';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });

async function paidPayment(paidHoursAgo = 1, reuse?: { ws: string; contact: string; offering: string }) {
  const [ws] = reuse ? [{ id: reuse.ws }] : await db!<Array<{ id: string }>>`INSERT INTO workspaces (slug, display_name) VALUES (${`sw-${randomUUID().slice(0, 8)}`}, 'Sweep') RETURNING id`;
  const [contact] = reuse ? [{ id: reuse.contact }] : await db!<Array<{ id: string }>>`INSERT INTO contacts (phone, status, channel_origin) VALUES (${`+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`}, 'prospecto', 'whatsapp') RETURNING id`;
  const [offering] = reuse ? [{ id: reuse.offering }] : await db!<Array<{ id: string }>>`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status, description, price_type, price_amount, currency, billing_interval)
    VALUES (${ws.id}::uuid, ${`OFF-${randomUUID().slice(0, 8)}`}, 'Curso', 'course', 'active', 'd', 'fixed', '100.00', 'ARS', 'one_time') RETURNING id`;
  if (!reuse) await db!`INSERT INTO offering_payment_configs (offering_id, provider, stripe_price_id, checkout_mode, environment) VALUES (${offering.id}::uuid, 'stripe', 'price_test', 'payment', 'test')`;
  const reserved = await reservePayment(db!, { workspace_id: ws.id, contact_id: contact.id, offering_id: offering.id, idempotency_key: `reserve:${randomUUID()}` });
  const payment = { id: reserved.payment_id };
  for (const type of ['checkout_creation_started', 'checkout_created', 'checkout_completed_paid'] as const) {
    await recordPaymentEvent(db!, { payment_id: payment.id, provider: 'internal', provider_event_id: `${type}:${payment.id}`, event: { type }, payload: {} });
  }
  await db!`UPDATE payments SET paid_at = now() - make_interval(hours => ${paidHoursAgo}) WHERE id = ${payment.id}::uuid`;
  return { ws: ws.id, contact: contact.id, offering: offering.id, payment: payment.id };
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

  it('never sweeps or projects a payment whose sale family has an open NEGOTIATION_REOPENED case on an ancestor', async () => {
    const ancestor = await paidPayment();
    const subject = await paidPayment(1, { ws: ancestor.ws, contact: ancestor.contact, offering: ancestor.offering });
    expect(subject.payment).not.toBe(ancestor.payment);
    // Fixture rows bypass the append-only/validation triggers; the predicate only reads the tables.
    await db!.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [msg] = await tx<Array<{ id: string }>>`SELECT gen_random_uuid() AS id`;
      const [sup] = await tx<Array<{ id: string }>>`INSERT INTO payment_intent_supersessions
        (payment_id, workspace_id, contact_id, conversation_id, original_offering_id, replacement_offering_id, source_turn_id, reason)
        VALUES (${ancestor.payment}::uuid, ${ancestor.ws}::uuid, ${ancestor.contact}::uuid, gen_random_uuid(), ${ancestor.offering}::uuid, ${ancestor.offering}::uuid, ${msg.id}::uuid, 'NEGOTIATION_REOPENED') RETURNING id`;
      const [ev] = await tx<Array<{ id: string }>>`SELECT id FROM payment_events WHERE payment_id = ${ancestor.payment}::uuid LIMIT 1`;
      await tx`INSERT INTO payment_reconciliation_cases (payment_id, supersession_id, payment_event_id)
        VALUES (${ancestor.payment}::uuid, ${sup.id}::uuid, ${ev.id}::uuid)`;
    });
    const [flag] = await db!<Array<{ r: boolean }>>`SELECT public.payment_requires_reconciliation_v1(${subject.payment}::uuid) AS r`;
    expect(flag.r).toBe(true);
    const seen: string[] = [];
    await sweepPaymentProjections({ db: db!, limit: 500, project: async ({ paymentId }) => { seen.push(paymentId); return 'skipped'; } });
    expect(seen).not.toContain(subject.payment);
  });

  it('rotates: permanent failures back off and yield their slots to new payments (limit < failures)', async () => {
    const stuck = [] as string[];
    for (let i = 0; i < 4; i++) stuck.push((await paidPayment(10 + i)).payment);
    const fresh = (await paidPayment(1)).payment;
    const ours = new Set([...stuck, fresh]);
    const tried: string[] = [];
    const project = async ({ paymentId }: { paymentId: string }) => {
      if (ours.has(paymentId)) tried.push(paymentId);
      if (paymentId === fresh) return 'created_or_updated' as const;
      throw new Error('permanent failure');
    };
    // Other tests' payments share the table: bound each pass to what we own by sweeping until our rows are all attempted.
    for (let pass = 0; pass < 20 && !tried.includes(fresh); pass++) {
      await sweepPaymentProjections({ db: db!, limit: 3, project });
    }
    expect(tried).toContain(fresh);
    // Each failing payment was tried once before any was tried twice (rotation), and none is retried inside its backoff.
    const counts = stuck.map(id => tried.filter(t => t === id).length);
    expect(Math.max(...counts)).toBeLessThanOrEqual(1);
    const before = tried.length;
    await sweepPaymentProjections({ db: db!, limit: 500, project });
    expect(tried.slice(before).filter(t => stuck.includes(t))).toEqual([]);
    // After the backoff elapses it is retried (and the attempt counter grows).
    await db!`UPDATE studyx_private.payment_projection_sweep_attempts SET last_attempt_at = now() - interval '7 hours' WHERE payment_id = ANY(${stuck}::uuid[])`;
    await sweepPaymentProjections({ db: db!, limit: 500, project });
    expect(stuck.every(id => tried.includes(id))).toBe(true);
    const [row] = await db!`SELECT attempts FROM studyx_private.payment_projection_sweep_attempts WHERE payment_id = ${stuck[0]}::uuid`;
    expect(row.attempts).toBe(2);
    expect((await db!`SELECT 1 FROM studyx_private.payment_projection_sweep_attempts WHERE payment_id = ${fresh}::uuid`).length).toBe(0);
  });
});
