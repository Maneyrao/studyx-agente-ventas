import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processSystem, type SystemJobContext, type SystemJobHandler } from '@/features/messaging/application/run-whatsapp-system-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';

/**
 * Guarantees of the per-chat WhatsApp lane (turns + system jobs share one queue per chat).
 * Public mode is used so one drain can see every chat of the workspace; handlers are fakes that count physical sends.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
const db = clients[0];
let workspaceId: string;
const slug = `lane-guarantees-${randomUUID()}`;
const account = { businessAccountId: '7771', phoneNumberId: '7772' };
const scope = () => ({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
const contactIds: string[] = [];
let senderSeed = 549_12_0_000_000;

beforeAll(async () => {
  if (!db) return;
  const [row] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Lane guarantees') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(db).create(scope(), 'meta');
});
/** Tests share one workspace: retire whatever an earlier test left open so each starts from an empty lane. */
beforeEach(async () => {
  if (!db) return;
  await db`UPDATE studyx_private.whatsapp_system_jobs SET state='dead',lease_until=NULL,token=NULL WHERE workspace_id=${workspaceId}::uuid AND state IN ('pending','leased','held')`;
  await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='completed',lease_until=NULL,token=NULL WHERE state IN ('pending','leased','held') AND capture_id IN
    (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid)`;
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => {
  if (!db) return;
  await db`DELETE FROM studyx_private.whatsapp_system_jobs WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id IN
    (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid)`;
  await db`DELETE FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_scoped_identities WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM workspace_contacts WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM channel_threads WHERE contact_id = ANY(${contactIds}::uuid[])`;
  await db`DELETE FROM contacts WHERE id = ANY(${contactIds}::uuid[])`;
  await db`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
  await db`DELETE FROM workspaces WHERE id=${workspaceId}::uuid`;
  await Promise.all(clients.map(client => client.end()));
});

/** Whole-channel scope plus the chat_followup lane flag; every kind in these tests uses chat_followup. */
function openLane() {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', 'true');
  vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ ...scope(), mode: 'public', allowedEffects: ['turn'] }));
  vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
}
async function chat() {
  const sender = String(senderSeed++);
  const [contact] = await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+' + sender},'whatsapp') RETURNING id`;
  const contactId = contact.id as string; contactIds.push(contactId);
  await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspaceId}::uuid,${contactId}::uuid)`;
  const [thread] = await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
    VALUES(${contactId}::uuid,'meta','direct','whatsapp',${'ext-' + sender}) RETURNING id`;
  await db`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},${sender},${contactId}::uuid,${thread.id}::uuid)`;
  return { sender, contactId };
}
async function capture(sender: string) {
  openLane();
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
    payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], db);
  return messageId;
}
async function enqueue(contactId: string, quiet: 'none' | 'contact_hours' = 'none') {
  const [row] = await db`SELECT * FROM studyx_private.whatsapp_system_enqueue(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},
    ${contactId}::uuid,'chat_followup',${randomUUID()}::uuid,${randomUUID()},${JSON.stringify({ text: 'hola' })}::text::jsonb,
    ${JSON.stringify({ owner: 'meta', revision: 1 })}::text::jsonb,${new Date().toISOString()}::timestamptz,${quiet})`;
  return row as { id: string };
}
async function claimAny(worker = 'w') {
  const [row] = await db`SELECT * FROM studyx_private.whatsapp_inbox_claim(${worker},120000::integer,${workspaceId}::uuid,
    ${account.businessAccountId},${account.phoneNumberId},'*')`;
  return row as { capture_id: string | null; job_type: 'turn' | 'system'; system_job: { id: string } | null; token: string } | undefined;
}
const settleTurn = (claim: { capture_id: string | null; token: string }) =>
  db`SELECT studyx_private.whatsapp_inbox_settle_result(${claim.capture_id}::uuid,${claim.token}::uuid,true,0,false,NULL,NULL,NULL)`;
const state = async (id: string) => (await db`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE id=${id}::uuid`)[0];
const turnStates = async (sender: string) => (await db`SELECT j.state FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
  WHERE e.workspace_id=${workspaceId}::uuid AND e.payload #>> '{message,from}'=${sender}`).map(r => r.state as string);

const quietContext = (overrides: Partial<SystemJobContext> = {}) => async (): Promise<SystemJobContext> => ({
  latestInboundAt: null, phoneE164: '+5491100000000', workspaceTimezone: 'America/Argentina/Buenos_Aires',
  currentRoute: { owner: 'meta', revision: 1 }, ...overrides });

/** One drain of the real queue; turns and system jobs go to recording fakes (the real gates still run for system jobs). */
function drain(workerId: string, opts: { handler?: SystemJobHandler; now?: () => Date; events?: string[] } = {}) {
  openLane();
  const handler: SystemJobHandler = opts.handler ?? (async () => ({ outcome: 'sent', reason: null }));
  return drainWhatsAppInbox({ enabled: true, workerId, jobs: new PostgresWhatsAppInboxJobs(db, scope()), settlers: {}, sleep: async () => {},
    processCapture: async () => { opts.events?.push('turn'); return { outcome: 'done' }; },
    processStatus: async () => ({ outcome: 'done' }),
    processSystem: job => processSystem(job, { handlers: { chat_followup: handler }, loadContext: quietContext(), now: opts.now }) });
}

run('per-chat WhatsApp lane guarantees', () => {
  it('G1 a turn always finishes: it is claimed and completed in one drain once a system lease lapses', async () => {
    const { sender, contactId } = await chat();
    const held = await enqueue(contactId); const later = await enqueue(contactId);
    const system = (await claimAny('dead-system-worker'))!;
    expect(system.system_job?.id).toBe(held.id);
    await capture(sender);
    const sends: string[] = [];
    const handler: SystemJobHandler = async job => { sends.push(job.systemJobId); return { outcome: 'sent', reason: null }; };
    const events: string[] = [];
    // While the lease is live the chat belongs to the system job: nothing is claimed.
    expect(await drain('during-lease', { handler, events })).toMatchObject({ claimed: 0 });
    await db`UPDATE studyx_private.whatsapp_system_jobs SET lease_until=now()-interval '1 second' WHERE id=${held.id}::uuid`;
    const counts = await drain('after-lease', { handler, events });
    expect(events).toEqual(['turn']);
    expect(await turnStates(sender)).toEqual(['completed']);
    expect(counts.claimed).toBeGreaterThanOrEqual(1);
    // The turn went first; the queued system jobs follow it in the same drain, oldest first.
    expect(sends).toEqual([held.id, later.id]);
  });

  it('G2 at most one send per system job, however many workers race and however often it is re-drained', async () => {
    const { contactId } = await chat();
    const job = await enqueue(contactId);
    let sends = 0;
    const handler: SystemJobHandler = async () => { sends++; await new Promise(resolve => setTimeout(resolve, 150)); return { outcome: 'sent', reason: null }; };
    await Promise.all(['w1', 'w2', 'w3'].map(worker => drain(worker, { handler })));
    expect(sends).toBe(1);
    expect(await state(job.id)).toMatchObject({ state: 'completed', attempts: 1 });
    await drain('rerun', { handler });
    expect(sends).toBe(1);
  });

  it('G3 nothing from the system while the contact has an unprocessed inbound; it runs after the turn completes', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    await capture(sender);
    const turn = (await claimAny())!;
    expect(turn.job_type).toBe('turn');
    expect(await claimAny('other')).toBeUndefined();
    // Even with the turn parked (not due yet) the system job stays put.
    await db`SELECT studyx_private.whatsapp_inbox_settle_result(${turn.capture_id}::uuid,${turn.token}::uuid,false,60000,false,NULL,NULL,NULL)`;
    expect(await claimAny('other')).toBeUndefined();
    expect(await state(job.id)).toMatchObject({ state: 'pending', attempts: 0 });
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id=${turn.capture_id}::uuid`;
    const again = (await claimAny())!;
    expect(again.job_type).toBe('turn');
    await settleTurn(again);
    let sends = 0;
    await drain('after-turn', { handler: async () => { sends++; return { outcome: 'sent', reason: null }; } });
    expect(sends).toBe(1);
    expect(await state(job.id)).toMatchObject({ state: 'completed' });
  });

  it('G4 the turn has priority over a system job that is also due, even an older one', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    await capture(sender);
    const first = (await claimAny())!;
    expect(first.job_type).toBe('turn');
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='pending',token=NULL,lease_until=NULL WHERE capture_id=${first.capture_id}::uuid`;
    const events: string[] = [];
    await drain('priority', { events, handler: async () => { events.push('system'); return { outcome: 'sent', reason: null }; } });
    expect(events).toEqual(['turn', 'system']);
    expect(await state(job.id)).toMatchObject({ state: 'completed' });
  });

  it('G5 FIFO per chat, and a chat whose head is waiting does not block another chat', async () => {
    const a = await chat(); const b = await chat();
    const a1 = await enqueue(a.contactId); const a2 = await enqueue(a.contactId); const a3 = await enqueue(a.contactId);
    const b1 = await enqueue(b.contactId);
    const calls: string[] = [];
    let failA1Once = true;
    const handler: SystemJobHandler = async job => {
      calls.push(job.systemJobId);
      if (job.systemJobId === a1.id && failA1Once) { failA1Once = false; return { outcome: 'retryable', reason: 'WHATSAPP_429' }; }
      return { outcome: 'sent', reason: null };
    };
    await drain('fifo-1', { handler });
    // A1 backs off, which fences A2/A3 behind it, yet B1 is served.
    expect(calls).toEqual([a1.id, b1.id]);
    expect((await state(a2.id)).state).toBe('pending');
    await db`UPDATE studyx_private.whatsapp_system_jobs SET next_attempt_at=now()-interval '1 second' WHERE id=${a1.id}::uuid`;
    await drain('fifo-2', { handler });
    expect(calls).toEqual([a1.id, b1.id, a1.id, a2.id, a3.id]);
  });

  it('G6 an uncertain send freezes only that contact', async () => {
    const a = await chat(); const b = await chat();
    const a1 = await enqueue(a.contactId); const a2 = await enqueue(a.contactId); const b1 = await enqueue(b.contactId);
    const calls: string[] = [];
    const handler: SystemJobHandler = async job => {
      calls.push(job.systemJobId);
      return job.systemJobId === a1.id ? { outcome: 'retryable', reason: 'LOGICAL_SEND_UNCERTAIN' } : { outcome: 'sent', reason: null };
    };
    await drain('uncertain-1', { handler });
    await drain('uncertain-2', { handler });
    expect((await state(a1.id)).state).toBe('held');
    expect(calls).toContain(b1.id);
    expect(calls).not.toContain(a2.id);
    expect((await state(a2.id)).state).toBe('pending');
    expect(await state(b1.id)).toMatchObject({ state: 'completed' });
    // Past the unconfirmed-send timeout the contact is released; the held job itself is never resent.
    await db`UPDATE studyx_private.whatsapp_system_jobs SET settled_at=now()-interval '16 minutes' WHERE id=${a1.id}::uuid`;
    await drain('uncertain-3', { handler });
    expect(calls.filter(id => id === a1.id)).toHaveLength(1);
    expect(await state(a2.id)).toMatchObject({ state: 'completed' });
  });

  it('G7 quiet hours are judged at execution time', async () => {
    const quiet = await chat(); const open = await chat();
    const gated = await enqueue(quiet.contactId, 'contact_hours'); const free = await enqueue(open.contactId, 'none');
    // 03:00 in Buenos Aires (UTC-3), tomorrow, so the rescheduled attempt is in the future for the database too.
    const night = new Date(); night.setUTCDate(night.getUTCDate() + 2); night.setUTCHours(6, 0, 0, 0);
    const calls: string[] = [];
    await drain('night', { now: () => night, handler: async job => { calls.push(job.systemJobId); return { outcome: 'sent', reason: null }; } });
    expect(calls).toEqual([free.id]);
    const row = await state(gated.id);
    expect(row).toMatchObject({ state: 'pending', settlement_kind: 'waiting', last_reason_code: 'QUIET_HOURS_DEFERRED', failure_count: 0 });
    const next = new Date(row.next_attempt_at);
    const localHour = (next.getUTCHours() + 24 - 3) % 24;
    expect(next.getTime()).toBeGreaterThan(night.getTime());
    expect(next.getTime() - night.getTime()).toBeLessThan(12 * 3_600_000);
    expect(localHour).toBeGreaterThanOrEqual(6); expect(localHour).toBeLessThanOrEqual(11);
    expect(await state(free.id)).toMatchObject({ state: 'completed' });
  });

  it('G8 the kill switch leaves system jobs untouched while turns are still processed', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    await capture(sender);
    vi.stubEnv('STUDYX_SYSTEM_JOBS_EXECUTION', 'off');
    let sends = 0; const events: string[] = [];
    await drain('kill', { events, handler: async () => { sends++; return { outcome: 'sent', reason: null }; } });
    expect(events).toEqual(['turn']);
    expect(await turnStates(sender)).toEqual(['completed']);
    expect(sends).toBe(0);
    expect(await state(job.id)).toMatchObject({ state: 'pending', attempts: 0, failure_count: 0 });
  });
});
