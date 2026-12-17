import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Stripe from 'stripe';
import type postgres from 'postgres';
import { openLocalTestDatabase } from '../helpers/db';
import { fixture7602 } from '../helpers/line-7602-e2e';
import { scope } from '../helpers/line-7602-config';
import { isolated7602 as pin } from '@/features/messaging/domain/pilot-7602-commerce';
import { processStripeWebhook } from '@/features/payments/application/process-stripe-webhook';
import { runEnrollmentWorker } from '@/features/fulfillment/central-carga/worker';
import { dispatchNotifications } from '@/features/fulfillment/post-sale/service';
import { runPilotRecovery } from '@/features/fulfillment/pilot-recovery';

vi.mock('@/features/messaging/domain/pilot-7602-pins', async () => {
  const { createHash } = await import('node:crypto');
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  return { testerHash: hash('+12025550110'), tabFileHash: hash('test-sheet') };
});
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });
afterEach(() => vi.unstubAllEnvs());
const phone = scope.participantPhoneE164;
const sql = readFileSync('docs/runbooks/activacion-7602/02-identidad-privada.sql', 'utf8');
const block = sql.slice(sql.indexOf('DO $pilot$'), sql.indexOf('END $pilot$;') + 12)
  .replace(/[0-9a-f]{64}/, createHash('sha256').update(phone).digest('hex'));

describe('7602 recovery tick', () => {
  it.skipIf(!db)('resumes a failed Central enrollment and a held post-sale notice of the pilot line, and never another line\'s', async () => {
    const abort = new Error('rollback fixture');
    await expect(db!.begin(async tx => {
      const w = pin.workspaceId;
      const [previous] = await tx`INSERT INTO contacts(phone,channel_origin,name,email) VALUES('+12025550199','whatsapp','Otro','otro@example.org') RETURNING id`;
      await tx`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${w},${previous.id},'whatsapp')`;
      await tx`SELECT studyx_private.whatsapp_route_create(${w},'503','601','meta')`;
      const [oldThread] = await tx`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
        VALUES(${previous.id},'whatsapp_cloud','503:601','whatsapp','12025550199') RETURNING id`;
      await tx`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
        VALUES(${w},'503','601','12025550199',${previous.id},${oldThread.id})`;
      const [other] = await tx`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${previous.id},'whatsapp',${oldThread.id}) RETURNING id`;
      await tx`SELECT set_config('pilot.tester',${phone},true)`;
      await tx.unsafe(block);
      for (const [k, v] of Object.entries(fixture7602)) vi.stubEnv(k, v);
      const [conv] = await tx`SELECT id FROM conversations WHERE contact_id=${pin.contactId} LIMIT 1`
        .then(r => r.length ? r : tx`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${pin.contactId},'whatsapp',${pin.threadId}) RETURNING id`);
      const [offer] = await tx`SELECT id FROM offerings WHERE workspace_id=${w} AND status='active' LIMIT 1`;
      const mk = async (cid: string, cv: string) => (await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,source_conversation_id,provider,amount,currency,environment,status,checkout_mode,plan_code,idempotency_key,created_at)
        VALUES(${w},${cid},${offer.id},${cv},'stripe',360,'USD','test','reserved',${'payment'},'one_time',${randomUUID()},'2026-12-17T12:00:00Z') RETURNING id`)[0].id as string;
      const mine = await mk(pin.contactId, conv.id);
      const foreign = await mk(previous.id, other.id);
      const dbInTx = new Proxy(tx, { get(t, k) { return k === 'begin' ? ((fn: (s: postgres.TransactionSql) => unknown) => fn(tx)) : Reflect.get(t, k); } }) as unknown as postgres.Sql;
      const stripe = new Stripe('sk_test_validation_only');
      const secret = fixture7602.STRIPE_SANDBOX_WEBHOOK_SECRET;
      await tx`SET LOCAL ROLE orchestrator_role`;
      const payload = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'checkout.session.completed', livemode: false, data: { object: {
        id: 'cs_test_' + randomUUID(), livemode: false, client_reference_id: mine, payment_status: 'paid', mode: 'payment', amount_total: 36000, currency: 'usd' } } });
      await processStripeWebhook(payload, stripe.webhooks.generateTestHeaderString({ payload, secret }), { db: dbInTx, stripe, webhookSecret: secret, expectedEnvironment: 'test' });
      await tx`RESET ROLE`;
      // Another line's paid sale, with its own job and notice, in the same database.
      await tx`UPDATE payments SET status='creating_checkout' WHERE id=${foreign}`;
      await tx`UPDATE payments SET status='pending' WHERE id=${foreign}`;
      await tx`UPDATE payments SET status='paid',paid_at=now() WHERE id=${foreign}`;
      await tx`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES(${foreign},${w})`;
      await tx`UPDATE contacts SET name='Test Local',email='student@example.org' WHERE id=${pin.contactId}`;
      await tx`UPDATE payments SET paid_at=now() WHERE id=${mine}`;
      const central = (calls: string[], ok: boolean) => async (_u: unknown, init?: RequestInit) => {
        if (!init?.body) return new Response('{}', { status: 404 }); // reconciliation GET before the retry
        calls.push(String(JSON.parse(String(init.body)).payment_id));
        return ok ? Response.json({ payment_id: mine, enrollment_id: 'local', student_id: 'stud', enrollment_status: 'active', student_was_created: true,
          access: { login_email: 'student@example.org', welcome_sent: true }, created_at: new Date().toISOString() }, { status: 201 }) : new Response('x', { status: 503 });
      };
      await tx`SET LOCAL ROLE orchestrator_role`;
      // The immediate pipeline fails: Central is down and the notice is held.
      const first: string[] = [];
      await runEnrollmentWorker({ scoped: true, payment_id: mine, limit: 1 }, { sql: dbInTx, fetchImpl: central(first, false) as typeof fetch });
      await dispatchNotifications(mine, { db: dbInTx, sender: async () => ({ outcome: 'rejected_by_policy', channel: 'whatsapp', providerMessageId: null, deliveryId: null, reason: 'WINDOW_CLOSED' }) as never });
      await tx`RESET ROLE`;
      expect((await tx`SELECT status FROM fulfillment_jobs WHERE payment_id=${mine}`)[0].status).toBe('failed_retryable');
      await tx`UPDATE fulfillment_jobs SET available_at=now()-interval '1 second' WHERE payment_id=${mine}`;
      await tx`UPDATE post_sale_notifications SET available_at=now()-interval '1 second' WHERE payment_id=${mine} AND status='pending'`;
      const enrolled: string[] = [];
      const sent: string[] = [];
      const seen: string[] = [];
      await tx`SET LOCAL ROLE orchestrator_role`;
      const result = await runPilotRecovery({ deadlineAt: Date.now() + 60_000 }, {
        db: dbInTx, env: fixture7602,
        enroll: async (id, { deadline_ms }) => { seen.push(id); return runEnrollmentWorker({ scoped: true, payment_id: id, limit: 1, deadline_ms }, { sql: dbInTx, fetchImpl: central(enrolled, true) as typeof fetch }); },
        dispatch: async (id, budget) => { seen.push(id); return dispatchNotifications(id, { db: dbInTx, ...budget, generateNarrative: async () => { throw Error('unexpected narrative'); },
          sender: async input => { sent.push(input.text); return { outcome: 'sent', channel: 'whatsapp', providerMessageId: 'p', deliveryId: null, reason: null } as never; } }); },
        project: async () => 'skipped', flush: async () => ({}),
        expireStaleCalls: async () => 0,
      });
      await tx`RESET ROLE`;
      expect(result).toMatchObject({ enabled: true, payments: 1, enrollment: 1 });
      expect(new Set(seen)).toEqual(new Set([mine]));
      expect((await tx`SELECT status FROM fulfillment_jobs WHERE payment_id=${mine}`)[0].status).toBe('completed');
      expect(sent.length).toBeGreaterThan(0);
      expect((await tx`SELECT status,attempt_count FROM fulfillment_jobs WHERE payment_id=${foreign}`)[0]).toMatchObject({ status: 'pending', attempt_count: 0 });
      expect((await tx`SELECT status FROM post_sale_notifications WHERE payment_id=${foreign}`).every(r => r.status === 'pending')).toBe(true);
      throw abort;
    })).rejects.toBe(abort);
  });

  it('does nothing outside the private pilot configuration', async () => {
    const r = await runPilotRecovery({ deadlineAt: Date.now() + 60_000 }, { env: {}, db: {} as postgres.Sql });
    expect(r).toMatchObject({ enabled: false, skipped: 'PILOT_NOT_PRIVATE' });
  });
});
