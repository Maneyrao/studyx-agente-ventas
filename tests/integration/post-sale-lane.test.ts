import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { postSaleAccessTestConfig } from '../helpers/post-sale-config';
import { dispatchNotifications, runPostSaleLaneJob, settlePostSaleLaneJob } from '@/features/fulfillment/post-sale/service';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processSystem } from '@/features/messaging/application/run-whatsapp-system-job';
import { loadSystemJobContext } from '@/features/messaging/adapters/postgres-whatsapp-system-context';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => db?.end());
const config = { accessTemplate: postSaleAccessTestConfig, enabled: true, environment: 'test' as const, paidAfter: new Date('2026-10-09T00:00:00Z') };

async function fixture() {
  const suffix = randomUUID();
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${suffix}, 'StudyX') RETURNING id`;
  const [c] = await db!`INSERT INTO contacts(phone,status,channel_origin,name,email)
    VALUES (${`+54911${Math.floor(10000000 + Math.random() * 89999999)}`},'prospecto','whatsapp','Ana Prueba','ana@example.com') RETURNING id,phone`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES (${w.id},${c.id})`;
  const [o] = await db!`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval)
    VALUES (${w.id},'TEST','Curso Prueba','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
  const [t] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${c.id},'botpress','whatsapp','whatsapp',${suffix},${db!.json({ botpress_conversation_id: suffix })}) RETURNING id`;
  const [v] = await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES (${c.id},'whatsapp',${t.id}) RETURNING id`;
  const [p] = await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
    idempotency_key,provider_session_id,plan_code,registration_email,registration_name,source_conversation_id)
    VALUES (${w.id},${c.id},${o.id},'360.00','USD','pending','stripe','test','payment',${suffix},${`cs_test_${suffix}`},
      'one_time','ana@example.com','Ana Prueba',${v.id}) RETURNING id`;
  await db!`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}`;
  await db!`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES (${p.id},${w.id})`;
  const [n] = await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${p.id} AND kind='payment_received'`;
  const scope = { workspaceId: w.id as string, wabaId: '101', phoneNumberId: '202' };
  stubWhatsAppPilotFixture(scope, c.phone as string, ['turn', 'message', 'enrollment', 'post_sale']);
  await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
  await db!`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${scope.workspaceId},${scope.wabaId},${scope.phoneNumberId},${(c.phone as string).slice(1)},${c.id},${t.id})`;
  return { scope, slug: suffix, phone: c.phone as string, paymentId: p.id as string, notificationId: n.id as string, contactId: c.id as string };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const narrative = { narrative: { intro: 'Recibimos tu pago. Estoy preparando tu acceso.', suggestion: '' }, usedFallback: false, events: [] };
function harness() {
  const sent: string[] = [];
  const sender = vi.fn(async (input: { text: string }) => {
    sent.push(input.text);
    return { outcome: 'sent' as const, channel: 'whatsapp' as const, providerMessageId: `wamid.${randomUUID()}`, deliveryId: null, reason: null };
  });
  const generateNarrative = vi.fn(async () => narrative);
  const deps = { db: db!, config, sender: sender as never, generateNarrative: generateNarrative as never,
    fetchImpl: (async () => new Response('{}', { status: 201 })) as typeof fetch };
  return { sent, sender, generateNarrative, deps };
}
type Deps = ReturnType<typeof harness>['deps'];
async function drain(f: Fixture, d: Deps, options: { settle?: typeof settlePostSaleLaneJob; limit?: number } = {}) {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  return drainWhatsAppInbox({ enabled: true, workerId: randomUUID(), limit: options.limit, deadlineMs: 45_000,
    jobs: new PostgresWhatsAppInboxJobs(db!, f.scope), processCapture: async () => ({ outcome: 'done' as const }), processStatus: async () => ({ outcome: 'done' as const }),
    processSystem: job => processSystem(job, { loadContext: j => loadSystemJobContext(j, db!),
      handlers: { post_sale: j => runPostSaleLaneJob(j, d) } }),
    // The drain tells the ledger only after it stored the job settlement.
    settlers: { post_sale: (j, s) => (options.settle ?? settlePostSaleLaneJob)(j, s, d) } });
}
const ledger = async (f: Fixture, kind = 'payment_received') =>
  (await db!`SELECT status, claim_token, last_error_code FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind=${kind}`)[0];
const jobs = (f: Fixture) => db!`SELECT id, state, settlement_kind, last_reason_code, idempotency_key, ledger_id FROM studyx_private.whatsapp_system_jobs
  WHERE workspace_id=${f.scope.workspaceId}::uuid AND kind='post_sale' ORDER BY enqueued_at`;
const laneOn = () => vi.stubEnv('STUDYX_LANE_POST_SALE', 'true');
async function writes(f: Fixture) {
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(f.slug, { businessAccountId: f.scope.wabaId, phoneNumberId: f.scope.phoneNumberId }, [
    { kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
      payload: { message: { id: messageId, from: f.phone.slice(1), type: 'text', text: { body: 'Hola' } } } }], db!);
}

run('post-sale on the WhatsApp system job lane (STUDYX_LANE_POST_SALE)', () => {
  it('enqueues instead of sending, the drain sends once and the ledger ends sent', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    expect(h.sender).not.toHaveBeenCalled();
    expect(await ledger(f)).toMatchObject({ status: 'queued' });
    const [job] = await jobs(f);
    expect(job).toMatchObject({ state: 'pending' });
    // A JSON object, not a JSON-encoded string: the generic route gate reads expected_route.owner.
    expect((await db!`SELECT payload->>'claim_token' AS token, expected_route->>'owner' AS owner FROM studyx_private.whatsapp_system_jobs WHERE id=${job.id}::uuid`)[0])
      .toEqual({ token: (await ledger(f)).claim_token, owner: 'meta' });
    expect(job.idempotency_key).toMatch(new RegExp(`^post-sale:${f.paymentId}:payment_received:`));
    await drain(f, h.deps);
    expect(h.sent).toHaveLength(1);
    expect(await ledger(f)).toMatchObject({ status: 'sent' });
    expect((await jobs(f))[0]).toMatchObject({ state: 'completed', settlement_kind: 'completed' });
  });

  it('a handler that outlived its lease hands the row back as queued instead of freezing it ambiguous', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    const lanes = new PostgresWhatsAppInboxJobs(db!, f.scope);
    const stale = await lanes.claimWork('worker-a', 60_000, 300);
    if (!stale || !('systemJobId' in stale)) throw new Error('expected a system job');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await runPostSaleLaneJob(stale, h.deps)).toMatchObject({ outcome: 'retryable', reason: 'SYSTEM_JOB_LEASE_LOST' });
    expect(h.sender).not.toHaveBeenCalled();
    expect(await ledger(f)).toMatchObject({ status: 'queued' });
    const fresh = await lanes.claimWork('worker-b', 60_000, 30_000);
    if (!fresh || !('systemJobId' in fresh)) throw new Error('expected the reclaimed job');
    expect(await runPostSaleLaneJob(fresh, h.deps)).toMatchObject({ outcome: 'sent' });
    expect(h.sent).toHaveLength(1);
  });

  it('does not re-claim a queued row from dispatchNotifications', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    const before = await ledger(f);
    await db!`UPDATE post_sale_notifications SET available_at=now()-interval '1 minute' WHERE payment_id=${f.paymentId}`;
    expect(await dispatchNotifications(f.paymentId, h.deps)).toEqual({ dispatched: 0 });
    expect(await dispatchNotifications(undefined, h.deps)).toMatchObject({});
    expect(await ledger(f)).toMatchObject({ status: 'queued', claim_token: before.claim_token });
    expect(h.generateNarrative).toHaveBeenCalledTimes(1);
    expect(await jobs(f)).toHaveLength(1);
  });

  it('puts a superseded row back to pending, requeues it and sends exactly once', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    await writes(f);
    // The settler alone, without the immediate requeue, to observe the intermediate state.
    await drain(f, h.deps, { settle: (j, s) => settlePostSaleLaneJob(j, s, { ...h.deps, hasBudget: () => false }) });
    expect(h.sender).not.toHaveBeenCalled();
    expect((await jobs(f))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    expect(await ledger(f)).toMatchObject({ status: 'pending', claim_token: null });
    const [{ attempts }] = await db!`SELECT dispatch_attempts AS attempts FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='payment_received'`;
    expect(attempts).toBe(0);
    await dispatchNotifications(f.paymentId, h.deps);
    expect(await ledger(f)).toMatchObject({ status: 'queued' });
    expect(await jobs(f)).toHaveLength(2);
    await drain(f, h.deps);
    expect(h.sent).toHaveLength(1);
    expect(await ledger(f)).toMatchObject({ status: 'sent' });
  });

  it('requeues a superseded row immediately from the settler', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    await writes(f);
    await drain(f, h.deps);
    expect(h.sent).toHaveLength(1);
    expect(await ledger(f)).toMatchObject({ status: 'sent' });
    expect(await jobs(f)).toHaveLength(2);
  });

  it('sends once when the settler crashes after the send and the drain runs again', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    // The job settlement is stored before the settler runs, so a crashing settler is counted, not retried as a send.
    const counts = await drain(f, h.deps, { settle: async () => { throw new Error('CRASH_AFTER_SEND'); } });
    expect(counts).toMatchObject({ failed: 1 });
    expect(h.sent).toHaveLength(1);
    expect(await ledger(f)).toMatchObject({ status: 'sent' });
    expect((await jobs(f))[0]).toMatchObject({ state: 'completed' });
    await db!`UPDATE studyx_private.whatsapp_system_jobs SET next_attempt_at=now() WHERE workspace_id=${f.scope.workspaceId}::uuid`;
    await drain(f, h.deps);
    expect(h.sent).toHaveLength(1);
  });

  it('does not enqueue when the guarded CAS loses the row', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    h.generateNarrative.mockImplementationOnce(async () => {
      await db!`UPDATE post_sale_notifications SET status='cancelled' WHERE id=${f.notificationId}::uuid`;
      return narrative;
    });
    await dispatchNotifications(f.paymentId, h.deps);
    expect(await jobs(f)).toHaveLength(0);
    expect(await ledger(f)).toMatchObject({ status: 'cancelled' });
    expect(h.sender).not.toHaveBeenCalled();
  });

  it('does not send a queued row that was pilot-quarantined, and retires its job', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', f.slug);
    stubWhatsAppPilotFixture(f.scope, '+5491100000001', ['turn', 'message', 'enrollment', 'post_sale']);
    await quarantinePilotEffectQueue(db!, 'post_sale');
    expect((await db!`SELECT pilot_quarantined_at FROM post_sale_notifications WHERE id=${f.notificationId}::uuid`)[0].pilot_quarantined_at).not.toBeNull();
    expect((await jobs(f))[0]).toMatchObject({ state: 'dead', last_reason_code: 'PILOT_SCOPE_DENIED' });
    stubWhatsAppPilotFixture(f.scope, f.phone, ['turn', 'message', 'enrollment', 'post_sale']);
    await drain(f, h.deps);
    expect(h.sender).not.toHaveBeenCalled();
  });

  it('retires the job when a queued row is cancelled by a newer notification', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    await db!`INSERT INTO central_enrollments(payment_id,workspace_id,enrollment_id,student_id,enrollment_status,student_was_created,welcome_sent,login_email)
      VALUES (${f.paymentId},${f.scope.workspaceId},'e1','s1','active',false,false,'ana@example.com')`;
    await dispatchNotifications(f.paymentId, h.deps);
    expect(await ledger(f)).toMatchObject({ status: 'cancelled', last_error_code: 'SUPERSEDED_BY_FULFILLMENT_STATE' });
    const [cancelledJob, accessJob] = await jobs(f);
    expect(cancelledJob).toMatchObject({ state: 'dead', last_reason_code: 'POST_SALE_LEDGER_NOT_QUEUED' });
    expect(accessJob.idempotency_key).toMatch(/:access_ready:/);
    await drain(f, h.deps);
    // Only the newer notification goes out; the cancelled one never does.
    expect(h.sender).toHaveBeenCalledTimes(1);
    expect(h.sender.mock.calls[0][0]).toMatchObject({ idempotencyKey: `post-sale:${f.paymentId}:access_ready` });
  });

  it('does not send access_ready when the enrollment is no longer active', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await db!`UPDATE post_sale_notifications SET status='sent' WHERE id=${f.notificationId}::uuid`;
    await db!`INSERT INTO central_enrollments(payment_id,workspace_id,enrollment_id,student_id,enrollment_status,student_was_created,welcome_sent,login_email)
      VALUES (${f.paymentId},${f.scope.workspaceId},'e1','s1','active',false,false,'ana@example.com')`;
    await dispatchNotifications(f.paymentId, h.deps);
    expect(await ledger(f, 'access_ready')).toMatchObject({ status: 'queued' });
    await db!`DELETE FROM central_enrollments WHERE payment_id=${f.paymentId}`;
    await drain(f, h.deps);
    expect(h.sender).not.toHaveBeenCalled();
    expect(await ledger(f, 'access_ready')).toMatchObject({ status: 'dead_letter', last_error_code: 'ENROLLMENT_IDENTITY_MISMATCH' });
  });

  it('sends an active access_ready through the lane with the existing idempotency key', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await db!`UPDATE post_sale_notifications SET status='sent' WHERE id=${f.notificationId}::uuid`;
    await db!`INSERT INTO central_enrollments(payment_id,workspace_id,enrollment_id,student_id,enrollment_status,student_was_created,welcome_sent,login_email)
      VALUES (${f.paymentId},${f.scope.workspaceId},'e1','s1','active',false,false,'ana@example.com')`;
    await dispatchNotifications(f.paymentId, h.deps);
    await drain(f, h.deps);
    expect(h.sender).toHaveBeenCalledTimes(1);
    expect(h.sender.mock.calls[0][0]).toMatchObject({ idempotencyKey: `post-sale:${f.paymentId}:access_ready`, purpose: 'transactional' });
    expect(await ledger(f, 'access_ready')).toMatchObject({ status: 'sent' });
  });

  it('keeps the direct path with the flag off', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    const f = await fixture(); const h = harness();
    expect(await dispatchNotifications(f.paymentId, h.deps)).toEqual({ dispatched: 1 });
    expect(h.sent).toHaveLength(1);
    expect(await ledger(f)).toMatchObject({ status: 'sent' });
    expect(await jobs(f)).toHaveLength(0);
  });

  it('reclaims a queued row whose job died so a credentials message is not dropped', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); laneOn();
    const f = await fixture(); const h = harness();
    await dispatchNotifications(f.paymentId, h.deps);
    await db!`UPDATE studyx_private.whatsapp_system_jobs SET state='dead' WHERE workspace_id=${f.scope.workspaceId}::uuid`;
    await dispatchNotifications(f.paymentId, h.deps);
    expect(await ledger(f)).toMatchObject({ status: 'queued' });
    expect(await jobs(f)).toHaveLength(2);
    await drain(f, h.deps);
    expect(h.sent).toHaveLength(1);
  });
});
