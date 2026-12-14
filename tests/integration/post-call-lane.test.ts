import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { quietHoursGate, systemJobHandlers, systemJobSettlers } from '@/features/messaging/application/run-whatsapp-system-job';
import '@/features/messaging/application/system-jobs';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import type { SendOutboundMessageInput } from '@/features/messaging/application/send-outbound-message';
import type { WhatsAppSystemJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';
import { sql } from '@/lib/db/orchestrator';

/** Post-call follow-up on the WhatsApp system job lane (STUDYX_LANE_POST_CALL), against a real database. */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const store = new PostgresPostCallFollowupStore(sql);
const composeFollowup = async () => 'Agent A retomó la llamada con la orientación pendiente.';
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function envelope(text: string): InboundEnvelope {
  const identity = randomUUID();
  return {
    schema_version: 1,
    source: 'botpress',
    channel: 'whatsapp',
    integration_id: 'vitest-post-call-followup',
    external_message_id: `message-${identity}`,
    external_conversation_id: `conversation-${identity}`,
    external_user_id: `user-${identity}`,
    phone_e164: `+549${Math.floor(100_000_000 + Math.random() * 899_999_999)}`,
    trace_id: randomUUID(),
    message: {
      type: 'text',
      text,
      occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null,
      audio_reference: null,
      metadata: {},
    },
    sandbox_provider: null,
  } as InboundEnvelope;
}

async function seedMetaFailedCall() {
  const context = await processInboundMessage(envelope('dale, llamame'));
  const [workspace] = await sql<Array<{ id: string; slug: string }>>`
    INSERT INTO workspaces (slug, display_name, environment, status) VALUES (${`post-call-lane-${randomUUID()}`}, 'Post-call lane', 'sandbox', 'active')
    RETURNING id, slug`;
  await sql`INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status) VALUES (${workspace.id}::uuid, ${context.contact.id}::uuid, 'active')`;
  await sql`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
    VALUES (${workspace.id}::uuid, ${context.conversation_id}::uuid, ${context.contact.id}::uuid)`;
  const callId = randomUUID();
  const callContext = { call_id: callId, nombre_lead: '', curso_interes: 'Python', pais: '', email_lead: '', resumen_whatsapp: 'Llamada preautorizada.', prompt_version: 'agent-b-v1' };
  await sql`INSERT INTO call_sessions (id, source_turn_id, contact_id, conversation_id, provider, provider_call_id, request_idempotency_key,
      status, result, analysis_status, consent_source_message_id, workspace_id, context_snapshot, context_hash, prompt_version, requested_at, completed_at, updated_at)
    VALUES (${callId}::uuid, ${context.turn_id}::uuid, ${context.contact.id}::uuid, ${context.conversation_id}::uuid, 'retell', NULL, ${`voice-call:${callId}`},
      'failed', NULL, 'pending', ${context.turn_id}::uuid, ${workspace.id}::uuid, ${sql.json(callContext)}, decode(${hashCallContext(callContext)}, 'hex'), 'agent-b-v1',
      now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes')`;
  const [identity] = await sql<{ phone: string; thread_id: string }[]>`SELECT c.phone, v.channel_thread_id AS thread_id FROM contacts c
    JOIN conversations v ON v.contact_id = c.id WHERE c.id = ${context.contact.id}::uuid AND v.id = ${context.conversation_id}::uuid`;
  const scope = { workspaceId: workspace.id, wabaId: '811', phoneNumberId: '812' };
  return { callId, contactId: context.contact.id, conversationId: context.conversation_id, workspace, identity, scope };
}
type Fixture = Awaited<ReturnType<typeof seedMetaFailedCall>>;
async function metaRoute(f: Fixture) {
  stubWhatsAppPilotFixture(f.scope, f.identity.phone, ['turn', 'message', 'call', 'followup']);
  for (const [key, value] of Object.entries({ STUDYX_WHATSAPP_DIRECT_ENABLED: 'true', WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic-local-token',
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: f.scope.phoneNumberId, WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0' })) vi.stubEnv(key, value);
  await new PostgresWhatsAppRouteStore(sql).create(f.scope, 'meta');
  await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${f.scope.workspaceId}::uuid,${f.scope.wabaId},${f.scope.phoneNumberId},${f.identity.phone.slice(1)},${f.contactId}::uuid,${f.identity.thread_id}::uuid)`;
  await sql`UPDATE call_sessions SET error_code='SYNTHETIC_CREATE_REJECTED', whatsapp_route=studyx_private.followup_route_snapshot(conversation_id) WHERE id=${f.callId}::uuid`;
  const inboundId = 'wamid.window.' + randomUUID();
  await captureWhatsAppWebhookBatch(f.workspace.slug, { businessAccountId: f.scope.wabaId, phoneNumberId: f.scope.phoneNumberId }, [
    { kind: 'message', message_id: inboundId, status: '', occurred_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      payload: { message: { id: inboundId, from: f.identity.phone.slice(1), type: 'text', text: { body: 'Confirmo la llamada.' } } } }], sql);
  // Window evidence only: Emma already answered it, so the contact has no pending inbound.
  await sql`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) SELECT id,'fixture','completed' FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${inboundId} ON CONFLICT DO NOTHING`;
  await sql`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${f.contactId}::uuid AND state IN ('waiting','claimed')`;
}
function stubGraph(f: Fixture) {
  const sends: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'graph.facebook.com' || !url.pathname.endsWith(`/${f.scope.phoneNumberId}/messages`)) throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
    sends.push(JSON.parse(String(init?.body)).text.body);
    return Response.json({ messages: [{ id: 'wamid.lane.' + randomUUID() }] });
  }));
  return sends;
}
const writerSends: SendOutboundMessageInput[] = [];
const sweep = (f: Fixture) => runPostCallFollowup({ trace_id: randomUUID(), call_id: f.callId, grace_seconds: 0 }, {
  store, composeFollowup,
  sendOutbound: async (input) => { writerSends.push(input); return { outcome: 'sent', channel: 'whatsapp', providerMessageId: 'w', deliveryId: randomUUID(), reason: null }; },
});
const drain = (f: Fixture) => drainWhatsAppInbox({ enabled: true, jobs: new PostgresWhatsAppInboxJobs(sql, f.scope), workerId: 'post-call-lane' });
const jobOf = async (f: Fixture) => (await sql`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE contact_id=${f.contactId}::uuid AND kind='post_call'`)[0];
const ledgerOf = async (f: Fixture) => (await sql`SELECT post_call_followup_queued_at AS queued, post_call_followup_last_error AS error FROM call_sessions WHERE id=${f.callId}::uuid`)[0];
const markers = async (f: Fixture) => Number((await sql`SELECT count(*)::int AS n FROM channel_events WHERE external_event_id=${'system:call_result:' + f.callId}`)[0].n);
const deliveries = async (f: Fixture) => Number((await sql`SELECT count(*)::int AS n FROM outbound_deliveries WHERE idempotency_key=${'post-call:' + f.callId}`)[0].n);

run('post-call follow-up on the system job lane', () => {
  it('with the flag off the writer sends itself and enqueues nothing', async () => {
    const f = await seedMetaFailedCall(); await metaRoute(f); writerSends.length = 0;
    const result = await sweep(f);
    expect(result.sent).toBe(1);
    expect(writerSends).toHaveLength(1);
    expect(await jobOf(f)).toBeUndefined();
  });

  it('with the flag on but no Meta-owned route the writer keeps the old path', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); writerSends.length = 0;
    const result = await sweep(f);
    expect(result.sent).toBe(1);
    expect(writerSends).toHaveLength(1);
    expect(await jobOf(f)).toBeUndefined();
  });

  it('enqueues instead of sending, parks the ledger row, and the drain sends exactly once', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f); writerSends.length = 0;
    const sends = stubGraph(f);
    const result = await sweep(f);
    expect(writerSends).toHaveLength(0);
    expect(result.findings).toEqual([{ call_id: f.callId, action: 'skip', reason: 'QUEUED_ON_LANE' }]);
    const job = await jobOf(f);
    expect(job).toMatchObject({ state: 'pending', idempotency_key: `post-call:${f.callId}`, quiet_policy: 'none' });
    expect(Number(new Date(job.not_after)) - Date.now()).toBeGreaterThan(13 * 3_600_000);
    expect((await ledgerOf(f)).queued).not.toBeNull();
    // The sweep does not claim a parked row again, and re-enqueueing would be idempotent anyway.
    expect((await sweep(f)).examined).toBe(0);
    await drain(f);
    expect(sends).toHaveLength(1);
    expect(await jobOf(f)).toMatchObject({ state: 'completed' });
    expect(await markers(f)).toBe(1);
    expect(await deliveries(f)).toBe(1);
    // Crash-rerun: handler and settler run again after completion; nothing is sent or marked twice.
    const asJob = { systemJobId: job.id, kind: 'post_call', idempotencyKey: job.idempotency_key, payload: job.payload, attempts: 1,
      chatKey: job.chat_key, contactId: f.contactId, scope: f.scope, ledgerId: f.callId } as unknown as WhatsAppSystemJob;
    expect(await systemJobHandlers.post_call!(asJob)).toMatchObject({ outcome: 'sent' });
    const settlement = { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' } as const;
    await systemJobSettlers.post_call!(asJob, settlement);
    await systemJobSettlers.post_call!(asJob, settlement);
    expect(sends).toHaveLength(1);
    expect(await markers(f)).toBe(1);
    expect(await deliveries(f)).toBe(1);
  });

  it('does not send when the contact wrote after the follow-up was composed', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f); writerSends.length = 0;
    const sends = stubGraph(f);
    await sweep(f);
    await sql`UPDATE studyx_private.whatsapp_system_jobs SET composed_after = now() - interval '1 hour' WHERE contact_id=${f.contactId}::uuid AND kind='post_call'`;
    await drain(f);
    expect(sends).toHaveLength(0);
    expect(await jobOf(f)).toMatchObject({ state: 'completed', last_reason_code: 'SYSTEM_JOB_SUPERSEDED' });
    expect(await ledgerOf(f)).toMatchObject({ error: 'SYSTEM_JOB_SUPERSEDED' });
    expect(await markers(f)).toBe(0);
    expect((await sweep(f)).examined).toBe(0);
  });

  it('settles refusals on the ledger: a boundary keeps the row parked, an owner change releases it', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f); writerSends.length = 0;
    await sweep(f);
    const job = await jobOf(f);
    const asJob = { systemJobId: job.id, kind: 'post_call', idempotencyKey: job.idempotency_key, payload: job.payload, attempts: 1 } as unknown as WhatsAppSystemJob;
    await systemJobSettlers.post_call!(asJob, { state: 'dead', reason: 'CONVERSATION_ALREADY_RESUMED', classification: 'failed_final' });
    expect(await ledgerOf(f)).toMatchObject({ error: 'CONVERSATION_ALREADY_RESUMED' });
    expect((await ledgerOf(f)).queued).not.toBeNull();
    await systemJobSettlers.post_call!(asJob, { state: 'dead', reason: 'WHATSAPP_SCHEDULE_OWNER_CHANGED', classification: 'failed_final' });
    expect((await ledgerOf(f)).queued).toBeNull();
    expect(writerSends).toHaveLength(0);
  });

  it('does not enqueue when the guarded claim of the ledger row fails (already queued, quarantined)', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f); writerSends.length = 0;
    const input = { call: { call_id: f.callId, contact_id: f.contactId, conversation_id: f.conversationId, workspace_id: f.scope.workspaceId, channel: 'whatsapp' },
      content: 'hola', authorizedEgress: {}, brief: {}, narrative_schedule: null, narrative_payment: false, trace_id: randomUUID() } as never;
    await sql`UPDATE call_sessions SET pilot_quarantined_at=now() WHERE id=${f.callId}::uuid`;
    expect(await store.enqueueLaneFollowup(input)).toBe('skipped');
    expect(await jobOf(f)).toBeUndefined();
    await sql`UPDATE call_sessions SET pilot_quarantined_at=NULL, post_call_followup_queued_at=now() WHERE id=${f.callId}::uuid`;
    expect(await store.enqueueLaneFollowup(input)).toBe('skipped');
    expect(await jobOf(f)).toBeUndefined();
  });

  it('does not send when consent is revoked while the follow-up is queued, and records it on the ledger', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f);
    const sends = stubGraph(f);
    await sweep(f);
    await sql`SELECT * FROM record_contact_permission_event(${'test:' + randomUUID()}, ${f.contactId}::uuid, 'whatsapp', 'revoked', 'test_setup', null,
      ${sql.json({ reason: 'revoked while queued' })}, now())`;
    await drain(f);
    expect(sends).toHaveLength(0);
    expect(await jobOf(f)).toMatchObject({ state: 'dead' });
    expect(await markers(f)).toBe(0);
  });

  it('settles the queued job terminally when the call is pilot-quarantined while queued', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f);
    const sends = stubGraph(f);
    await sweep(f);
    await sql`UPDATE call_sessions SET pilot_quarantined_at=now(), pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${f.callId}::uuid`;
    expect(await jobOf(f)).toMatchObject({ state: 'dead' });
    await drain(f);
    expect(sends).toHaveLength(0);
  });

  it('the handler refuses to send when the ledger row is no longer queued or quarantined (job still leasable)', async () => {
    vi.stubEnv('STUDYX_LANE_POST_CALL', 'true');
    const f = await seedMetaFailedCall(); await metaRoute(f);
    const sends = stubGraph(f);
    await sweep(f);
    const job = await jobOf(f);
    const asJob = { systemJobId: job.id, kind: 'post_call', idempotencyKey: job.idempotency_key, payload: job.payload, attempts: 1,
      chatKey: job.chat_key, contactId: f.contactId, scope: f.scope, ledgerId: f.callId } as unknown as WhatsAppSystemJob;
    await sql`ALTER TABLE call_sessions DISABLE TRIGGER USER`;
    try {
      await sql`UPDATE call_sessions SET post_call_followup_queued_at=NULL WHERE id=${f.callId}::uuid`;
      expect(await systemJobHandlers.post_call!(asJob)).toMatchObject({ outcome: 'rejected_by_policy', reason: 'FOLLOWUP_LEDGER_NOT_QUEUED' });
      await sql`UPDATE call_sessions SET post_call_followup_queued_at=now(), pilot_quarantined_at=now() WHERE id=${f.callId}::uuid`;
      expect(await systemJobHandlers.post_call!(asJob)).toMatchObject({ outcome: 'rejected_by_policy', reason: 'FOLLOWUP_LEDGER_NOT_QUEUED' });
    } finally { await sql`ALTER TABLE call_sessions ENABLE TRIGGER USER`; }
    expect(sends).toHaveLength(0);
  });

  it('does not apply quiet hours: the customer just spoke to us', () => {
    const night = new Date('2026-12-13T06:00:00Z'); // 03:00 in Buenos Aires
    expect(quietHoursGate({ quietPolicy: 'none', windowExpiresAt: null, notAfter: null }, { phoneE164: '+5491155550000', workspaceTimezone: 'America/Argentina/Buenos_Aires' }, night))
      .toEqual({ action: 'proceed' });
  });
});
