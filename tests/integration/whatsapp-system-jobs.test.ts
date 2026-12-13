import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { systemJobHandlers } from '@/features/messaging/application/run-whatsapp-system-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
const db = clients[0];
let workspaceId: string;
const slug = `system-jobs-${randomUUID()}`;
const account = { businessAccountId: '8991', phoneNumberId: '8992' };
const scope = () => ({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
const contactIds: string[] = [];
let senderSeed = 549_11_0_000_000;

beforeAll(async () => {
  if (!db) return;
  const [row] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'System jobs') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(db).create(scope(), 'meta');
});
/** Tests share one workspace: retire whatever an earlier test left open so each starts from an empty lane. */
beforeEach(async () => {
  if (!db) return;
  await db`UPDATE studyx_private.whatsapp_system_jobs SET state='dead',lease_until=NULL,token=NULL WHERE workspace_id=${workspaceId}::uuid AND state IN ('pending','leased')`;
  await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='completed',lease_until=NULL,token=NULL WHERE state IN ('pending','leased') AND capture_id IN
    (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid)`;
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); delete systemJobHandlers.chat_followup; });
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

/** A contact with a scoped WhatsApp identity; `extraSender` adds a second identity for the same contact. */
async function chat(extraSender = false) {
  const sender = String(senderSeed++);
  const [contact] = await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+' + sender},'whatsapp') RETURNING id`;
  const contactId = contact.id as string; contactIds.push(contactId);
  await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspaceId}::uuid,${contactId}::uuid)`;
  const senders = extraSender ? [sender, String(senderSeed++)] : [sender];
  for (const id of senders) {
    const [thread] = await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
      VALUES(${contactId}::uuid,'meta','direct','whatsapp',${'ext-' + id}) RETURNING id`;
    await db`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
      VALUES(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},${id},${contactId}::uuid,${thread.id}::uuid)`;
  }
  return { sender, contactId, secondSender: senders[1] };
}
async function capture(sender: string) {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  stubWhatsAppPilotFixture(scope(), '+' + sender, ['turn']);
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
    payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], db);
  return messageId;
}
async function enqueue(contactId: string, idem: string = randomUUID(), extra: { composedAfter?: Date; kind?: string } = {}) {
  const [row] = await db`SELECT * FROM studyx_private.whatsapp_system_enqueue(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},
    ${contactId}::uuid,${extra.kind ?? 'chat_followup'},${randomUUID()}::uuid,${idem},${JSON.stringify({ text: 'hola' })}::jsonb,
    ${JSON.stringify({ owner: 'meta', revision: 1 })}::jsonb,${(extra.composedAfter ?? new Date()).toISOString()}::timestamptz,'none')`;
  return row;
}
/** Claim through the inner function so one test can see every chat; system scope '*'. */
async function claimAny(worker = 'w', leaseMs = 120_000) {
  const [row] = await db`SELECT * FROM studyx_private.whatsapp_inbox_claim(${worker},${leaseMs}::integer,${workspaceId}::uuid,
    ${account.businessAccountId},${account.phoneNumberId},'*')`;
  return row as { capture_id: string | null; job_type: 'turn' | 'system'; system_job: { id: string; chat_key: string } | null; token: string } | undefined;
}
const settleTurn = (claim: { capture_id: string | null; token: string }) =>
  db`SELECT studyx_private.whatsapp_inbox_settle_result(${claim.capture_id}::uuid,${claim.token}::uuid,true,0,false,NULL,NULL,NULL)`;
const settleSystem = (id: string, token: string, state = 'completed') =>
  db`SELECT studyx_private.whatsapp_system_settle(${id}::uuid,${token}::uuid,${state},'SYSTEM_JOB_SENT','completed',NULL)`;
const state = async (id: string) => (await db`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE id=${id}::uuid`)[0];

run('system jobs in the per-chat WhatsApp lane', () => {
  it('enqueues idempotently on (workspace, contact, key) and derives the inbox chat key', async () => {
    const { sender, contactId } = await chat();
    const first = await enqueue(contactId, 'same-key');
    const again = await enqueue(contactId, 'same-key');
    expect(again.id).toBe(first.id);
    expect(first.chat_key).toBe(`${workspaceId}:${account.businessAccountId}:${account.phoneNumberId}:${sender}`);
    expect((await enqueue(contactId, 'other-key')).id).not.toBe(first.id);
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_system_jobs WHERE contact_id=${contactId}::uuid`).toHaveLength(2);
    await expect(enqueue(randomUUID())).rejects.toThrow();
  });

  it('holds a system job while a turn of the same chat is pending or leased', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    await capture(sender);
    const turn = await claimAny();
    expect(turn?.job_type).toBe('turn');
    expect(await claimAny('other')).toBeUndefined();
    await settleTurn(turn!);
    const system = await claimAny();
    expect(system?.job_type).toBe('system');
    expect(system?.capture_id).toBeNull();
    expect(system?.system_job?.id).toBe(job.id);
    await settleSystem(job.id, system!.token);
  });

  it('holds a system job behind a pending turn that is not due yet', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    await capture(sender);
    const turn = (await claimAny())!;
    await db`SELECT studyx_private.whatsapp_inbox_settle_result(${turn.capture_id}::uuid,${turn.token}::uuid,false,60000,false,NULL,NULL,NULL)`;
    expect(await claimAny()).toBeUndefined();
    expect((await state(job.id)).state).toBe('pending');
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='completed' WHERE capture_id=${turn.capture_id}::uuid`;
    expect((await claimAny())?.system_job?.id).toBe(job.id);
  });

  it('does not claim while the contact has an inbound pending on another sender identity', async () => {
    const { secondSender, contactId } = await chat(true);
    const job = await enqueue(contactId);
    await capture(secondSender!);
    // Park that inbound's turn one minute out so the only remaining gate is the contact-level guard.
    const turn = (await claimAny())!;
    expect(turn.job_type).toBe('turn');
    await db`SELECT studyx_private.whatsapp_inbox_settle_result(${turn.capture_id}::uuid,${turn.token}::uuid,false,60000,false,NULL,NULL,NULL)`;
    const [{ pending }] = await db`SELECT studyx_private.whatsapp_contact_inbound_pending(${workspaceId}::uuid,${contactId}::uuid) AS pending`;
    expect(pending).toBe(true);
    expect(await claimAny()).toBeUndefined();
    expect((await state(job.id)).state).toBe('pending');
  });

  it('keeps a pending turn waiting while a system job of the chat holds an unexpired lease', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    const system = (await claimAny())!;
    expect(system.job_type).toBe('system');
    await capture(sender);
    expect(await claimAny('turn-worker')).toBeUndefined();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET lease_until=now()-interval '1 second' WHERE id=${job.id}::uuid`;
    // An expired lease no longer fences the turn, and the stale holder can no longer settle.
    const turn = await claimAny('turn-worker');
    expect(turn?.job_type).toBe('turn');
    expect((await settleSystem(job.id, system.token))[0].whatsapp_system_settle).toBe(false);
    await settleTurn(turn!);
  });

  it('serves system jobs of one chat first-in first-out, and another chat is not blocked', async () => {
    const a = await chat(); const b = await chat();
    const first = await enqueue(a.contactId); const second = await enqueue(a.contactId); const other = await enqueue(b.contactId);
    const claimedFirst = (await claimAny())!;
    expect(claimedFirst.system_job?.id).toBe(first.id);
    // Chat A is fenced by its leased head; chat B still flows.
    const claimedOther = (await claimAny())!;
    expect(claimedOther.system_job?.id).toBe(other.id);
    expect(await claimAny()).toBeUndefined();
    await settleSystem(first.id, claimedFirst.token);
    await settleSystem(other.id, claimedOther.token);
    const claimedSecond = (await claimAny())!;
    expect(claimedSecond.system_job?.id).toBe(second.id);
    await settleSystem(second.id, claimedSecond.token);
  });

  it('fences later jobs behind an earlier pending one that is not due yet', async () => {
    const { contactId } = await chat();
    const first = await enqueue(contactId); const second = await enqueue(contactId);
    const claimed = (await claimAny())!;
    await db`SELECT studyx_private.whatsapp_system_settle(${first.id}::uuid,${claimed.token}::uuid,'pending','QUIET_HOURS_DEFERRED','waiting',now()+interval '1 hour')`;
    expect(await claimAny()).toBeUndefined();
    expect((await state(second.id)).state).toBe('pending');
  });

  it('settles only with the live token and lease, and exposes ownership', async () => {
    const { contactId } = await chat();
    const job = await enqueue(contactId);
    const claimed = (await claimAny())!;
    const owned = (token: string) => db`SELECT studyx_private.whatsapp_system_lease_owned(${job.id}::uuid,${token}::uuid,${workspaceId}::uuid,
      ${account.businessAccountId},${account.phoneNumberId}) AS owned`.then(rows => rows[0].owned);
    expect(await owned(claimed.token)).toBe(true);
    expect(await owned(randomUUID())).toBe(false);
    expect((await settleSystem(job.id, randomUUID()))[0].whatsapp_system_settle).toBe(false);
    expect((await settleSystem(job.id, claimed.token))[0].whatsapp_system_settle).toBe(true);
    expect(await owned(claimed.token)).toBe(false);
    expect(await state(job.id)).toMatchObject({ state: 'completed', settlement_kind: 'completed', token: null });
  });

  it('settles a claimed job with no handler as held and never sends', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    stubWhatsAppPilotFixture(scope(), '+' + sender, ['turn']);
    const jobs = new PostgresWhatsAppInboxJobs(db, scope());
    const counts = await drainWhatsAppInbox({ enabled: true, jobs, workerId: 'system-drain' });
    expect(counts).toMatchObject({ claimed: 1, failed: 0 });
    expect(await state(job.id)).toMatchObject({ state: 'held', last_reason_code: 'SYSTEM_JOB_HANDLER_MISSING', settlement_kind: 'held', token: null });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await jobs.nextDueInMs()).toBeNull();
  });

  it('leaves a claimed job untouched under the execution kill switch', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    const handler = vi.fn(async () => ({ outcome: 'sent' as const, reason: null }));
    systemJobHandlers.chat_followup = handler;
    vi.stubEnv('STUDYX_SYSTEM_JOBS_EXECUTION', 'off');
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    stubWhatsAppPilotFixture(scope(), '+' + sender, ['turn']);
    await drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(db, scope()), workerId: 'system-off' });
    expect(handler).not.toHaveBeenCalled();
    expect(await state(job.id)).toMatchObject({ state: 'held', last_reason_code: 'SYSTEM_JOBS_EXECUTION_OFF' });
  });

  it('runs the registered handler through the generic gates and completes the job', async () => {
    const { sender, contactId } = await chat();
    const job = await enqueue(contactId);
    const handler = vi.fn(async () => ({ outcome: 'sent' as const, reason: null }));
    systemJobHandlers.chat_followup = handler;
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    stubWhatsAppPilotFixture(scope(), '+' + sender, ['turn']);
    await drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(db, scope()), workerId: 'system-run' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await state(job.id)).toMatchObject({ state: 'completed', settlement_kind: 'completed' });
  });

  it('counts system jobs in next-due and readiness stats', async () => {
    const { contactId } = await chat();
    const [before] = await db`SELECT * FROM studyx_private.whatsapp_system_job_stats(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId})`;
    const job = await enqueue(contactId);
    await db`UPDATE studyx_private.whatsapp_system_jobs SET next_attempt_at=now()+interval '30 seconds' WHERE id=${job.id}::uuid`;
    const [{ due }] = await db`SELECT studyx_private.whatsapp_inbox_next_due_ms(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId}) AS due`;
    expect(Number(due)).toBeGreaterThan(20_000); expect(Number(due)).toBeLessThanOrEqual(30_000);
    const [after] = await db`SELECT * FROM studyx_private.whatsapp_system_job_stats(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId})`;
    expect(after.pending).toBe(before.pending + 1);
    expect(after.oldest_pending_age_seconds).not.toBeNull();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET state='dead' WHERE id=${job.id}::uuid`;
  });
});
