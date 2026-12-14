import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { claimCommercialFollowupV1, deliverCommercialFollowupV1, commitCommercialActionV1, scheduleCommercialFollowupRetryV1, sendQueuedCourseBonusFollowupV1,
  settleQueuedCourseBonusFollowupV1 } from '@/features/promotions/application/commercial-followup-service';

// Quiet hours depend on the wall clock: each test picks the state it needs.
const quiet = vi.hoisted(() => ({ closed: false }));
vi.mock('@/shared/conversation/contact-quiet-hours', async (original) => {
  const actual = await original<typeof import('@/shared/conversation/contact-quiet-hours')>();
  return { ...actual, quietHoursDecisionV1: () => quiet.closed
    ? { allowed: false as const, nextOpenAt: new Date(Date.now() + 3_600_000) } : { allowed: true as const } };
});
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('course bonus follow-ups on the per-chat WhatsApp lane', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `course-bonus-lane-${randomUUID()}`;
  let workspaceId: string;
  let graphSends = 0;
  beforeAll(async () => {
    db = openLocalTestDatabase(); vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); vi.stubEnv('BOTPRESS_API_TOKEN', ''); vi.stubEnv('BOTPRESS_BOT_ID', '');
    const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Studyx') RETURNING id`; workspaceId = w.id;
  });
  afterEach(() => { quiet.closed = false; });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  const narrative = { kind: 'promotion_review', value_angle: 'progression', cta: 'advance', treatment: 'tu' };
  const turnDone = { processCapture: async () => ({ outcome: 'done' as const }), processStatus: async () => ({ outcome: 'done' as const }) };

  /** A Meta-owned chat with a due promotion_review follow-up whose narrative comes from a stubbed model. */
  async function due(lane: boolean) {
    vi.stubEnv('STUDYX_LANE_COURSE_BONUS', lane ? 'true' : 'false');
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true'); vi.stubEnv('AGENT_A_ADVISOR_NAME', 'Emma'); vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    const scope = { workspaceId, wabaId: String(randomInt(1e6, 1e7)), phoneNumberId: String(randomInt(1e6, 1e7)) };
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    const sender = `1512${randomInt(1e8, 1e9)}`, wamid = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+' + sender, ['turn', 'message', 'media', 'payment', 'followup', 'projection']);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'message', message_id: wamid, status: '', occurred_at: new Date(Date.now() - 60_000).toISOString(),
        payload: { message: { id: wamid, from: sender, type: 'text', text: { body: 'Está caro' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid}`;
    const turn = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [c] = await db`SELECT contact_id FROM conversations WHERE id=${turn.conversationId}::uuid`;
    await db`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${c.contact_id}::uuid AND state IN ('waiting','claimed')`;
    const course = 'course-' + randomUUID(), bonus = 'bonus-' + randomUUID();
    for (const [code, name] of [[course, 'Curso de prueba'], [bonus, 'Complemento de prueba']]) {
      await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${workspaceId}::uuid,${code},${name},'course','active',${name},'fixed',360,'USD','one_time')`;
    }
    await db`UPDATE contacts SET name='Sol Prueba',email='sol@example.test' WHERE id=${c.contact_id}::uuid`;
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan)
      VALUES(${workspaceId}::uuid,${turn.conversationId}::uuid,${c.contact_id}::uuid,${course},'one_time')`;
    const [outbound] = await db`INSERT INTO messages(conversation_id,contact_id,direction,content,in_reply_to)
      VALUES(${turn.conversationId}::uuid,${c.contact_id}::uuid,'outbound','Reviso una alternativa.',${turn.turnId}::uuid) RETURNING id`;
    const committed = await db.begin(tx => commitCommercialActionV1(tx, { workspace_id: workspaceId, contact_id: c.contact_id,
      conversation_id: turn.conversationId, paid_offering_code: course, source_turn_id: turn.turnId, source_outbound_message_id: outbound.id,
      now: new Date(Date.now() - 120_000), action: { type: 'request_promotion_review', reason: 'persistent_price_objection', bonus_offering_code: bonus } }));
    const id = committed.followup!.id as string;
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN', 'fixture'); vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION', 'v23.0'); vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', scope.wabaId);
    graphSends = 0;
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).startsWith('https://api.deepseek.com/')) return Response.json({ output_text: JSON.stringify(narrative) });
      graphSends++; return Response.json({ messages: [{ id: 'wamid.' + randomUUID() }] });
    });
    vi.stubGlobal('fetch', fetcher);
    return { id, scope, sender, contactId: c.contact_id as string, conversationId: turn.conversationId as string, fetcher };
  }
  const ledger = async (id: string) => (await db`SELECT status,terminal_reason,delivered_message_id FROM course_bonus_followups WHERE id=${id}::uuid`)[0];
  const offerStatus = async (id: string) => (await db`SELECT o.status FROM promotion_offers o JOIN course_bonus_followups f ON f.offer_id=o.id WHERE f.id=${id}::uuid`)[0].status;
  const jobFor = async (id: string) => (await db`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE ledger_id=${id}::uuid`)[0];
  const drain = (f: { scope: { workspaceId: string; wabaId: string; phoneNumberId: string } }) =>
    drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(db, f.scope), workerId: 'lane-' + randomUUID(), ...turnDone });

  it('flag on: the writer queues instead of sending, the drain sends once and the ledger completes', async () => {
    const f = await due(true);
    expect(await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher })).toMatchObject({ scheduled: true });
    expect(graphSends).toBe(0);
    expect(await ledger(f.id)).toMatchObject({ status: 'ambiguous', terminal_reason: 'COURSE_BONUS_LANE_QUEUED' });
    expect(await jobFor(f.id)).toMatchObject({ kind: 'course_bonus', state: 'pending', quiet_policy: 'contact_hours',
      idempotency_key: `course-bonus-followup:${f.id}`, expected_route: { owner: 'meta', revision: 1 } });
    expect(await offerStatus(f.id)).toBe('pending_review');
    await drain(f);
    expect(graphSends).toBe(1);
    expect(await ledger(f.id)).toMatchObject({ status: 'sent', terminal_reason: null });
    expect(await ledger(f.id)).toMatchObject({ delivered_message_id: expect.any(String) });
    expect(await offerStatus(f.id)).toBe('offered');
    expect(await jobFor(f.id)).toMatchObject({ state: 'completed', settlement_kind: 'completed' });
  });

  it('flag on: a contact write after compose supersedes the job, closes the ledger and sends nothing', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    const wamid = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: f.scope.wabaId, phoneNumberId: f.scope.phoneNumberId }, [
      { kind: 'message', message_id: wamid, status: '', occurred_at: new Date(Date.now() + 1000).toISOString(),
        payload: { message: { id: wamid, from: f.sender, type: 'text', text: { body: 'Ya decidí' } } } }], db);
    await drain(f);
    expect(graphSends).toBe(0);
    expect(await jobFor(f.id)).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    expect(await ledger(f.id)).toMatchObject({ status: 'cancelled', terminal_reason: 'NEWER_CONVERSATION_ACTIVITY' });
    expect(await offerStatus(f.id)).toBe('cancelled');
  });

  it('flag on: quiet hours at execution reschedule the job and keep the ledger queued', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    quiet.closed = true;
    await drain(f);
    expect(graphSends).toBe(0);
    const job = await jobFor(f.id);
    expect(job).toMatchObject({ state: 'pending', last_reason_code: 'QUIET_HOURS_DEFERRED' });
    expect(new Date(job.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    expect(await ledger(f.id)).toMatchObject({ status: 'ambiguous', terminal_reason: 'COURSE_BONUS_LANE_QUEUED' });
    quiet.closed = false;
    await db`UPDATE studyx_private.whatsapp_system_jobs SET next_attempt_at=now() WHERE id=${job.id}::uuid`;
    await drain(f);
    expect(graphSends).toBe(1);
    expect(await ledger(f.id)).toMatchObject({ status: 'sent' });
  });

  it('flag on: a closed reply window expires the job and cancels the ledger without sending', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    await db`UPDATE studyx_private.whatsapp_system_jobs SET window_expires_at=now()-interval '1 minute' WHERE ledger_id=${f.id}::uuid`;
    await drain(f);
    expect(graphSends).toBe(0);
    expect(await ledger(f.id)).toMatchObject({ status: 'cancelled', terminal_reason: 'SYSTEM_JOB_EXPIRED' });
    expect(await offerStatus(f.id)).toBe('cancelled');
  });

  it('flag on: a course change while queued cancels the follow-up in the handler', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    const other = 'course-' + randomUUID();
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,${other},'Otro curso','course','active','Otro curso','fixed',360,'USD','one_time')`;
    await db`UPDATE conversation_sales_context_states_v1 SET selected_offering_code=${other} WHERE conversation_id=${f.conversationId}::uuid`;
    await drain(f);
    expect(graphSends).toBe(0);
    expect(await ledger(f.id)).toMatchObject({ status: 'cancelled', terminal_reason: 'COURSE_CHANGED' });
    expect(await jobFor(f.id)).toMatchObject({ state: 'dead' });
  });

  it('flag on: running the handler and the settler twice sends once and settles once', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    const job = await jobFor(f.id);
    const claimed = { systemJobId: job.id, scope: f.scope, kind: 'course_bonus' as const, token: randomUUID(), attempts: 1, expectedRevision: 1,
      chatKey: job.chat_key, contactId: f.contactId, ledgerId: f.id, idempotencyKey: job.idempotency_key, payload: job.payload,
      expectedRoute: job.expected_route, composedAfter: new Date(job.composed_after), quietPolicy: 'contact_hours' as const,
      windowExpiresAt: job.window_expires_at, notAfter: job.not_after, failureCount: 0 };
    const first = await sendQueuedCourseBonusFollowupV1(claimed, { db });
    expect(first).toMatchObject({ outcome: 'sent' });
    const again = await sendQueuedCourseBonusFollowupV1(claimed, { db });
    expect(again).toMatchObject({ outcome: 'sent' });
    expect(graphSends).toBe(1);
    const done = { state: 'completed' as const, reason: 'SYSTEM_JOB_SENT', classification: 'completed' as const };
    await settleQueuedCourseBonusFollowupV1(claimed, done, { db });
    const [settled] = await db`SELECT status,sent_at,delivered_message_id FROM course_bonus_followups WHERE id=${f.id}::uuid`;
    await settleQueuedCourseBonusFollowupV1(claimed, done, { db });
    expect(await ledger(f.id)).toMatchObject({ status: 'sent', delivered_message_id: settled.delivered_message_id });
    expect((await db`SELECT sent_at FROM course_bonus_followups WHERE id=${f.id}::uuid`)[0].sent_at).toEqual(settled.sent_at);
    // The handler re-run after the ledger closed does not send again either.
    expect(await sendQueuedCourseBonusFollowupV1(claimed, { db })).toMatchObject({ outcome: 'sent' });
    expect(graphSends).toBe(1);
  });

  it('failed claim CAS (lease lost) enqueues nothing and leaves the ledger untouched', async () => {
    const f = await due(true);
    const claim = await claimCommercialFollowupV1(f.id, f.sender, `meta:${f.id}`, { db, consumer: 'meta' });
    if (!claim.claimed) throw new Error('fixture must claim');
    await db`UPDATE course_bonus_followups SET lease_until=now()-interval '1 second' WHERE id=${f.id}::uuid`;
    const result = await deliverCommercialFollowupV1(f.id, { claim_token: claim.claim_token, botpress_conversation_id: f.sender,
      narrative: narrative as never }, { db, consumer: 'meta' });
    expect(result).toEqual({ outcome: 'claim_lost' });
    expect(await jobFor(f.id)).toBeUndefined();
    expect(await ledger(f.id)).toMatchObject({ status: 'processing' });
  });

  it('cancel while queued: the closing path settles the job and nothing is sent', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    // Same statements the sibling cancel paths run (negotiation reopened / bonus replaced / unsent decision).
    const closed = await db`UPDATE course_bonus_followups SET status='cancelled',terminal_reason='CUSTOMER_REPLACED_BONUS'
      WHERE id=${f.id}::uuid AND (status='pending' OR (status='ambiguous' AND terminal_reason='COURSE_BONUS_LANE_QUEUED')) RETURNING id`;
    expect(closed).toHaveLength(1);
    await db`SELECT studyx_private.course_bonus_lane_settle(${closed.map(row => row.id)}::uuid[],'CUSTOMER_REPLACED_BONUS')`;
    expect(await jobFor(f.id)).toMatchObject({ state: 'completed', settlement_kind: 'superseded', last_reason_code: 'CUSTOMER_REPLACED_BONUS' });
    await drain(f);
    expect(graphSends).toBe(0);
  });

  it('offer cancelled while queued: the handler closes the ledger instead of sending', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    await db`UPDATE promotion_offers SET status='cancelled',cancel_reason='MANUAL' WHERE id=(SELECT offer_id FROM course_bonus_followups WHERE id=${f.id}::uuid)`;
    await drain(f);
    expect(graphSends).toBe(0);
    expect(await ledger(f.id)).toMatchObject({ status: 'cancelled', terminal_reason: 'OFFER_NOT_PENDING' });
    expect(await jobFor(f.id)).toMatchObject({ state: 'dead' });
  });

  it('quarantine while queued: the pilot sweep settles the job; a quarantined row is never sent', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    // The chat leaves the pilot scope: the effect-queue sweep quarantines the ledger row and must close its job.
    stubWhatsAppPilotFixture(f.scope, '+15129999999', ['turn', 'message', 'followup']);
    await quarantinePilotEffectQueue(db, 'followup');
    expect((await db`SELECT pilot_quarantined_at FROM course_bonus_followups WHERE id=${f.id}::uuid`)[0].pilot_quarantined_at).not.toBeNull();
    expect(await jobFor(f.id)).toMatchObject({ state: 'completed', settlement_kind: 'superseded', last_reason_code: 'PILOT_SCOPE_DENIED' });
    expect(graphSends).toBe(0);
  });

  it('quarantine set directly on the ledger row: the handler refuses to send and leaves the row alone', async () => {
    const f = await due(true);
    await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher });
    await db`UPDATE course_bonus_followups SET pilot_quarantined_at=now(),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${f.id}::uuid`;
    await drain(f);
    expect(graphSends).toBe(0);
    expect(await jobFor(f.id)).toMatchObject({ state: 'dead', last_reason_code: 'PILOT_SCOPE_DENIED' });
    expect(await ledger(f.id)).toMatchObject({ status: 'ambiguous' });
  });

  it('flag off: the writer sends directly and nothing is queued', async () => {
    const f = await due(false);
    expect(await scheduleCommercialFollowupRetryV1(f.id, 0, { db, fetchImpl: f.fetcher })).toMatchObject({ scheduled: true });
    expect(graphSends).toBe(1);
    expect(await ledger(f.id)).toMatchObject({ status: 'sent' });
    expect(await jobFor(f.id)).toBeUndefined();
  });
});
