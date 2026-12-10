import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { seedTerminalCall } from '../helpers/post-call-http-seed';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
afterAll(async () => { await sql.end(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
async function prepare() {
  const call = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
  const [identity] = await sql`SELECT c.phone,v.channel_thread_id AS thread_id FROM contacts c
    JOIN conversations v ON v.contact_id=c.id WHERE c.id=${call.contactId}::uuid AND v.id=${call.conversationId}::uuid`;
  const scope = { workspaceId: call.workspaceId, wabaId: '901', phoneNumberId: '902' };
  stubWhatsAppPilotFixture(scope, identity.phone, ['turn', 'message', 'call', 'followup']);
  for (const [key, value] of Object.entries({ STUDYX_WHATSAPP_DIRECT_ENABLED: 'true', WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic-local-token',
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: scope.phoneNumberId, WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0' })) vi.stubEnv(key, value);
  const routes = new PostgresWhatsAppRouteStore(sql);
  await routes.create(scope, 'meta');
  await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${identity.phone.slice(1)},${call.contactId}::uuid,${identity.thread_id}::uuid)`;
  await sql`UPDATE call_sessions SET provider_call_id=NULL,whatsapp_route=studyx_private.followup_route_snapshot(conversation_id) WHERE id=${call.callId}::uuid`;
  const [workspace] = await sql`SELECT slug FROM workspaces WHERE id=${scope.workspaceId}::uuid`;
  const id = 'wamid.window.' + randomUUID();
  await captureWhatsAppWebhookBatch(workspace.slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
    { kind: 'message', message_id: id, status: '', occurred_at: new Date().toISOString(), payload: {
      message: { id, from: identity.phone.slice(1), type: 'text', text: { body: 'Consulta de prueba.' } } } },
  ], sql);
  const store = new PostgresPostCallFollowupStore(sql);
  const run = () => runPostCallFollowup({ call_id: call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
    store, composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.', sendOutbound: createManagedOutboundSender(sql),
  });
  return { call, scope, routes, store, run };
}
async function markers(callId: string) {
  const [row] = await sql`SELECT count(*)::int n FROM channel_events WHERE external_event_id=${'system:call_result:' + callId}`;
  return row.n;
}
function transport(uncertain = false) {
  const request = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'graph.facebook.com' || !url.pathname.endsWith('/902/messages')) throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
    if (uncertain) throw new Error('SIMULATED_NETWORK_RESULT_UNKNOWN');
    return Response.json({ messages: [{ id: 'wamid.fixture.' + randomUUID() }] });
  });
  vi.stubGlobal('fetch', request);
  return request;
}
run('post-call Meta managed recovery with real PostgreSQL and simulated transport', () => {
  it('recovers a crash before reservation through the same durable narrative and identity', async () => {
    const fixture = await prepare();
    const request = transport();
    const first = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.',
      sendOutbound: async () => { throw new Error('SIMULATED_BEFORE_RESERVATION_CRASH'); },
    });
    expect(first.failed).toBe(1);
    expect(request).not.toHaveBeenCalled();
    expect((await fixture.run()).sent).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(1);
  });

  it('recovers accepted Meta delivery without marker and without regenerating or sending again', async () => {
    const fixture = await prepare();
    const request = transport();
    const marker = vi.spyOn(fixture.store, 'markFollowupCompleted').mockRejectedValueOnce(new Error('SIMULATED_MARKER_CRASH'));
    expect((await fixture.run()).failed).toBe(1);
    expect(await markers(fixture.call.callId)).toBe(0);
    marker.mockRestore();
    expect((await fixture.run()).sent).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(1);
  });

  it('holds an uncertain Meta result through backup and replay, retaining its physical fence', async () => {
    const fixture = await prepare();
    const request = transport(true);
    expect((await fixture.run()).sent).toBe(0);
    const replay = await fixture.run();
    expect(replay.findings).toContainEqual(expect.objectContaining({ reason: 'LOGICAL_SEND_UNCERTAIN' }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(0);
    expect(await fixture.routes.changeOwner(fixture.scope, 1, 'botpress')).toBeNull();
  });

  it('rejects an owner change during composition under the original post-call identity', async () => {
    const fixture = await prepare();
    const request = transport();
    const result = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => {
        expect(await fixture.routes.changeOwner(fixture.scope, 1, 'paused')).toMatchObject({ owner: 'paused' });
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: createManagedOutboundSender(sql),
    });
    expect(result.sent).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'WHATSAPP_SCHEDULE_OWNER_CHANGED' }));
    expect(request).not.toHaveBeenCalled();
  });
});
