import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { readDirectWhatsAppJobOwnership } from '@/features/messaging/adapters/whatsapp-direct-job-ownership';
import { createDirectWhatsAppProcessors } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { assertLegacyWhatsAppIngressOwnership } from '@/features/messaging/adapters/postgres-whatsapp-direct-ingress';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(2) : [];
let workspaceId: string;
const slug = `inbox-recovery-${randomUUID()}`;
const account = { businessAccountId: '7891', phoneNumberId: '7892' };
beforeAll(async () => {
  if (!clients.length) return;
  const [row] = await clients[0]`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Recovery') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(clients[0]).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
});
afterAll(async () => {
  if (!clients.length) return;
  await clients[0]`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id IN
    (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid)`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM workspaces WHERE id=${workspaceId}::uuid`;
  vi.unstubAllEnvs();
  await Promise.all(clients.map(db => db.end()));
});
async function capture(sender: string, timestamp = new Date().toISOString()) {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn']);
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '', occurred_at: timestamp,
    payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], clients[0]);
  return messageId;
}
run('durable inbox recovery', () => {
  it('allows the runtime to lock routes and claim without ownership rewrite privileges', async () => {
    await clients[0].begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      const [permissions] = await tx`SELECT has_table_privilege(current_user,'studyx_private.whatsapp_routes','UPDATE') AS can_update`;
      expect(permissions.can_update).toBe(false);
      const routes = await tx`SELECT * FROM studyx_private.whatsapp_route_ingress_lock(${workspaceId}::uuid,${account.phoneNumberId})`;
      expect(routes).toHaveLength(1); expect(routes[0].owner).toBe('meta');
      const receipts = await tx`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`;
      expect(receipts).toHaveLength(0);
    });
  });

  it('only one consumer owns a chat, including incoming messages during processing', async () => {
    const a = new PostgresWhatsAppInboxJobs(clients[0], { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }); const b = new PostgresWhatsAppInboxJobs(clients[1], { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
    await capture('5491100001234');
    const jobs = await Promise.all([a.claim('a', 120000), b.claim('b', 120000)]);
    expect(jobs.filter(Boolean)).toHaveLength(1);
    const first = jobs.find(Boolean)!;
    await capture('5491100001234');
    expect(await b.claim('b', 120000)).toBeNull();
    expect(await a.finish({ ...first, token: randomUUID() })).toBe(false);
    expect(await a.finish(first)).toBe(true);
    const next = await b.claim('b', 120000);
    expect(next).not.toBeNull(); expect(next?.captureId).not.toBe(first.captureId);
    await b.finish(next!);
  });
  it('recovers an expired lease without another webhook and fences the old token', async () => {
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
    await capture('5491100001235');
    const first = (await jobs.claim('lost',120000))!;
    await clients[0]`UPDATE studyx_private.whatsapp_inbox_jobs SET lease_until=now()-interval '1 second' WHERE capture_id=${first.captureId}::uuid`;
    const recovered = (await jobs.claim('sweeper',120000))!;
    expect(recovered.captureId).toBe(first.captureId); expect(recovered.token).not.toBe(first.token);
    expect(await jobs.finish(first)).toBe(false); expect(await jobs.finish(recovered)).toBe(true);
  });
  it('fences a lease lost during normalization before model initiation and recovers with a new consumer', async () => {
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope);
    await capture('5491100001240');
    const first = (await jobs.claim('normalizing', 120000))!;
    const runModel = vi.fn();
    const deliver = vi.fn();
    const owns = async (job: typeof first) => clients[0].begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      return readDirectWhatsAppJobOwnership(tx, job);
    });
    expect(await owns(first)).toEqual({ owned: true });
    const processors = createDirectWhatsAppProcessors({ owns,
      coalesce: async () => {
        await clients[0]`UPDATE studyx_private.whatsapp_inbox_jobs SET lease_until=now()-interval '1 second' WHERE capture_id=${first.captureId}::uuid`;
        return { batchId: randomUUID() };
      }, confirmed: async () => null, claim: vi.fn().mockResolvedValue({ outcome: 'claimed' }), run: runModel, deliver, receipt: vi.fn() });
    expect(await processors.processCapture(first)).toMatchObject({ outcome: 'held', reason: 'WHATSAPP_JOB_LEASE_LOST' });
    expect(runModel).not.toHaveBeenCalled(); expect(deliver).not.toHaveBeenCalled();
    const recovered = (await new PostgresWhatsAppInboxJobs(clients[1], scope).claim('restarted', 120000))!;
    expect(recovered.captureId).toBe(first.captureId);
    expect(await owns(first)).toMatchObject({ owned: false, reason: 'WHATSAPP_JOB_LEASE_LOST' });
    expect(await owns(recovered)).toEqual({ owned: true });
    expect(await jobs.retry(first, 1, true)).toBe(false);
    expect(await jobs.finish(recovered)).toBe(true);
  });
  it('distinguishes legitimate route and participant changes and rejects cross-scope lease proofs', async () => {
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope);
    await capture('5491100001241');
    const first = (await jobs.claim('route-change', 120000))!;
    expect(await readDirectWhatsAppJobOwnership(clients[0], first)).toEqual({ owned: true });
    stubWhatsAppPilotFixture(scope, '+5491100001242', ['turn']);
    expect(await readDirectWhatsAppJobOwnership(clients[0], first)).toMatchObject({ reason: 'PILOT_SCOPE_DENIED' });
    stubWhatsAppPilotFixture(scope, '+5491100001241', ['turn']);
    await clients[0].begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      for (const token of [first.token, randomUUID()]) {
        const [result] = await tx`SELECT studyx_private.whatsapp_inbox_lease_owned(${first.captureId}::uuid,${token}::uuid,
          ${workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS owned`;
        expect(result.owned).toBe(token === first.token);
      }
      const [other] = await tx`SELECT studyx_private.whatsapp_inbox_lease_owned(${first.captureId}::uuid,${first.token}::uuid,
        ${workspaceId}::uuid,${scope.wabaId},'other-number') AS owned`;
      expect(other.owned).toBe(false);
      const [privilege] = await tx`SELECT has_table_privilege(current_user,'studyx_private.whatsapp_inbox_jobs','SELECT') AS allowed`;
      expect(privilege.allowed).toBe(false);
    });
    const rollback = new Error('rollback-route-fixture');
    await clients[0].begin(async tx => {
      const routes = new PostgresWhatsAppRouteStore(tx);
      await routes.changeOwner(scope, 1, 'botpress');
      expect(await readDirectWhatsAppJobOwnership(tx, first)).toMatchObject({ reason: 'WHATSAPP_ROUTE_OWNER_CHANGED' });
      await routes.changeOwner(scope, 2, 'meta');
      expect(await readDirectWhatsAppJobOwnership(tx, first)).toMatchObject({ reason: 'WHATSAPP_ROUTE_REVISION_CHANGED' });
      expect(await readDirectWhatsAppJobOwnership(tx, { ...first, expectedRevision: 3 })).toEqual({ owned: true });
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    await jobs.finish(first);
  });
  it('backs off and holds unsupported work without consuming it', async () => {
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
    await capture('5491100001236');
    const first = (await jobs.claim('retry',120000))!;
    expect(await jobs.retry(first,30000)).toBe(true);
    expect(await jobs.claim('retry',120000)).toBeNull();
    await clients[0]`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()-interval '1 second' WHERE capture_id=${first.captureId}::uuid`;
    const recovered = (await jobs.claim('retry',120000))!;
    expect(await jobs.retry(recovered,0,true)).toBe(true);
    const [row] = await clients[0]`SELECT state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${first.captureId}::uuid`;
    expect(row.state).toBe('held');
  });
  it('reconciles a receipt while its chat message lease awaits an uncertain send', async () => {
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const jobs = new PostgresWhatsAppInboxJobs(clients[0],scope);
    await capture('5491100001238',new Date(Date.now()-1000).toISOString());
    const pending = (await jobs.claim('waiting-for-receipt',120000))!;
    await captureWhatsAppWebhookBatch(slug,account,[{ kind:'status',message_id:`wamid.${randomUUID()}`,
      status:'delivered',occurred_at:new Date().toISOString(),payload:{ status:'delivered',recipient_id:'5491100001238' } }],clients[0]);
    const receipt = await jobs.claim('receipt-reconciler',120000);
    expect(receipt?.kind).toBe('status');
    await jobs.finish(receipt!); await jobs.finish(pending);
  });
  it('fences missing legacy number through verified integration bindings but preserves never-migrated integrations', async () => {
    await clients[0].begin(async tx => {
      const integrationId = `integration-${randomUUID()}`;
      const [contact] = await tx`INSERT INTO contacts(phone,channel_origin) VALUES(${'+54911'+Date.now().toString().slice(-8)},'whatsapp') RETURNING id`;
      await tx`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${workspaceId}::uuid,${contact.id}::uuid,'whatsapp')`;
      const [thread] = await tx`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
        VALUES(${contact.id}::uuid,'botpress',${integrationId},'whatsapp',${randomUUID()},jsonb_build_object('bot_phone_number_id',${account.phoneNumberId}::text)) RETURNING id`;
      await tx`INSERT INTO channel_account_thread_bindings(workspace_id,contact_id,provider,integration_id,channel,bot_phone_number_id,canonical_thread_id,reason)
        VALUES(${workspaceId}::uuid,${contact.id}::uuid,'botpress',${integrationId},'whatsapp',${account.phoneNumberId},${thread.id}::uuid,'VERIFIED_INBOUND_ACCOUNT')`;
      const input = { workspaceSlug:slug,integrationId,externalConversationId:'new-without-alias',rawNumber:undefined };
      await expect(assertLegacyWhatsAppIngressOwnership(tx,input)).rejects.toThrow('LEGACY_ROUTE_NOT_OWNED');
      await expect(assertLegacyWhatsAppIngressOwnership(tx,{ ...input,integrationId:'never-migrated-integration' })).resolves.toBeUndefined();
      const [other] = await tx`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
        VALUES(${contact.id}::uuid,'botpress',${integrationId},'whatsapp',${randomUUID()},jsonb_build_object('bot_phone_number_id','7893')) RETURNING id`;
      await tx`INSERT INTO channel_account_thread_bindings(workspace_id,contact_id,provider,integration_id,channel,bot_phone_number_id,canonical_thread_id,reason)
        VALUES(${workspaceId}::uuid,${contact.id}::uuid,'botpress',${integrationId},'whatsapp','7893',${other.id}::uuid,'VERIFIED_INBOUND_ACCOUNT')`;
      await expect(assertLegacyWhatsAppIngressOwnership(tx,input)).rejects.toThrow('LEGACY_ACCOUNT_AMBIGUOUS');

      // Roll back fixture identity and thread state while leaving the outer test scope intact.
      throw new Error('rollback-fixture');
    }).catch(error => { if (error.message!=='rollback-fixture') throw error; });
  });
  it('reconciles old statuses after rollback while leaving message work untouched', async () => {
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const routes = new PostgresWhatsAppRouteStore(clients[0]);
    const messageId = `wamid.${randomUUID()}`;
    await capture('5491100001237',new Date(Date.now()-1000).toISOString());
    const jobs = new PostgresWhatsAppInboxJobs(clients[0],scope);
    const pending = (await jobs.claim('before-rollback',120000))!;
    expect(pending.kind).toBe('message');
    await jobs.retry(pending,30000);
    await captureWhatsAppWebhookBatch(slug,account,['delivered','read'].map((status,index) => ({ kind:'status' as const,
      message_id:messageId,status,occurred_at:new Date(Date.now()+index).toISOString(),payload:{ status,recipient_id:'5491100001237' } })),clients[0]);
    await routes.changeOwner(scope,1,'botpress');
    for (let i=0;i<2;i++) {
      const status = await jobs.claim('reconcile',120000);
      expect(status?.kind).toBe('status'); await jobs.finish(status!);
    }
    expect(await jobs.claim('reconcile',120000)).toBeNull();
    await clients[0].begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      const rows = await tx`SELECT kind FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid
        AND (message_id=${messageId} OR payload #>> '{message,from}'='5491100001237')`;
      expect(rows.every(row => row.kind==='status')).toBe(true); expect(rows).toHaveLength(2);
    });
  });

});
