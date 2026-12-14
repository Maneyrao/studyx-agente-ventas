import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import { sendChatFollowups } from '@/features/conversation/application/send-chat-followups';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processSystem, systemJobHandlers, systemJobSettlers } from '@/features/messaging/application/run-whatsapp-system-job';

// Quiet hours depend on the wall clock; only the deferral test turns the real rule on.
const quiet = vi.hoisted(() => ({ real: false }));
vi.mock('@/shared/conversation/contact-quiet-hours', async (original) => {
  const actual = await original<typeof import('@/shared/conversation/contact-quiet-hours')>();
  return { ...actual, quietHoursDecisionV1: (input: Parameters<typeof actual.quietHoursDecisionV1>[0]) =>
    quiet.real ? actual.quietHoursDecisionV1(input) : { allowed: true as const } };
});
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('chat follow-ups on the per-chat WhatsApp system lane', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `chat-followup-lane-${randomUUID()}`;
  let workspaceId: string;
  beforeAll(async () => {
    db = openLocalTestDatabase();
    const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Studyx') RETURNING id`; workspaceId = w.id;
  });
  beforeEach(() => {
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug); vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    vi.stubEnv('BOTPRESS_API_TOKEN', ''); vi.stubEnv('BOTPRESS_BOT_ID', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    quiet.real = false;
    await db`UPDATE agent_a_chat_followups SET state='cancelled' WHERE workspace_id=${workspaceId}::uuid AND state IN ('scheduled','queued')`;
    await db`UPDATE studyx_private.whatsapp_system_jobs SET state='dead',lease_until=NULL,token=NULL WHERE workspace_id=${workspaceId}::uuid AND state IN ('pending','leased')`;
    vi.unstubAllGlobals();
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  async function fixture() {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    const scope = { workspaceId, wabaId: String(randomInt(1e6, 1e7)), phoneNumberId: String(randomInt(1e6, 1e7)) };
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    const sender = `1512${randomInt(1e8, 1e9)}`, id = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+' + sender, ['turn', 'message', 'media', 'payment', 'followup', 'projection']);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'message', message_id: id, status: '', occurred_at: new Date().toISOString(), payload: { message: { id, from: sender, type: 'text', text: { body: 'Retomamos por chat' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    const turn = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [c] = await db`SELECT contact_id,channel_thread_id FROM conversations WHERE id=${turn.conversationId}::uuid`;
    await db`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${c.contact_id}::uuid AND state IN ('waiting','claimed')`;
    // The captured inbound was answered: its turn job must not run again in the drain.
    await db`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${capture.id}::uuid,'answered','completed')
      ON CONFLICT(capture_id) DO UPDATE SET state='completed',lease_until=NULL,token=NULL`;
    const [job] = await db`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at)
      VALUES(${workspaceId}::uuid,${c.contact_id}::uuid,${turn.conversationId}::uuid,${c.channel_thread_id}::uuid,'scheduled',now()-interval '1 second','Retomar el curso',now()) RETURNING id`;
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN', 'fixture'); vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION', 'v23.0'); vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', scope.wabaId);
    return { scope, sender, job, contactId: c.contact_id as string };
  }
  const cron = (now?: Date) => sendChatFollowups({ store: new PostgresChatFollowups(db), compose: vi.fn(async () => 'Retomamos por aquí?'),
    sender: (to: string) => createManagedOutboundSender(db, to, undefined, true, undefined, true), ...(now ? { now: () => now } : {}) });
  const ledger = async (id: string) => (await db`SELECT state,result_reason,delivery_id,lease_token FROM agent_a_chat_followups WHERE id=${id}::uuid`)[0];
  const systemJobs = (id: string) => db`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE ledger_id=${id}::uuid`;
  const okFetch = () => { const f = vi.fn<typeof fetch>(async () => Response.json({ messages: [{ id: 'wamid.' + randomUUID() }] })); vi.stubGlobal('fetch', f); return f; };
  const drain = (f: Awaited<ReturnType<typeof fixture>>, processSystemOverride?: Parameters<typeof drainWhatsAppInbox>[0] extends infer O ? O extends { processSystem?: infer P } ? P : never : never) =>
    drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(db, f.scope), workerId: 'lane', processSystem: processSystemOverride });

  it('queues a due follow-up instead of sending, then the drain sends once and completes the ledger', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    expect(await cron()).toEqual({ sent: 0, blocked: 0, retryable: 0, queued: 1 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await ledger(f.job.id)).toMatchObject({ state: 'queued', lease_token: null });
    const [job] = await systemJobs(f.job.id);
    expect(job).toMatchObject({ kind: 'chat_followup', idempotency_key: `agent-a-chat-followup:${f.job.id}`, state: 'pending', quiet_policy: 'contact_hours' });
    expect(job.window_expires_at).not.toBeNull();
    // The cron does not re-claim a queued row.
    expect(await cron()).toEqual({ sent: 0, blocked: 0, retryable: 0, queued: 0 });
    expect(await systemJobs(f.job.id)).toHaveLength(1);
    await drain(f);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).to).toBe(f.sender);
    const done = await ledger(f.job.id);
    expect(done).toMatchObject({ state: 'sent', result_reason: null }); expect(done.delivery_id).not.toBeNull();
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed' });
    await drain(f); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('marks the ledger handled without sending when the contact wrote after the message was composed', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET composed_after=now()-interval '1 hour' WHERE ledger_id=${f.job.id}::uuid`;
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    expect(await ledger(f.job.id)).toMatchObject({ state: 'cancelled', result_reason: 'SYSTEM_JOB_SUPERSEDED' });
  });

  it('reschedules outside contact hours and keeps the ledger queued', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    // 01:23 in New York (the +1512 contact).
    const night = new Date(); night.setUTCHours(6, 23, 0, 0);
    quiet.real = true;
    await drain(f, job => processSystem(job, { now: () => night }));
    expect(fetcher).not.toHaveBeenCalled();
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'pending', last_reason_code: 'QUIET_HOURS_DEFERRED' });
    expect(await ledger(f.job.id)).toMatchObject({ state: 'queued' });
  });

  it('sends once when the handler and the settler both run twice (crash re-run)', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await new PostgresWhatsAppInboxJobs(db, f.scope).claimWork('crash', 60_000);
    if (!claimed || !('systemJobId' in claimed)) throw new Error('expected a system job');
    const first = await systemJobHandlers.chat_followup!(claimed), second = await systemJobHandlers.chat_followup!(claimed);
    expect(first).toEqual({ outcome: 'sent', reason: null }); expect(second).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const settlement = { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' } as const;
    await systemJobSettlers.chat_followup!(claimed, settlement); await systemJobSettlers.chat_followup!(claimed, settlement);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'sent' });
  });

  it('puts the follow-up back on the schedule when the route changed owner before the send', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET expected_route='{"owner":"botpress"}'::jsonb WHERE ledger_id=${f.job.id}::uuid`;
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'dead', last_reason_code: 'WHATSAPP_SCHEDULE_OWNER_CHANGED' });
    expect(['scheduled', 'blocked']).toContain((await ledger(f.job.id)).state);
  });

  it('closes the lane job and never sends when a queued follow-up is cancelled', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE agent_a_chat_followups SET state='cancelled',result_reason='CUSTOMER_CANCELLED' WHERE id=${f.job.id}::uuid`;
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await ledger(f.job.id)).toMatchObject({ state: 'cancelled', result_reason: 'CUSTOMER_CANCELLED' });
  });

  it('closes the lane job when a queued follow-up expires', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE agent_a_chat_followups SET scheduled_at=now()-interval '3 days' WHERE id=${f.job.id}::uuid`;
    await new PostgresChatFollowups(db).expire();
    expect(await ledger(f.job.id)).toMatchObject({ state: 'expired' });
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'expired' });
    await drain(f); expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not send a quarantined queued follow-up, even when its job is already leased', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await new PostgresWhatsAppInboxJobs(db, f.scope).claimWork('quarantine', 60_000);
    if (!claimed || !('systemJobId' in claimed)) throw new Error('expected a system job');
    await db`UPDATE agent_a_chat_followups SET pilot_quarantined_at=now(),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${f.job.id}::uuid`;
    expect(await systemJobHandlers.chat_followup!(claimed)).toMatchObject({ reason: 'CHAT_FOLLOWUP_NO_LONGER_QUEUED' });
    expect(fetcher).not.toHaveBeenCalled();
    // A settler cannot resurrect it either.
    await systemJobSettlers.chat_followup!(claimed, { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' });
    expect(await ledger(f.job.id)).toMatchObject({ state: 'queued' });
  });

  it('does not send a queued follow-up cancelled after its job was leased', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await new PostgresWhatsAppInboxJobs(db, f.scope).claimWork('cancel', 60_000);
    if (!claimed || !('systemJobId' in claimed)) throw new Error('expected a system job');
    await db`UPDATE agent_a_chat_followups SET state='cancelled',result_reason='SUPERSEDED' WHERE id=${f.job.id}::uuid`;
    expect(await systemJobHandlers.chat_followup!(claimed)).toMatchObject({ outcome: 'rejected_by_policy' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('creates no job when the ledger compare-and-set fails', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture();
    const row = { id: f.job.id as string, workspace_id: workspaceId, contact_id: f.contactId, conversation_id: randomUUID(), thread_id: randomUUID(),
      lease_token: randomUUID(), topic: 'x', resume_text: null };
    const queued = await new PostgresChatFollowups(db).enqueue(row, { wabaId: f.scope.wabaId, phoneNumberId: f.scope.phoneNumberId, revision: 1,
      composedAfter: new Date(), windowExpiresAt: new Date(Date.now() + 3_600_000),
      payload: { address: 'x', text: 'x', authorizedEgress: {} as never, workspaceId, contactId: f.contactId, conversationId: row.conversation_id } });
    expect(queued).toBe(false);
    expect(await systemJobs(f.job.id)).toHaveLength(0);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'scheduled' });
  });

  it('keeps the old direct path when the flag is off', async () => {
    const f = await fixture(), fetcher = okFetch();
    expect(await cron()).toEqual({ sent: 1, blocked: 0, retryable: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await systemJobs(f.job.id)).toHaveLength(0);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'sent' });
  });
  it('drains and settles a queued job after the writer flag is turned off', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    expect(await ledger(f.job.id)).toMatchObject({ state: 'queued' });
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'false');
    await drain(f);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'sent' });
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed' });
  });

  it('with the kill switch on the writer sends directly even if its lane flag is on', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    vi.stubEnv('STUDYX_SYSTEM_JOBS_EXECUTION', 'off');
    const f = await fixture(), fetcher = okFetch();
    expect(await cron()).toEqual({ sent: 1, blocked: 0, retryable: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await systemJobs(f.job.id)).toHaveLength(0);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'sent' });
  });

  it('never sends from a handler that outlived its lease, and the next lease holder sends exactly once', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const jobs = new PostgresWhatsAppInboxJobs(db, f.scope);
    const stale = await jobs.claimWork('worker-a', 60_000, 300);
    if (!stale || !('systemJobId' in stale)) throw new Error('expected a system job');
    await new Promise(resolve => setTimeout(resolve, 500));
    // The lease lapsed while worker A was still busy: its send must not reach the provider.
    expect(await systemJobHandlers.chat_followup!(stale)).toMatchObject({ outcome: 'rejected_by_policy', reason: 'SYSTEM_JOB_LEASE_LOST' });
    expect(fetcher).not.toHaveBeenCalled();
    const fresh = await jobs.claimWork('worker-b', 60_000, 30_000);
    if (!fresh || !('systemJobId' in fresh)) throw new Error('expected the reclaimed job');
    expect(fresh.token).not.toBe(stale.token);
    expect(await systemJobHandlers.chat_followup!(fresh)).toEqual({ outcome: 'sent', reason: null });
    // Worker A wakes up again: it holds a stale token and neither sends nor settles.
    await systemJobHandlers.chat_followup!(stale);
    expect(await jobs.settleSystem(stale, { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' })).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('re-runs a settler that gave up: the job is flagged, a later drain closes the ledger and clears the flag', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const broken = vi.fn().mockRejectedValue(new Error('ledger unavailable'));
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(db, f.scope), workerId: 'lane-broken',
      settlers: { chat_followup: broken }, sleep: async () => undefined });
    expect(counts.failed).toBe(1); expect(broken).toHaveBeenCalledTimes(3);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'queued' });
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed', settler_pending: true });
    await drain(f);
    expect(await ledger(f.job.id)).toMatchObject({ state: 'sent' });
    expect((await systemJobs(f.job.id))[0]).toMatchObject({ state: 'completed', settler_pending: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('stamps composed_after before composing, so a message that arrives while composing supersedes the follow-up', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    const f = await fixture(), fetcher = okFetch();
    let composingAt = 0;
    await sendChatFollowups({ store: new PostgresChatFollowups(db), sender: (to: string) => createManagedOutboundSender(db, to, undefined, true, undefined, true),
      compose: async () => { composingAt = Date.now(); await new Promise(resolve => setTimeout(resolve, 50)); return 'Retomamos por aquí?'; } });
    const [job] = await systemJobs(f.job.id);
    expect(new Date(job.composed_after).getTime()).toBeLessThanOrEqual(composingAt);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
