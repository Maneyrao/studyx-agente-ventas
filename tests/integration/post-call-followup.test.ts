import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { NextRequest } from 'next/server';
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { sendOutboundMessage } from '@/features/messaging/application/send-outbound-message';
import { PostgresChannelIdentityStore } from '@/features/messaging/adapters/postgres-channel-identity-store';
import { AuthorizedEgressContentAuthorizer } from '@/features/messaging/adapters/authorized-egress-content-authorizer';
import type { MessageChannel } from '@/features/messaging/ports/message-channel';
import type { CallStatus } from '@/features/calls/domain/call-state';
import type { CallResult } from '@/lib/contracts/call-event';
import { sql } from '@/lib/db/orchestrator';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { handleRetellWebhook } from '@/features/calls/application/retell-webhook';
import { handleRetellToolRequest } from '@/features/calls/application/retell-tools';
import { dispatchCall } from '@/features/calls/application/dispatch-call';
import type { VoiceProvider } from '@/features/calls/ports/voice-provider';
import { enqueueLeadProjection, leadProjectionKey } from '@/lib/services/projection.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { PostgresRetellContactToolStore } from '@/features/calls/adapters/postgres-retell-tools';
import * as config from '@/lib/config';
import * as dispatchProvider from '@/app/api/agent/calls/[call_id]/dispatch/route-dependencies';
import * as managedOutbound from '@/features/messaging/adapters/managed-outbound';
import * as retellRecovery from '@/features/calls/adapters/retell-recovery';
import { logger } from '@/lib/observability/structured-log';
import * as agentANarrative from '@/features/calls/adapters/agent-a-post-call-narrative';
import type { ComposePostCallFollowupInput } from '@/features/calls/ports/post-call-followup-composer';
import { buildPostCallNarrativeEgress } from '@/features/calls/domain/post-call-narrative-egress';
import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';

/**
 * Spec 007 (B → A) against a real database. Unit tests already cover
 * `decidePostCallFollowup` as a pure function (tests/unit/calls/post-call-followup.test.ts)
 * and pgTAP covers the schema constraints directly. What's missing is the
 * wiring: does the cron, running against real call_sessions/channel_events/
 * contacts rows, actually produce (or withhold) exactly the effect the spec
 * requires? Each test here asserts a row count, not just "no error was thrown".
 */

const scheduledFollowups = vi.hoisted(() => [] as Array<() => Promise<void>>);
vi.mock('next/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('next/server')>();
  return { ...original, after: (work: () => Promise<void>) => { scheduledFollowups.push(work); } };
});
async function flushScheduledFollowups() { while (scheduledFollowups.length) await scheduledFollowups.shift()!(); }

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const store = new PostgresPostCallFollowupStore(sql);
const composeFollowup = async (input: ComposePostCallFollowupInput) => {
  expect(input.brief.schema_version).toBe(1);
  expect(input.call.call_id).toBeTruthy();
  expect(input.context.customer.contact_intake).toBeDefined();
  return `Agent A retomó ${input.brief.scenario} con ${input.context.selected_course?.name ?? input.context.call_context.course_interest ?? 'la orientación pendiente'}.`;
};
const postCallChannel: MessageChannel = {
  channel: 'whatsapp',
  provider: 'whatsapp_cloud',
  integrationId: 'post-call-test',
  maxTextLength: 4096,
  async sendText(input) {
    return { providerMessageId: `wamid.${input.correlationId}`, acceptedAt: new Date().toISOString() };
  },
};
const boundaryApiKey = 'post-call-retell-api-key';
const boundaryToolsSecret = 'post-call-retell-tools-secret';

function signedBoundaryRequest(body: unknown, path: string) {
  const raw = JSON.stringify(body);
  const timestamp = 1_788_966_000_000;
  const digest = createHmac('sha256', boundaryApiKey)
    .update(raw + String(timestamp), 'utf8')
    .digest('hex');
  return new Request(`http://localhost/${path}`, {
    method: 'POST',
    headers: {
      'x-retell-signature': `v=${timestamp},d=${digest}`,
      ...(path.includes('tools') ? { 'x-studyx-tools-secret': boundaryToolsSecret } : {}),
    },
    body: raw,
  });
}

afterAll(async () => {
  await db?.end();
  await sql.end();
});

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

/**
 * Creates a real WhatsApp contact/conversation (via the same ingestion path
 * production uses, so `conversations.channel_thread_id` is genuinely
 * resolved) and a `call_sessions` row already in a terminal state, aged past
 * the cron's grace window.
 */
async function seedTerminalCall(overrides: {
  status: CallStatus;
  result?: CallResult | null;
  analysis_status?: 'pending' | 'completed' | 'failed';
  ageMinutes?: number;
  provider?: 'telegram_sandbox' | 'retell';
}) {
  const inbound = envelope('dale, llamame');
  const context = await processInboundMessage(inbound);
  const workspaces = await sql<Array<{ id: string }>>`
    INSERT INTO workspaces (slug, display_name, environment, status)
    VALUES (${`post-call-${randomUUID()}`}, 'Post-call test', 'sandbox', 'active')
    RETURNING id
  `;
  await sql`
    INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status)
    VALUES (${workspaces[0].id}::uuid, ${context.contact.id}::uuid, 'active')
  `;
  await sql`
    INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
    VALUES (${workspaces[0].id}::uuid, ${context.conversation_id}::uuid, ${context.contact.id}::uuid)
  `;
  const callId = randomUUID();
  const providerCallId = `retell-${callId}`;
  const callContext = {
    call_id: callId,
    nombre_lead: '',
    curso_interes: 'Python',
    pais: '',
    email_lead: '',
    resumen_whatsapp: 'Llamada preautorizada.',
    prompt_version: 'agent-b-v1',
  };
  const ageMinutes = overrides.ageMinutes ?? 10;

  await sql`
    INSERT INTO call_sessions (
      id, source_turn_id, contact_id, conversation_id, provider, provider_call_id, request_idempotency_key,
      status, result, analysis_status, consent_source_message_id, workspace_id, context_snapshot, context_hash,
      prompt_version, requested_at, completed_at, updated_at
    ) VALUES (
      ${callId}::uuid, ${context.turn_id}::uuid, ${context.contact.id}::uuid, ${context.conversation_id}::uuid,
      ${overrides.provider ?? 'telegram_sandbox'}, ${overrides.provider === 'retell' ? providerCallId : null}, ${`voice-call:${callId}`}, ${overrides.status},
      ${overrides.result ?? null}, ${overrides.analysis_status ?? 'completed'},
      ${context.turn_id}::uuid, ${workspaces[0].id}::uuid, ${sql.json(callContext)}, decode(${hashCallContext(callContext)}, 'hex'),
      'agent-b-v1',
      now() - make_interval(mins => ${ageMinutes}),
      now() - make_interval(mins => ${ageMinutes}),
      now() - make_interval(mins => ${ageMinutes})
    )
  `;

  return {
    callId,
    contactId: context.contact.id,
    conversationId: context.conversation_id,
    providerCallId,
    workspaceId: workspaces[0].id,
    inbound,
  };
}

async function revokeConsent(contactId: string) {
  await sql`
    SELECT * FROM record_contact_permission_event(
      ${'test:' + randomUUID()},
      ${contactId}::uuid,
      'whatsapp',
      'revoked',
      'test_setup',
      null,
      ${sql.json({ reason: 'pre-blocked for FR-5 fixture' })},
      now()
    )
  `;
}

async function sweep(traceId = randomUUID(), graceSeconds = 60) {
  // `listPendingFollowups` orders oldest-first with no per-test scoping, so a
  // generous limit keeps this test's own fixture from being crowded out by
  // whatever else is pending in the shared disposable DB (e.g. FR-4/FR-5's
  // fixtures are deliberately left with no channel_events row forever, since
  // that's the correct "no message" outcome, and accumulate across runs).
  return runPostCallFollowup(
    { trace_id: traceId, grace_seconds: graceSeconds, limit: 500 },
    {
      store,
      composeFollowup,
      sendOutbound: (input) => sendOutboundMessage(input, {
        identities: new PostgresChannelIdentityStore(sql),
        channels: { whatsapp: postCallChannel },
        preferenceOrder: ['whatsapp'],
        contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
        sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) },
        db: sql,
      }),
    },
  );
}

async function systemCallResultEventCount(callId: string) {
  const rows = await sql<Array<{ count: string }>>`
    SELECT count(*)::text AS count FROM channel_events
    WHERE event_kind = 'system_call_result'
      AND external_event_id = ${'system:call_result:' + callId}
  `;
  return Number(rows[0].count);
}

async function syntheticMessageCount(callId: string) {
  const rows = await sql<Array<{ count: string }>>`
    SELECT count(*)::text AS count FROM messages WHERE metadata->>'call_id' = ${callId}
  `;
  return Number(rows[0].count);
}

async function agentDecisionCountForCall(callId: string) {
  const rows = await sql<Array<{ count: string }>>`
    SELECT count(*)::text AS count
    FROM agent_decisions ad
    JOIN messages m ON m.id = ad.turn_id
    WHERE m.metadata->>'call_id' = ${callId}
  `;
  return Number(rows[0].count);
}

async function outboundDeliveryCountForConversation(conversationId: string) {
  const rows = await sql<Array<{ count: string }>>`
    SELECT count(*)::text AS count
    FROM outbound_deliveries od
    JOIN messages m ON m.id = od.message_id
    WHERE m.conversation_id = ${conversationId}::uuid
  `;
  return Number(rows[0].count);
}

async function postCallOutboundDeliveryCount(callId: string) {
  const rows = await sql<Array<{ count: string }>>`
    SELECT count(*)::text AS count
    FROM outbound_deliveries
    WHERE idempotency_key = ${`post-call:${callId}`}
  `;
  return Number(rows[0].count);
}

async function consentStatus(contactId: string) {
  const rows = await sql<Array<{ consent_status: string | null }>>`
    SELECT consent_status FROM contact_channel_permissions
    WHERE contact_id = ${contactId}::uuid AND channel = 'whatsapp'
  `;
  return rows[0]?.consent_status ?? null;
}

run('post-call-followup cron (spec 007, B -> A)', () => {
  it('commits one Agent A narrative and sends it once when two composers race', async () => {
    const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending' });
    const texts: string[] = [];
    const channel: MessageChannel = { ...postCallChannel, async sendText(input) {
      texts.push(input.text);
      return postCallChannel.sendText(input);
    } };
    const send = (input: Parameters<typeof sendOutboundMessage>[0]) => sendOutboundMessage(input, {
      identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: channel }, preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) }, db: sql,
    });
    let drafts = 0;
    let release: () => void = () => {};
    const bothDrafts = new Promise<void>((resolve) => { release = resolve; });
    const compose = async () => {
      const draft = ++drafts;
      if (drafts === 2) release();
      await bothDrafts;
      return `Redacción propia de Agent A número ${draft}.`;
    };
    await Promise.all([1, 2].map(() => runPostCallFollowup({
      trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0,
    }, { store, composeFollowup: compose, sendOutbound: send })));
    expect(drafts).toBe(2);
    expect(texts).toHaveLength(1);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
    const authored = await sql<Array<{ draft: string; outbound: string }>>`
      SELECT source.metadata -> 'post_call_followup_narrative_v1' ->> 'text' AS draft, message.content AS outbound
      FROM call_sessions AS call JOIN messages AS source ON source.id = call.source_turn_id
      JOIN outbound_deliveries AS delivery ON delivery.idempotency_key = 'post-call:' || call.id::text
      JOIN messages AS message ON message.id = delivery.message_id
      WHERE call.id = ${fixture.callId}::uuid
    `;
    expect(authored).toEqual([{ draft: texts[0], outbound: texts[0] }]);
    expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
  });

  it('reuses actual committed outbound after a marker crash without regenerating even if the draft cache differs', async () => {
    const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending' });
    const failingStore = new PostgresPostCallFollowupStore(sql);
    const mark = vi.spyOn(failingStore, 'markFollowupCompleted').mockRejectedValueOnce(new Error('SIMULATED_MARKER_CRASH'));
    const texts: string[] = [];
    const channel: MessageChannel = { ...postCallChannel, async sendText(input) {
      texts.push(input.text);
      return postCallChannel.sendText(input);
    } };
    const send = (input: Parameters<typeof sendOutboundMessage>[0]) => sendOutboundMessage(input, {
      identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: channel }, preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) }, db: sql,
    });
    const authored = 'Lucas, seguimos desde Python por aquí mientras revisamos la llamada.';
    const first = await runPostCallFollowup({ trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 }, {
      store: failingStore, composeFollowup: async () => authored, sendOutbound: send,
    });
    expect(first.failed).toBe(1);
    expect(await systemCallResultEventCount(fixture.callId)).toBe(0);
    await sql`
      UPDATE messages SET metadata = jsonb_set(metadata, '{post_call_followup_narrative_v1,text}',
        to_jsonb('A different uncommitted draft'::text))
      WHERE id = (SELECT source_turn_id FROM call_sessions WHERE id = ${fixture.callId}::uuid)
    `;
    // A resumed commercial reply must not hide recovery of an already sent
    // post-call message or cause it to be generated/sent a second time.
    const resumedText = 'Retomamos por aquí el tema que me comentaste.';
    expect(await send({
      workspaceId: fixture.workspaceId, contactId: fixture.contactId, conversationId: fixture.conversationId,
      text: resumedText, authorizedEgress: buildPostCallNarrativeEgress(resumedText, null),
      idempotencyKey: `agent-a-resumed:${fixture.callId}`, preferredChannel: 'whatsapp', purpose: 'conversational',
    })).toMatchObject({ outcome: 'sent' });
    expect(await failingStore.revalidateFollowup({ call_id: fixture.callId, trace_id: randomUUID() }))
      .toMatchObject({ do_not_contact: false, conversation_resumed: false });
    const second = await runPostCallFollowup({ trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 }, {
      store: failingStore,
      composeFollowup: async () => { throw new Error('MODEL_MUST_NOT_BE_REGENERATED'); },
      sendOutbound: async (input) => { expect(input.text).toBe(authored); return send(input); },
    });
    expect(second.sent).toBe(1);
    expect(texts).toEqual([authored, resumedText]);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
    expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
    mark.mockRestore();
  });

  it.each([
    { failure: 'provider', code: 'XENDRA_CREATE_REJECTED_503', attempts: 1 },
    { failure: 'configuration', code: 'VOICE_PROVIDER_CONFIGURATION_UNAVAILABLE', attempts: 0 },
    { failure: 'constructor', code: 'VOICE_PROVIDER_CONFIGURATION_UNAVAILABLE', attempts: 0 },
  ])('acknowledges the durable $failure failure and delivers one Agent A follow-up in the request background lifetime', async ({ failure, code, attempts }) => {
    const fixture = await seedTerminalCall({ status: 'requested', analysis_status: 'pending', provider: 'retell', ageMinutes: 0 });
    await sql`
      UPDATE call_sessions SET provider_call_id = NULL, completed_at = NULL
      WHERE id = ${fixture.callId}::uuid
    `;
    let dialAttempts = 0;
    const deliveredTexts: string[] = [];
    const channel: MessageChannel = {
      ...postCallChannel,
      async sendText(input) {
        deliveredTexts.push(input.text);
        return postCallChannel.sendText(input);
      },
    };
    const sendOutbound = (input: Parameters<typeof sendOutboundMessage>[0]) => sendOutboundMessage(input, {
      identities: new PostgresChannelIdentityStore(sql),
      channels: { whatsapp: channel }, preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) },
      db: sql,
    });
    const originalBuildProvider = dispatchProvider.buildDispatchVoiceProvider;
    vi.spyOn(config, 'loadVoiceDispatchConfig').mockImplementation(() => {
      if (failure === 'configuration') throw new Error('MISSING_XENDRA_CONFIG:test-private-detail');
      return {
        voiceProvider: 'xendra', callUrl: 'https://xendra.test/api/studyx/llamar',
        orchestratorSecret: 'local-test-secret', advisorName: '', closerNumber: '',
        telegramCanaryContactIds: [], requestTimeoutMs: 100,
      };
    });
    vi.spyOn(dispatchProvider, 'buildDispatchVoiceProvider').mockImplementation((settings, db) => {
      if (failure === 'constructor') throw new Error('PROVIDER_CONSTRUCTION_FAILED:test-private-detail');
      return originalBuildProvider(settings, db, {
        fetch: async () => { dialAttempts += 1; return Response.json({ error: 'temporarily_unavailable' }, { status: 503 }); },
      });
    });
    vi.spyOn(managedOutbound, 'createManagedOutboundSender').mockReturnValue(sendOutbound);
    vi.spyOn(agentANarrative, 'createAgentAPostCallComposer').mockReturnValue(composeFollowup);
    try {
      const { POST } = await import('@/app/api/agent/calls/[call_id]/dispatch/route');
      const dispatch = () => POST(new Request(`http://localhost/api/agent/calls/${fixture.callId}/dispatch`, {
        method: 'POST', headers: { 'x-request-id': randomUUID() },
      }), { params: Promise.resolve({ call_id: fixture.callId }) });
      const first = await dispatch();
      await flushScheduledFollowups();
      expect(first.status).toBe(502);
      await expect(first.json()).resolves.toEqual({ status: 'failed', providerCallId: null });
      await expect(sql<Array<{ status: string; error_code: string }>>`
        SELECT status, error_code FROM call_sessions WHERE id = ${fixture.callId}::uuid
      `).resolves.toEqual([{ status: 'failed', error_code: code }]);
      expect(deliveredTexts).toHaveLength(1);
      expect(deliveredTexts[0]).toBe('Agent A retomó temporarily_unavailable con Python.');
      expect(deliveredTexts[0]).not.toContain('test-private-detail');
      expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
      expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);

      const replay = await dispatch();
      await flushScheduledFollowups();
      expect(replay.status).toBe(502);
      // The webhook route invokes this same call-scoped worker. A replay or
      // webhook arriving after the dispatch notice must observe its marker.
      const webhookFollowup = await runPostCallFollowup({
        trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0,
      }, { store, sendOutbound, composeFollowup });
      expect(webhookFollowup.examined).toBe(0);
      expect(dialAttempts).toBe(attempts);
      expect(deliveredTexts).toHaveLength(1);
      expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
      expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('waits through the analysis grace window and then emits one technical fallback', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: null,
      analysis_status: 'pending',
      provider: 'retell',
      ageMinutes: 10,
    });
    await new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `retell:call_ended:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'ended',
      sequence: 2,
      occurred_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'ended',
        ended_at: new Date(Date.now() - 10 * 60_000).toISOString(),
        duration_seconds: 20,
        disconnection_reason: 'user_hangup',
      },
    });
    await sql`
      UPDATE call_sessions
      SET completed_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes'
      WHERE id = ${fixture.callId}::uuid
    `;

    const first = await sweep(randomUUID(), 120);
    expect(first.findings.find((finding) => finding.call_id === fixture.callId)).toMatchObject({
      action: 'send',
      reason: 'CALL_ENDED_BY_CONTACT_WITHOUT_ANALYSIS',
    });
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);

    const replay = await sweep(randomUUID(), 120);
    expect(replay.findings.find((finding) => finding.call_id === fixture.callId)).toBeUndefined();
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
  });

  it('expires an accepted call with no lifecycle event and follows up exactly once', async () => {
    const fixture = await seedTerminalCall({
      status: 'provider_accepted',
      result: null,
      analysis_status: 'pending',
      provider: 'retell',
      ageMinutes: 20,
    });
    await sql`
      UPDATE call_sessions
      SET provider_accepted_at = now() - interval '20 minutes', completed_at = NULL
      WHERE id = ${fixture.callId}::uuid
    `;

    const first = await sweep(randomUUID(), 0);
    expect(first.findings.find((finding) => finding.call_id === fixture.callId)).toMatchObject({
      action: 'send',
      reason: 'CALL_TIMED_OUT',
    });
    await expect(sql<Array<{ status: string; error_code: string | null }>>`
      SELECT status, error_code FROM call_sessions WHERE id = ${fixture.callId}::uuid
    `).resolves.toEqual([{ status: 'timed_out', error_code: 'CALL_START_TIMEOUT' }]);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);

    const second = await sweep(randomUUID(), 0);
    expect(second.findings.find((finding) => finding.call_id === fixture.callId)).toBeUndefined();
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
  });

  it('FR-1: a second cron run over the same terminal call emits no second message (idempotent on channel_events UNIQUE)', async () => {
    const { callId, conversationId } = await seedTerminalCall({
      status: 'completed',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
    });

    const first = await sweep(randomUUID(), 0);
    // The sweep is a global, unscoped query (`listPendingFollowups` has no
    // per-test filter), so `sent`/`skipped`/`revoked` aggregate over whatever
    // else is pending in the shared disposable DB at the time. The real
    // assertion is what happened to THIS call, plus the row counts below.
    expect(first.findings.find((f) => f.call_id === callId)?.action).toBe('send');
    expect(await systemCallResultEventCount(callId)).toBe(1);
    expect(await syntheticMessageCount(callId)).toBe(1);
    expect(await agentDecisionCountForCall(callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(conversationId)).toBe(1);

    const second = await sweep(randomUUID(), 0);
    // The antijoin in listPendingFollowups no longer selects this call at
    // all once channel_events has its row, so the second run doesn't even
    // examine it -- but the row counts are the real assertion here, not the
    // sweep's own bookkeeping.
    expect(second.findings.find((f) => f.call_id === callId)).toBeUndefined();

    expect(await systemCallResultEventCount(callId)).toBe(1);
    expect(await syntheticMessageCount(callId)).toBe(1);
    expect(await agentDecisionCountForCall(callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(conversationId)).toBe(1);
  });

  it('does not send a stale post-call follow-up after Agent A already resumed the conversation', async () => {
    const fixture = await seedTerminalCall({
      status: 'failed',
      result: null,
      analysis_status: 'pending',
    });
    const resumedText = 'Sigo contigo por aquí. ¿Qué necesitas revisar?';
    const resumed = await sendOutboundMessage({
      workspaceId: fixture.workspaceId,
      contactId: fixture.contactId,
      conversationId: fixture.conversationId,
      text: resumedText,
      authorizedEgress: buildPostCallNarrativeEgress(resumedText, null),
      idempotencyKey: `agent-a-resumed:${fixture.callId}`,
      preferredChannel: 'whatsapp',
      purpose: 'conversational',
    }, {
      identities: new PostgresChannelIdentityStore(sql),
      channels: { whatsapp: postCallChannel },
      preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) },
      db: sql,
    });
    expect(resumed.outcome).toBe('sent');

    const pending = await store.listPendingFollowups({
      call_id: fixture.callId,
      limit: 10,
      grace_seconds: 0,
    });
    expect(pending).toEqual([]);
    const result = await sweep(randomUUID(), 0);
    expect(result.findings.find((finding) => finding.call_id === fixture.callId)).toBeUndefined();
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(fixture.conversationId)).toBe(1);
  });

  it('revalidates a resumed commercial reply committed while the post-call narrative is being composed', async () => {
    const fixture = await seedTerminalCall({ status: 'failed', result: null, analysis_status: 'pending' });
    const send = (input: Parameters<typeof sendOutboundMessage>[0]) => sendOutboundMessage(input, {
      identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: postCallChannel },
      preferenceOrder: ['whatsapp'], contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) }, db: sql,
    });
    let postCallSends = 0;
    const result = await runPostCallFollowup({ trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 }, {
      store,
      composeFollowup: async () => {
        const text = 'Seguimos por aquí con la consulta que me hiciste.';
        expect(await send({
          workspaceId: fixture.workspaceId, contactId: fixture.contactId, conversationId: fixture.conversationId,
          text, authorizedEgress: buildPostCallNarrativeEgress(text, null),
          idempotencyKey: `agent-a-resumed:${fixture.callId}`, preferredChannel: 'whatsapp', purpose: 'conversational',
        })).toMatchObject({ outcome: 'sent' });
        return 'Podemos reintentar la llamada o seguir por aquí.';
      },
      sendOutbound: async input => { postCallSends += 1; return send(input); },
    });
    expect(result).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(result.findings).toContainEqual({ call_id: fixture.callId, action: 'skip', reason: 'CONVERSATION_ALREADY_RESUMED' });
    expect(postCallSends).toBe(0);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(fixture.conversationId)).toBe(1);
    expect(await store.revalidateFollowup({ call_id: fixture.callId, trace_id: randomUUID() }))
      .toMatchObject({ do_not_contact: false, conversation_resumed: true });
  });

  it('cancels a stale post-call send when a commercial reply arrives inside the sender after the application check', async () => {
    const fixture = await seedTerminalCall({ status: 'failed', result: null, analysis_status: 'pending' });
    let providerSends = 0;
    const channel: MessageChannel = { ...postCallChannel, async sendText(value) {
      providerSends += 1;
      return postCallChannel.sendText(value);
    } };
    const result = await runPostCallFollowup({ trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 }, {
      store,
      composeFollowup: async () => 'Podemos reintentar la llamada o seguir por aquí.',
      sendOutbound: input => sendOutboundMessage(input, {
        identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: channel }, preferenceOrder: ['whatsapp'],
        contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
        sideEffectAuthorizer: { authorize: async () => {
          const text = 'Seguimos con tu consulta por aquí.';
          expect(await sendOutboundMessage({
            workspaceId: fixture.workspaceId, contactId: fixture.contactId, conversationId: fixture.conversationId,
            text, authorizedEgress: buildPostCallNarrativeEgress(text, null),
            idempotencyKey: `agent-a-resumed:${fixture.callId}`, preferredChannel: 'whatsapp', purpose: 'conversational',
          }, {
            identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: postCallChannel }, preferenceOrder: ['whatsapp'],
            contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
            sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) }, db: sql,
          })).toMatchObject({ outcome: 'sent' });
          return { allowed: true as const, reason: null };
        } }, db: sql,
      }),
    });
    expect(result).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(result.findings).toContainEqual({ call_id: fixture.callId, action: 'skip', reason: 'CONVERSATION_ALREADY_RESUMED' });
    expect(providerSends).toBe(0);
    const [delivery] = await sql<Array<{ state: string; last_error_code: string }>>`
      SELECT state,last_error_code FROM outbound_deliveries WHERE idempotency_key=${`post-call:${fixture.callId}`}`;
    expect(delivery).toMatchObject({ state: 'cancelled', last_error_code: 'OUTBOUND_SUPERSEDED' });
    expect(await systemCallResultEventCount(fixture.callId)).toBe(0);
  });

  it('FR-3: result = no_contactar emits no message and revokes the contact', async () => {
    const { callId, contactId, conversationId } = await seedTerminalCall({
      status: 'completed',
      result: 'no_contactar',
      analysis_status: 'completed',
    });

    expect(await consentStatus(contactId)).not.toBe('revoked');

    const result = await sweep(randomUUID(), 0);
    expect(result.findings.find((f) => f.call_id === callId)).toMatchObject({
      action: 'revoke_contact',
      reason: 'DO_NOT_CONTACT',
    });

    // The system turn is still synthesized (it anchors the revocation with
    // idempotent evidence) but it must never produce an agent_decision or an
    // outbound WhatsApp message.
    expect(await systemCallResultEventCount(callId)).toBe(1);
    expect(await agentDecisionCountForCall(callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(conversationId)).toBe(0);
    expect(await consentStatus(contactId)).toBe('revoked');
  });

  it('Task 3: pidio_no_contactar revokes before a different analysis result can send follow-up', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
      provider: 'retell',
    });
    await new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `retell:call_analyzed:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'seguimiento_agendado',
          nivel_interes: 'alto',
          objecion: null,
          notas: 'La persona pidió no recibir más contactos.',
          objecion_principal: 'ninguna',
          link_pago_enviado: false,
          pago_confirmado: false,
          pidio_humano: false,
          pidio_no_contactar: true,
          pregunto_si_es_ia: false,
        },
      },
    });

    const result = await sweep();
    expect(result.findings.find((finding) => finding.call_id === fixture.callId)).toMatchObject({
      action: 'revoke_contact',
      reason: 'DO_NOT_CONTACT',
    });
    expect(await consentStatus(fixture.contactId)).toBe('revoked');
    expect(await outboundDeliveryCountForConversation(fixture.conversationId)).toBe(0);
  });

  describe('in-call no_contactar claim on a voicemail (7602 incident, synthetic ids)', () => {
    async function voicemailCall(ageMinutes = 1) {
      const fixture = await seedTerminalCall({ status: 'completed', analysis_status: 'pending', provider: 'retell', ageMinutes });
      const calls = new PostgresCallStore(sql);
      await calls.appendEvent({
        schema_version: 1, event_id: `retell:tool:call_analyzed:${fixture.providerCallId}:revision:1`, call_id: fixture.callId,
        event_type: 'analyzed', sequence: 3, occurred_at: new Date().toISOString(), provider: 'retell',
        payload: { event_type: 'analyzed', revision: 1, analysis: {
          result: 'no_contactar', nivel_interes: null, objecion: '',
          notas: 'La llamada cayó en un sistema automatizado de mensajes. No hubo contacto con la persona.\nPróximo paso: ninguno',
          compromiso_pendiente: 'Llamada cayó en casilla de mensajes.', cursos_promocionales: [], enviar_resumen_whatsapp: false } },
      });
      await calls.appendEvent({
        schema_version: 1, event_id: `retell:ended:${fixture.providerCallId}`, call_id: fixture.callId,
        event_type: 'ended', sequence: 2, occurred_at: new Date().toISOString(), provider: 'retell',
        payload: { event_type: 'ended', ended_at: new Date().toISOString(), duration_seconds: 49,
          disconnection_reason: 'agent_hangup', provider_disconnection_reason: 'agent_hangup' },
      });
      const settledAt = new Date().toISOString();
      const settle = () => calls.appendEvent({
        schema_version: 1, event_id: `retell:webhook:call_analyzed:${fixture.providerCallId}`, call_id: fixture.callId,
        event_type: 'analyzed', sequence: 3, occurred_at: settledAt, provider: 'retell',
        payload: { event_type: 'analyzed', analysis: {
          result: 'buzon_de_voz', resultado: 'buzon_de_voz', nivel_interes: 'nulo', objecion: 'ninguna',
          notas: 'La llamada llegó a una casilla de mensajes y no hubo contacto con la persona.',
          call_summary: 'La llamada llegó a una casilla de mensajes y no hubo contacto con la persona.',
          pidio_humano: false, user_sentiment: 'neutral', pago_confirmado: false, link_pago_enviado: false,
          pregunto_si_es_ia: false, objecion_principal: 'ninguna', pidio_no_contactar: false } },
      });
      return { ...fixture, settle };
    }
    const finding = (result: Awaited<ReturnType<typeof sweep>>, callId: string) =>
      result.findings.find((item) => item.call_id === callId);

    it('holds the follow-up while unresolved, then sends exactly one voicemail recovery', async () => {
      const call = await voicemailCall();
      expect(finding(await sweep(randomUUID(), 0), call.callId)).toMatchObject({ action: 'skip', reason: 'DO_NOT_CONTACT_UNRESOLVED' });
      expect(await consentStatus(call.contactId)).not.toBe('revoked');
      expect(await systemCallResultEventCount(call.callId)).toBe(0);
      expect(await postCallOutboundDeliveryCount(call.callId)).toBe(0);

      await call.settle();
      await call.settle();
      expect(finding(await sweep(randomUUID(), 0), call.callId)).toMatchObject({ action: 'send', reason: 'VOICEMAIL_OUTCOME' });
      expect(finding(await sweep(randomUUID(), 0), call.callId)).toBeUndefined();
      expect(await postCallOutboundDeliveryCount(call.callId)).toBe(1);
      expect(await consentStatus(call.contactId)).not.toBe('revoked');
      const [session] = await sql<Array<{ result: string | null; status: string }>>`
        SELECT result, status FROM call_sessions WHERE id = ${call.callId}::uuid`;
      expect(session).toEqual({ result: 'buzon_de_voz', status: 'completed' });
    });

    it('lets the customer buy after the misclassified voicemail and sends no stale reminder', async () => {
      const call = await voicemailCall();
      await sweep(randomUUID(), 0);
      const purchase = await processInboundMessage({ ...call.inbound, trace_id: randomUUID(),
        external_message_id: `message-${randomUUID()}`,
        message: { ...call.inbound.message, text: 'quiero pagar', occurred_at: new Date().toISOString() } });
      expect(purchase.policy).toMatchObject({ may_respond: true, reason: null });
      await call.settle();
      expect(finding(await sweep(randomUUID(), 0), call.callId)?.action ?? 'skip').toBe('skip');
      expect(await postCallOutboundDeliveryCount(call.callId)).toBe(0);
      expect(await consentStatus(call.contactId)).not.toBe('revoked');
    });

    it('closes a claim the final analysis never settled without sending or revoking', async () => {
      const call = await voicemailCall(30);
      expect(finding(await sweep(randomUUID(), 0), call.callId)).toMatchObject({ action: 'skip', reason: 'DO_NOT_CONTACT_UNRESOLVED' });
      const [session] = await sql<Array<{ post_call_followup_last_error: string | null }>>`
        SELECT post_call_followup_last_error FROM call_sessions WHERE id = ${call.callId}::uuid`;
      expect(session.post_call_followup_last_error).toBe('DO_NOT_CONTACT_UNRESOLVED_EXPIRED');
      expect(await systemCallResultEventCount(call.callId)).toBe(1);
      expect(await postCallOutboundDeliveryCount(call.callId)).toBe(0);
      expect(await consentStatus(call.contactId)).not.toBe('revoked');
    });
  });

  it('Task 3 Fix round 4: late boundary DNC after list revalidation revokes without outbound', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
      provider: 'retell',
    });
    const workspaceRows = await sql<Array<{ slug: string }>>`
      SELECT slug FROM workspaces WHERE id = ${fixture.workspaceId}::uuid
    `;
    const callStore = new PostgresCallStore(sql);
    // Retell sweeps require the authoritative webhook fence before a call is
    // eligible. This baseline webhook says nothing about DNC; the late tool
    // boundary below is the event that must revoke during the paused sweep.
    await callStore.appendEvent({
      schema_version: 1,
      event_id: `retell:webhook:call_analyzed:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'seguimiento_agendado',
          nivel_interes: 'medio',
          objecion: null,
          notas: 'Webhook baseline before the late tool result.',
        },
      },
    });
    const toolDependencies = {
      apiKey: boundaryApiKey,
      toolsSecret: boundaryToolsSecret,
      workspaceSlug: workspaceRows[0].slug,
      calls: callStore,
      business: new PostgresBusinessContextStore(sql),
      contacts: new PostgresRetellContactToolStore(sql),
      sheets: null,
      now: () => new Date(1_788_966_000_000),
    };
    const metadata = {
      internal_call_id: fixture.callId,
      contact_id: fixture.contactId,
      conversation_id: fixture.conversationId,
    };
    const lateDncBody = {
      name: 'registrar_resultado' as const,
      call: { call_id: fixture.providerCallId, metadata },
      args: {
        resultado: 'seguimiento_agendado' as const,
        call_summary: 'La persona pidió no recibir más contactos.',
        user_sentiment: 'neutral' as const,
        curso_ofrecido: 'Python',
        precio_ofrecido: 'USD 360',
        objecion_principal: 'ninguna' as const,
        nivel_interes: 'medio' as const,
        email_capturado: `late-dnc-${fixture.callId}@example.test`,
        link_pago_enviado: false,
        pago_confirmado: false,
        pidio_humano: false,
        pidio_no_contactar: true,
        pregunto_si_es_ia: false,
        compromiso_pendiente: 'Ninguno.',
      },
    };

    let listReturned!: () => void;
    let resumeSweep!: () => void;
    const listed = new Promise<void>((resolve) => { listReturned = resolve; });
    const resumed = new Promise<void>((resolve) => { resumeSweep = resolve; });
    let providerAttempts = 0;
    const pausedStore = {
      listPendingFollowups: async (input: { limit: number; grace_seconds: number }) => {
        const rows = await store.listPendingFollowups(input);
        listReturned();
        await resumed;
        return rows.filter((call) => call.call_id === fixture.callId);
      },
      loadNarrativeContext: store.loadNarrativeContext.bind(store),
      readFollowupNarrative: store.readFollowupNarrative.bind(store),
      commitFollowupNarrative: store.commitFollowupNarrative.bind(store),
      revalidateFollowup: store.revalidateFollowup.bind(store),
      hasVerifiedPayment: store.hasVerifiedPayment.bind(store),
      isContactBlocked: store.isContactBlocked.bind(store),
      revokeContact: store.revokeContact.bind(store),
      markFollowupCompleted: store.markFollowupCompleted.bind(store),
    };
    const sweepPromise = runPostCallFollowup(
      { trace_id: randomUUID(), grace_seconds: 0, limit: 500 },
      {
        store: pausedStore,
        composeFollowup,
        sendOutbound: async () => {
          providerAttempts += 1;
          return { outcome: 'sent' as const, channel: 'whatsapp' as const, providerMessageId: 'unexpected', deliveryId: 'unexpected', reason: null };
        },
      },
    );
    await listed;

    // The real registrar_resultado boundary commits after listPendingFollowups
    // has returned, reproducing the stale-snapshot interleaving exactly.
    await expect(handleRetellToolRequest(
      signedBoundaryRequest(lateDncBody, 'retell/tools/registrar-resultado'),
      'registrar_resultado',
      toolDependencies,
    )).resolves.toMatchObject({ status: 200 });
    await expect(handleRetellToolRequest(
      signedBoundaryRequest(lateDncBody, 'retell/tools/registrar-resultado'),
      'registrar_resultado',
      toolDependencies,
    )).resolves.toMatchObject({ status: 200 });

    resumeSweep();
    const result = await sweepPromise;
    expect(result.findings.find((finding) => finding.call_id === fixture.callId)).toMatchObject({
      action: 'revoke_contact', reason: 'DO_NOT_CONTACT',
    });
    expect(providerAttempts).toBe(0);
    expect(await consentStatus(fixture.contactId)).toBe('revoked');
    expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
    expect(await syntheticMessageCount(fixture.callId)).toBe(1);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(0);
    await expect(sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM consent_events
      WHERE event_key = ${`call:${fixture.callId}:no_contactar`}
    `).resolves.toEqual([{ count: '1' }]);
  });

  it('Task 3: do-not-contact still revokes when the call was cancelled', async () => {
    const fixture = await seedTerminalCall({
      status: 'cancelled',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
      provider: 'retell',
    });
    await new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `retell:webhook:call_analyzed:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'seguimiento_agendado',
          nivel_interes: 'alto',
          objecion: null,
          notas: 'La llamada fue cancelada, pero pidió no contactar.',
          objecion_principal: 'ninguna',
          link_pago_enviado: false,
          pago_confirmado: false,
          pidio_humano: false,
          pidio_no_contactar: true,
          pregunto_si_es_ia: false,
        },
      },
    });

    const result = await sweep();
    expect(result.findings.find((finding) => finding.call_id === fixture.callId)).toMatchObject({
      action: 'revoke_contact',
      reason: 'DO_NOT_CONTACT',
    });
    expect(await consentStatus(fixture.contactId)).toBe('revoked');
    expect(await outboundDeliveryCountForConversation(fixture.conversationId)).toBe(0);
  });

  it('Task 3: pago_confirmado from Retell cannot manufacture a sale without canonical payment proof', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: 'venta_confirmada',
      analysis_status: 'completed',
      provider: 'retell',
    });
    await new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `retell:webhook:call_analyzed:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'venta_confirmada',
          nivel_interes: 'alto',
          objecion: null,
          notas: 'El análisis afirma que pagó.',
          objecion_principal: 'ninguna',
          link_pago_enviado: false,
          pago_confirmado: true,
          pidio_humano: false,
          pidio_no_contactar: false,
          pregunto_si_es_ia: false,
        },
      },
    });

    await sweep(randomUUID(), 0);
    expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
    expect(await syntheticMessageCount(fixture.callId)).toBe(1);
    await expect(sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM payments
      WHERE workspace_id = ${fixture.workspaceId}::uuid
        AND contact_id = ${fixture.contactId}::uuid
        AND status = 'paid'
    `).resolves.toEqual([{ count: '0' }]);
  });

  it('Task 3: Telegram paid payment remains canonical sale evidence without a Retell key', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: 'venta_confirmada',
      analysis_status: 'completed',
      provider: 'telegram_sandbox',
    });
    const offerings = await sql<Array<{ id: string }>>`
      INSERT INTO offerings (
        workspace_id, code, display_name, offering_type, status, description,
        price_type, price_amount, currency
      ) VALUES (
        ${fixture.workspaceId}::uuid, ${`telegram-course-${fixture.callId}`}, 'Telegram Course',
        'course', 'active', 'Telegram payment fixture', 'fixed', 360, 'USD'
      ) RETURNING id
    `;
    await sql`
      INSERT INTO payments (
        workspace_id, contact_id, offering_id, amount, currency, status,
        provider, environment, checkout_mode, idempotency_key, paid_at
      ) VALUES (
        ${fixture.workspaceId}::uuid, ${fixture.contactId}::uuid, ${offerings[0].id}::uuid,
        360, 'USD', 'paid', 'fake', 'test', 'payment', ${`telegram:payment:${fixture.callId}`}, now()
      )
    `;
    await new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `telegram:analyzed:${fixture.callId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'telegram_sandbox',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'venta_confirmada',
          nivel_interes: 'alto',
          objecion: null,
          notas: 'Pago canónico Telegram.',
        },
      },
    });
    await expect(sql<Array<{ result: string | null }>>`
      SELECT result FROM call_sessions WHERE id = ${fixture.callId}::uuid
    `).resolves.toEqual([{ result: 'venta_confirmada' }]);
  });

  it('Task 3: concurrent webhook append and sweep never projects the stale pre-webhook result', async () => {
    const fixture = await seedTerminalCall({
      status: 'completed',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
      provider: 'retell',
    });
    const append = new PostgresCallStore(sql).appendEvent({
      schema_version: 1,
      event_id: `retell:webhook:call_analyzed:${fixture.providerCallId}`,
      call_id: fixture.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'venta_confirmada',
          nivel_interes: 'alto',
          objecion: null,
          notas: 'El pago todavía no está verificado.',
        },
      },
    });
    const [, concurrentSweep] = await Promise.all([append, sweep(randomUUID(), 0)]);
    const finalSweep = await sweep(randomUUID(), 0);
    const finding = concurrentSweep.findings.find((candidate) => candidate.call_id === fixture.callId)
      ?? finalSweep.findings.find((candidate) => candidate.call_id === fixture.callId);
    expect(finding?.action).toBe('send');
    expect(finding?.reason).not.toBe('FOLLOWUP_SCHEDULED');
    await expect(sql<Array<{ result: string | null }>>`
      SELECT result FROM call_sessions WHERE id = ${fixture.callId}::uuid
    `).resolves.toEqual([{ result: null }]);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
  });

  it('Task 3: legacy NULL workspace DNC is revoked without payment lookup or outbound', async () => {
    const inbound = await processInboundMessage(envelope('llamame'));
    const callId = randomUUID();
    const callContext = {
      call_id: callId,
      nombre_lead: '',
      curso_interes: 'Python',
      pais: '',
      email_lead: '',
      resumen_whatsapp: 'Legacy DNC',
      prompt_version: 'agent-b-v1',
    };
    await sql`
      INSERT INTO call_sessions (
        id, source_turn_id, contact_id, conversation_id, provider, provider_call_id,
        request_idempotency_key, status, result, analysis_status, consent_source_message_id,
        context_snapshot, context_hash, prompt_version, requested_at, completed_at, updated_at
      ) VALUES (
        ${callId}::uuid, ${inbound.turn_id}::uuid, ${inbound.contact.id}::uuid,
        ${inbound.conversation_id}::uuid, 'retell', ${`legacy-dnc-${callId}`}, ${`legacy-dnc:${callId}`},
        'completed', 'seguimiento_agendado', 'completed', ${inbound.turn_id}::uuid,
        ${sql.json(callContext)}, decode(${hashCallContext(callContext)}, 'hex'), 'agent-b-v1',
        now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes'
      )
    `;
    await sql`
      INSERT INTO call_events (
        call_id, provider, event_id, event_type, sequence, occurred_at, payload, payload_hash
      ) VALUES (
        ${callId}::uuid, 'retell', ${`retell:webhook:call_analyzed:legacy-dnc-${callId}`}, 'analyzed', 3,
        now(), ${sql.json({ event_type: 'analyzed', analysis: {
          result: 'seguimiento_agendado', pidio_no_contactar: true,
        } })}, decode(repeat('00', 32), 'hex')
      )
    `;
    const result = await sweep(randomUUID(), 0);
    expect(result.findings.find((finding) => finding.call_id === callId)).toMatchObject({
      action: 'revoke_contact', reason: 'DO_NOT_CONTACT',
    });
    expect(await consentStatus(inbound.contact.id)).toBe('revoked');
    expect(await outboundDeliveryCountForConversation(inbound.conversation_id)).toBe(0);
  });

  it('FR-4: status = cancelled emits no message', async () => {
    const { callId, conversationId } = await seedTerminalCall({
      status: 'cancelled',
      result: null,
      analysis_status: 'pending',
    });

    const result = await sweep();
    expect(result.findings.find((f) => f.call_id === callId)).toMatchObject({
      action: 'skip',
      reason: 'CALL_CANCELLED',
    });

    // A cancelled call never even gets a synthesized system turn: skip
    // short-circuits before synthesizeCallResultTurn runs.
    expect(await systemCallResultEventCount(callId)).toBe(0);
    expect(await syntheticMessageCount(callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(conversationId)).toBe(0);
  });

  it('FR-5: a contact already blocked/opt-out at cron time gets no message', async () => {
    const { callId, contactId, conversationId } = await seedTerminalCall({
      status: 'completed',
      result: 'seguimiento_agendado',
      analysis_status: 'completed',
    });

    await revokeConsent(contactId);
    expect(await consentStatus(contactId)).toBe('revoked');

    const result = await sweep();
    expect(result.findings.find((f) => f.call_id === callId)).toMatchObject({
      action: 'skip',
      reason: 'CONTACT_BLOCKED',
    });

    // Blocked-contact check runs before the verdict is even computed, so no
    // system turn, no channel_events row, no message at all.
    expect(await systemCallResultEventCount(callId)).toBe(0);
    expect(await syntheticMessageCount(callId)).toBe(0);
    expect(await outboundDeliveryCountForConversation(conversationId)).toBe(0);
  });

  it('Task 5 E2E: lead projection + Retell lifecycle + physical follow-up replay once', async () => {
    // This fixture intentionally enters through the same Agent A commit path
    // that production uses. It must not manufacture call_sessions directly:
    // reserveCallForDecision binds the canonical workspace and writes the
    // requested ledger event atomically.
    const inboundEnvelope = envelope('dale, llamame');
    if (!inboundEnvelope.phone_e164) throw new Error('fixture phone missing');
    await seedWrittenCallIntakeV1({
      phone: inboundEnvelope.phone_e164,
      nombre: 'Ariana',
      apellido: 'Paz',
      correo: 'ariana.paz@example.test',
    }, db!);
    const inbound = await processInboundMessage(inboundEnvelope);
    // Give the canonical inbound turn an explicit sequence so the Agent B
    // projection is ordered immediately after Agent A's source order below.
    await sql`
      UPDATE messages SET conversation_seq = 1 WHERE id = ${inbound.turn_id}::uuid
    `;
    await sql`
      UPDATE contacts SET name = 'Ariana Paz' WHERE id = ${inbound.contact.id}::uuid
    `;
    const e2eWorkspace = await sql<Array<{ id: string }>>`
      INSERT INTO workspaces (slug, display_name, environment, status)
      VALUES (${`post-call-e2e-${randomUUID()}`}, 'Post-call E2E', 'sandbox', 'active')
      RETURNING id
    `;
    await sql`
      INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status)
      VALUES (${e2eWorkspace[0].id}::uuid, ${inbound.contact.id}::uuid, 'active')
    `;
    await sql`
      INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
      VALUES (${e2eWorkspace[0].id}::uuid, ${inbound.conversation_id}::uuid, ${inbound.contact.id}::uuid)
    `;
    // This E2E asserts a commercial lead projection for the course captured by
    // Retell below. Seed the canonical active offering explicitly: bounded
    // provider text alone must not satisfy the production projection gate.
    await sql`
      INSERT INTO offerings (
        workspace_id, code, display_name, offering_type, status, description,
        price_type, price_amount, currency, billing_interval
      ) VALUES (
        ${e2eWorkspace[0].id}::uuid, 'Python', 'Python', 'course', 'active',
        'Canonical E2E course', 'fixed', 360, 'USD', 'one_time'
      )
    `;
    const workspaceRows = await sql<Array<{ workspace_id: string }>>`
      WITH candidates AS (
        SELECT state.workspace_id
        FROM conversation_sales_context_states_v1 AS state
        JOIN workspaces AS workspace
          ON workspace.id = state.workspace_id AND workspace.status = 'active'
        JOIN workspace_contacts AS membership
          ON membership.workspace_id = state.workspace_id
         AND membership.contact_id = ${inbound.contact.id}::uuid
         AND membership.lifecycle_status = 'active'
        WHERE state.conversation_id = ${inbound.conversation_id}::uuid
          AND state.contact_id = ${inbound.contact.id}::uuid
        UNION
        SELECT state.workspace_id
        FROM sales_context_states AS state
        JOIN workspaces AS workspace
          ON workspace.id = state.workspace_id AND workspace.status = 'active'
        JOIN workspace_contacts AS membership
          ON membership.workspace_id = state.workspace_id
         AND membership.contact_id = ${inbound.contact.id}::uuid
         AND membership.lifecycle_status = 'active'
        WHERE state.conversation_id = ${inbound.conversation_id}::uuid
          AND state.contact_id = ${inbound.contact.id}::uuid
      )
      SELECT workspace_id FROM candidates
    `;
    expect(workspaceRows).toHaveLength(1);
    const previousProvider = process.env.VOICE_PROVIDER;
    process.env.VOICE_PROVIDER = 'retell';
    let committed: Awaited<ReturnType<typeof commitAgentDecision>>;
    try {
      committed = await commitAgentDecision({
        turn_id: inbound.turn_id,
        trace_id: randomUUID(),
        decision: {
          schema_version: 4,
          intent: 'commercial',
          kind: 'reply',
          response: 'Perfecto. Registré la llamada.',
          response_type: 'call_confirmation',
          business_action: { type: 'request_call_now', reason: 'direct_request', course_of_interest: 'Python' },
          memory_candidates: [],
          missing_information: [],
          next_state: 'completed',
          reason_code: 'CALL_CONSENT_ACCEPTED',
          confidence: 1,
          retrieval_used: null,
        },
        model: {
          provider: 'botpress',
          model: 'vitest-agent-a',
          prompt_version: 'studyx-agent-a-sales-bridge-v1',
        },
      });
    } finally {
      if (previousProvider === undefined) delete process.env.VOICE_PROVIDER;
      else process.env.VOICE_PROVIDER = previousProvider;
    }
    expect(committed.status).toBe('committed');
    expect(committed.call_request?.call_id).toBeDefined();
    const callRows = await sql<Array<{ id: string; provider_call_id: string | null }>>`
      SELECT id, provider_call_id FROM call_sessions
      WHERE source_turn_id = ${inbound.turn_id}::uuid
    `;
    expect(callRows).toHaveLength(1);
    const fixture = {
      callId: callRows[0].id,
      contactId: inbound.contact.id,
      conversationId: inbound.conversation_id,
      providerCallId: `retell-e2e-${callRows[0].id}`,
      workspaceId: workspaceRows[0].workspace_id,
    };
    const [contactIdentity] = await sql<Array<{ phone: string }>>`
      SELECT phone FROM contacts WHERE id = ${fixture.contactId}::uuid
    `;

    const dispatch = await dispatchCall(
      { callId: fixture.callId, workerId: `e2e-${fixture.callId}` },
      {
        store: new PostgresCallStore(sql),
        provider: {
          async placeCall() {
            return { providerCallId: fixture.providerCallId, acceptedAt: new Date().toISOString() };
          },
          async findCallByInternalId() { return { providerCallId: fixture.providerCallId }; },
          async cancelCall() {},
        } satisfies VoiceProvider,
      },
    );
    expect(dispatch).toEqual({ status: 'provider_accepted', providerCallId: fixture.providerCallId });

    const [verifiedCourse] = await sql<Array<{ display_name: string }>>`
      SELECT offering.display_name FROM call_sessions session
      JOIN offerings offering ON offering.workspace_id=session.workspace_id
        AND offering.code=session.context_snapshot->>'curso_interes' AND offering.status='active'
      WHERE session.id=${fixture.callId}::uuid`;
    expect(verifiedCourse).toEqual({ display_name: 'Python' });
    await enqueueLeadProjection({
      workspaceId: fixture.workspaceId,
      contactId: fixture.contactId,
      spreadsheetId: `e2e-sheet-${fixture.callId}`,
      tabName: 'Leads',
      sourceOrder: 2,
      sourceKey: `agent-a:${fixture.callId}`,
      nombre: 'Ariana',
      apellido: 'Paz',
      email: 'ariana.paz@example.test',
      telefono: contactIdentity.phone,
      cursoInteres: verifiedCourse.display_name,
      ultimaSenal: 'complete_lead',
      traceId: randomUUID(),
    }, { sql });

    const callStore = new PostgresCallStore(sql);
    const workspaceSlugRows = await sql<Array<{ slug: string }>>`
      SELECT slug FROM workspaces WHERE id = ${fixture.workspaceId}::uuid
    `;
    const toolDependencies = {
      apiKey: boundaryApiKey,
      toolsSecret: boundaryToolsSecret,
      workspaceSlug: workspaceSlugRows[0].slug,
      calls: callStore,
      business: new PostgresBusinessContextStore(sql),
      contacts: new PostgresRetellContactToolStore(sql),
      sheets: { spreadsheetId: `e2e-sheet-${fixture.callId}`, tabName: 'Leads' },
      now: () => new Date(1_788_966_000_000),
    };
    const metadata = {
      internal_call_id: fixture.callId,
      contact_id: fixture.contactId,
      conversation_id: fixture.conversationId,
    };
    const lifecycle = [
      {
        event: 'call_started' as const,
        call: { call_id: fixture.providerCallId, metadata, start_timestamp: Date.now() - 2_000 },
      },
      {
        event: 'call_ended' as const,
        call: {
          call_id: fixture.providerCallId,
          metadata,
          end_timestamp: Date.now() - 1_000,
          disconnection_reason: 'user_hangup',
        },
      },
      {
        event: 'call_analyzed' as const,
        call: {
          call_id: fixture.providerCallId,
          metadata,
          end_timestamp: Date.now(),
          call_analysis: {
            call_summary: 'E2E summary',
            user_sentiment: 'positive' as const,
            custom_analysis_data: {
              resultado: 'seguimiento_agendado' as const,
              nivel_interes: 'medio' as const,
              curso_ofrecido: 'Python',
              precio_ofrecido: 'USD 360',
              objecion_principal: 'ninguna' as const,
              email_capturado: 'e2e@example.test',
              link_pago_enviado: true,
              pago_confirmado: false,
              pidio_humano: false,
              pidio_no_contactar: false,
              pregunto_si_es_ia: true,
              compromiso_pendiente: 'Revisar el enlace.',
            },
          },
        },
      },
    ];
    const eventDrivenFindings: Array<{ call_id: string; action: string }> = [];
    const afterPersisted = async (event: {
      callId: string;
      eventType: 'started' | 'ended' | 'analyzed';
    }) => {
      if (event.eventType === 'started') return;
      const result = await runPostCallFollowup(
        { trace_id: randomUUID(), call_id: event.callId, grace_seconds: 0 },
        {
          store,
          composeFollowup,
          sendOutbound: (input) => sendOutboundMessage(input, {
            identities: new PostgresChannelIdentityStore(sql),
            channels: { whatsapp: postCallChannel },
            preferenceOrder: ['whatsapp'],
            contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
            sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) },
            db: sql,
          }),
        },
      );
      eventDrivenFindings.push(...result.findings);
    };
    for (const raw of lifecycle) {
      if (raw.event === 'call_analyzed') {
        const analysis = raw.call.call_analysis;
        const toolBody = {
          name: 'registrar_resultado',
          call: { call_id: fixture.providerCallId, metadata },
          args: {
            resultado: analysis.custom_analysis_data.resultado,
            call_summary: analysis.call_summary,
            user_sentiment: analysis.user_sentiment,
            curso_ofrecido: analysis.custom_analysis_data.curso_ofrecido,
            precio_ofrecido: analysis.custom_analysis_data.precio_ofrecido,
            objecion_principal: analysis.custom_analysis_data.objecion_principal,
            nivel_interes: analysis.custom_analysis_data.nivel_interes,
            email_capturado: analysis.custom_analysis_data.email_capturado,
            link_pago_enviado: analysis.custom_analysis_data.link_pago_enviado,
            pago_confirmado: analysis.custom_analysis_data.pago_confirmado,
            pidio_humano: analysis.custom_analysis_data.pidio_humano,
            pidio_no_contactar: analysis.custom_analysis_data.pidio_no_contactar,
            pregunto_si_es_ia: analysis.custom_analysis_data.pregunto_si_es_ia,
            compromiso_pendiente: analysis.custom_analysis_data.compromiso_pendiente,
          },
        };
        const invokeRegistrarResultado = () => handleRetellToolRequest(
          signedBoundaryRequest(toolBody, 'retell/tools/registrar-resultado'),
          'registrar_resultado',
          toolDependencies,
        );
        await expect(invokeRegistrarResultado()).resolves.toMatchObject({ status: 200 });
        await expect(invokeRegistrarResultado()).resolves.toMatchObject({ status: 200 });
      }
      const webhookResponse = await handleRetellWebhook(
        signedBoundaryRequest(raw, 'retell/eventos'),
        {
          apiKey: boundaryApiKey,
          calls: callStore,
          now: () => new Date(1_788_966_000_000),
          afterPersisted,
        },
      );
      expect(webhookResponse.status).toBe(204);
      const webhookReplay = await handleRetellWebhook(
        signedBoundaryRequest(raw, 'retell/eventos'),
        {
          apiKey: boundaryApiKey,
          calls: callStore,
          now: () => new Date(1_788_966_000_000),
          afterPersisted,
        },
      );
      expect(webhookReplay.status).toBe(204);
    }

    expect(eventDrivenFindings.find((finding) => finding.call_id === fixture.callId))
      .toMatchObject({ action: 'send' });
    const second = await sweep(randomUUID(), 0);
    expect(second.findings.find((finding) => finding.call_id === fixture.callId)).toBeUndefined();

    await expect(sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM call_events WHERE call_id = ${fixture.callId}::uuid
    `).resolves.toEqual([{ count: '5' }]);
    expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
    expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
    await expect(sql<Array<{ email: string | null }>>`
      SELECT email FROM contacts WHERE id = ${fixture.contactId}::uuid
    `).resolves.toEqual([{ email: 'ariana.paz@example.test' }]);
    // The analysis may record what was dictated, but cannot replace a
    // customer-confirmed written identity without later reconfirmation.
    const [protectedProfile] = await sql<Array<{ contact_profile_v1: { external_receipts_v1: Record<string, { rejections: Array<{ field: string; code: string }> }> } }>>`
      SELECT contact_profile_v1 FROM contacts WHERE id=${fixture.contactId}::uuid`;
    expect(Object.values(protectedProfile.contact_profile_v1.external_receipts_v1).flatMap(receipt => receipt.rejections))
      .toContainEqual({ field: 'correo', code: 'RECONFIRMATION_REQUIRED' });
    await expect(sql<Array<{ payload: Record<string, string> }>>`
      SELECT payload FROM sheet_projection_rows
      WHERE projection_key = ${leadProjectionKey(fixture.workspaceId, fixture.contactId)}
    `).resolves.toEqual([{
      payload: {
        fecha_ingreso: '',
        hora_inicio: '',
        nombre: 'Ariana',
        apellido: 'Paz',
        mail: 'ariana.paz@example.test',
        telefono: contactIdentity.phone,
        campana: '',
        anuncio: '',
        tipo_de_curso: 'Python',
        plan: '',
        monto: '',
        pago: 'No',
        fecha_venta: '',
      },
    }]);
    await expect(sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM sheet_projection_rows
      WHERE projection_key = ${leadProjectionKey(fixture.workspaceId, fixture.contactId)}
    `).resolves.toEqual([{ count: '1' }]);
  });

  it('fails closed when the call has ambiguous workspace membership', async () => {
    const fixture = await seedTerminalCall({ status: 'completed', result: 'venta_confirmada' });
    const newerWorkspace = await sql<Array<{ id: string }>>`
      INSERT INTO workspaces (slug, display_name, environment, status)
      VALUES (${`post-call-newer-${randomUUID()}`}, 'Post-call newer', 'sandbox', 'active')
      RETURNING id
    `;
    const newerWorkspaceId = newerWorkspace[0].id;
    await sql`
      INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status)
      VALUES (${newerWorkspaceId}::uuid, ${fixture.contactId}::uuid, 'active')
    `;
    const offerings = await sql<Array<{ id: string }>>`
      INSERT INTO offerings (
        workspace_id, code, display_name, offering_type, status, description,
        price_type, price_amount, currency
      ) VALUES
        (${fixture.workspaceId}::uuid, ${`old-course-${fixture.callId}`}, 'Old course', 'course', 'active', 'Old', 'fixed', 10, 'USD'),
        (${newerWorkspaceId}::uuid, ${`new-course-${fixture.callId}`}, 'New course', 'course', 'active', 'New', 'fixed', 10, 'USD')
      RETURNING id
    `;
    await sql`
      INSERT INTO conversation_sales_context_states_v1 (
        workspace_id, conversation_id, contact_id, selected_offering_code
      ) VALUES (
        ${newerWorkspaceId}::uuid, ${fixture.conversationId}::uuid, ${fixture.contactId}::uuid,
        ${`new-course-${fixture.callId}`}
      )
    `;
    await sql`
      INSERT INTO payments (
        workspace_id, contact_id, offering_id, amount, currency, status,
        provider, environment, checkout_mode, idempotency_key, paid_at
      ) VALUES (
        ${fixture.workspaceId}::uuid, ${fixture.contactId}::uuid, ${offerings[0].id}::uuid,
        10, 'USD', 'paid', 'fake', 'test', 'payment', ${`paid-${fixture.callId}`}, now()
      )
    `;

    const pending = await store.listPendingFollowups({ limit: 500, grace_seconds: 0 });
    expect(pending.find((call) => call.call_id === fixture.callId)).toMatchObject({
      workspace_id: fixture.workspaceId,
    });
    await expect(store.hasVerifiedPayment(fixture.contactId, newerWorkspaceId, fixture.callId, 'telegram_sandbox')).resolves.toBe(false);
    await expect(store.hasVerifiedPayment(fixture.contactId, fixture.workspaceId, fixture.callId, 'telegram_sandbox')).resolves.toBe(true);
  });
  it('recovers a durable Meta dispatch failure through the real HTTP cron without after and sends once', async () => {
    const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
    const [identity] = await sql<{phone:string;thread_id:string}[]>`SELECT c.phone,v.channel_thread_id AS thread_id FROM contacts c
      JOIN conversations v ON v.contact_id=c.id WHERE c.id=${fixture.contactId}::uuid AND v.id=${fixture.conversationId}::uuid`;
    const scope = { workspaceId:fixture.workspaceId,wabaId:'801',phoneNumberId:'802' };
    stubWhatsAppPilotFixture(scope,identity.phone,['turn','message','call','followup']);
    for (const [key,value] of Object.entries({ STUDYX_WHATSAPP_DIRECT_ENABLED:'true',WHATSAPP_CLOUD_ACCESS_TOKEN:'synthetic-local-token',
      WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId,WHATSAPP_CLOUD_GRAPH_API_VERSION:'v22.0',CRON_SECRET:'synthetic-cron-secret' })) vi.stubEnv(key,value);
    await new PostgresWhatsAppRouteStore(sql).create(scope,'meta');
    await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
      VALUES(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${identity.phone.slice(1)},${fixture.contactId}::uuid,${identity.thread_id}::uuid)`;
    // The synthetic failure originated under this Meta owner; no follow-up request has begun.
    await sql`UPDATE call_sessions SET provider_call_id=NULL,error_code='SYNTHETIC_CREATE_REJECTED',
      whatsapp_route=studyx_private.followup_route_snapshot(conversation_id) WHERE id=${fixture.callId}::uuid`;
    const [workspace]=await sql<{slug:string}[]>`SELECT slug FROM workspaces WHERE id=${fixture.workspaceId}::uuid`;
    const inboundId='wamid.window.'+randomUUID();
    await captureWhatsAppWebhookBatch(workspace.slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'message',message_id:inboundId,status:'',occurred_at:new Date(Date.now()-11*60_000).toISOString(),payload:{message:{id:inboundId,
        from:identity.phone.slice(1),type:'text',text:{body:'Confirmo la llamada.'}}}},
    ],sql);
    // Window evidence only: Emma already answered it, so the contact has no pending inbound.
    await sql`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) SELECT id,'fixture','completed' FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${inboundId} ON CONFLICT DO NOTHING`;
    await sql`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${fixture.contactId}::uuid AND state IN ('waiting','claimed')`;
    const sends: string[]=[];
    vi.stubGlobal('fetch',vi.fn(async (input: RequestInfo|URL,init?:RequestInit) => {
      const url=new URL(input instanceof Request ? input.url : String(input));
      if(url.hostname!=='graph.facebook.com' || !url.pathname.endsWith('/802/messages')) throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
      const body=JSON.parse(String(init?.body));
      expect(body.to).toBe(identity.phone.slice(1));
      sends.push(body.text.body);
      return Response.json({messages:[{id:'wamid.cron.'+randomUUID()}]});
    }));
    const composer=vi.spyOn(agentANarrative,'createAgentAPostCallComposer').mockReturnValue(composeFollowup);
    // This cron fixture tests one durable dispatch, independently of rows retained by other suites.
    // Bounded oldest-first behavior is covered with >limit backlog in post-call-state-races.
    const originalList=PostgresPostCallFollowupStore.prototype.listPendingFollowups;
    const selection=vi.spyOn(PostgresPostCallFollowupStore.prototype,'listPendingFollowups').mockImplementation(function(this:PostgresPostCallFollowupStore,input){
      return originalList.call(this,{...input,call_id:fixture.callId});
    });
    try {
      const {GET}=await import('@/app/api/cron/post-call-followup/route');
      const request=()=>new NextRequest('http://localhost/api/cron/post-call-followup',{headers:{authorization:'Bearer synthetic-cron-secret'}});
      const first=await GET(request());
      expect(first.status).toBe(200);
      const report=await first.json();
      expect(report.findings.find((item:{call_id:string})=>item.call_id===fixture.callId)).toMatchObject({action:'send',reason:'CALL_FAILED'});
      expect(sends).toHaveLength(1);
      expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
      expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
      expect((await GET(request())).status).toBe(200);
      expect(sends).toHaveLength(1);
      expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
    } finally { selection.mockRestore();composer.mockRestore();vi.unstubAllGlobals();vi.unstubAllEnvs(); }
  });

  describe('short-interval retry via the retell-recovery cron (#8)', () => {
    const attemptsOf = async (callId: string) => (await sql<Array<{ attempts: number; error: string | null; due: boolean | null }>>`
      SELECT post_call_followup_attempts AS attempts, post_call_followup_last_error AS error,
             post_call_followup_next_at > now() AS due
      FROM call_sessions WHERE id = ${callId}::uuid
    `)[0];
    const makeSender = () => (input: Parameters<typeof sendOutboundMessage>[0]) => sendOutboundMessage(input, {
      identities: new PostgresChannelIdentityStore(sql), channels: { whatsapp: postCallChannel }, preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async () => ({ allowed: true as const, reason: null }) }, db: sql,
    });
    async function setup(fixture: { workspaceId: string }, compose: () => Promise<string>) {
      const [workspace] = await sql<Array<{ slug: string }>>`SELECT slug FROM workspaces WHERE id = ${fixture.workspaceId}::uuid`;
      vi.stubEnv('CRON_SECRET', 'retry-cron-secret');
      vi.stubEnv('RETELL_API_KEY', 'retry-retell-key');
      const spies = [
        vi.spyOn(config, 'loadBusinessWorkspaceConfig').mockReturnValue({ workspaceSlug: workspace.slug } as never),
        vi.spyOn(retellRecovery, 'recoverRetellCalls').mockResolvedValue({} as never),
        vi.spyOn(agentANarrative, 'createAgentAPostCallComposer').mockReturnValue(compose as never),
        vi.spyOn(managedOutbound, 'createManagedOutboundSender').mockReturnValue(makeSender() as never),
      ];
      const { GET } = await import('@/app/api/cron/retell-recovery/route');
      return {
        cron: () => GET(new Request('http://localhost/api/cron/retell-recovery', { headers: { authorization: 'Bearer retry-cron-secret' } })),
        restore: () => { spies.forEach((spy) => spy.mockRestore()); vi.unstubAllEnvs(); },
      };
    }
    const firstAttempt = (callId: string, compose: () => Promise<string>) => runPostCallFollowup(
      { trace_id: randomUUID(), call_id: callId, grace_seconds: 0 },
      { store, composeFollowup: compose, sendOutbound: makeSender() },
    );

    it('retries a failed follow-up after next_at and sends it once', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      let calls = 0;
      const compose = async () => {
        calls += 1;
        if (calls === 1) throw new Error('COMPOSER_UNAVAILABLE');
        return composeFollowup({
          brief: { schema_version: 1, scenario: 'call_failed' } as never,
          call: { call_id: fixture.callId } as never, context: { customer: { contact_intake: {} }, selected_course: null, call_context: { course_interest: 'Python' } } as never,
        });
      };
      const harness = await setup(fixture, compose);
      try {
        expect((await firstAttempt(fixture.callId, compose)).failed).toBe(1);
        expect(await attemptsOf(fixture.callId)).toEqual({ attempts: 1, error: 'COMPOSER_UNAVAILABLE', due: true });
        expect((await harness.cron()).status).toBe(200);
        expect(calls).toBe(1);
        await sql`UPDATE call_sessions SET post_call_followup_next_at = now() - interval '1 second' WHERE id = ${fixture.callId}::uuid`;
        expect((await harness.cron()).status).toBe(200);
        expect(calls).toBe(2);
        expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
        await harness.cron();
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
      } finally { harness.restore(); }
    });

    it('leaves a follow-up parked on the system job lane alone, and a lane failure schedules no sweep retry for it', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      let calls = 0;
      const compose = async () => { calls += 1; throw new Error('COMPOSER_UNAVAILABLE'); };
      const harness = await setup(fixture, compose);
      try {
        expect((await firstAttempt(fixture.callId, compose)).failed).toBe(1);
        expect(calls).toBe(1);
        await sql`UPDATE call_sessions SET post_call_followup_next_at = now() - interval '1 second', post_call_followup_queued_at = now() WHERE id = ${fixture.callId}::uuid`;
        expect((await harness.cron()).status).toBe(200);
        expect(calls).toBe(1);
        await sql`UPDATE call_sessions SET post_call_followup_next_at = NULL WHERE id = ${fixture.callId}::uuid`;
        await store.recordLaneFailure({ call_id: fixture.callId, error_code: 'WHATSAPP_131000' });
        const [row] = await sql`SELECT post_call_followup_next_at AS next_at, post_call_followup_attempts AS attempts FROM call_sessions WHERE id = ${fixture.callId}::uuid`;
        expect(row).toMatchObject({ next_at: null, attempts: 2 });
      } finally { harness.restore(); }
    });

    const holdSender = (reason: string) => async () => ({ outcome: 'retryable' as const, channel: 'whatsapp' as const, providerMessageId: null, deliveryId: null, reason });
    const composeOk = (callId: string) => () => composeFollowup({
      brief: { schema_version: 1, scenario: 'call_failed' } as never,
      call: { call_id: callId } as never, context: { customer: { contact_intake: {} }, selected_course: null, call_context: { course_interest: 'Python' } } as never,
    });

    it('defers a webhook-path follow-up held operationally without spending an attempt, and retell-recovery sends it once after next_at', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      const compose = composeOk(fixture.callId);
      const harness = await setup(fixture, compose);
      try {
        const held = await runPostCallFollowup(
          { trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 },
          { store, composeFollowup: compose, sendOutbound: holdSender('WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT') },
        );
        expect(held.sent).toBe(0);
        expect(await attemptsOf(fixture.callId)).toEqual({ attempts: 0, error: 'WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT', due: true });
        await harness.cron();
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(0);
        await sql`UPDATE call_sessions SET post_call_followup_next_at = now() - interval '1 second' WHERE id = ${fixture.callId}::uuid`;
        expect((await harness.cron()).status).toBe(200);
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
        expect(await systemCallResultEventCount(fixture.callId)).toBe(1);
        await harness.cron();
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(1);
      } finally { harness.restore(); }
    });

    it('does not retry a held follow-up whose call ended more than 24 hours ago', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      let calls = 0;
      const compose = async () => { calls += 1; return composeOk(fixture.callId)(); };
      const harness = await setup(fixture, compose);
      try {
        await runPostCallFollowup(
          { trace_id: randomUUID(), call_id: fixture.callId, grace_seconds: 0 },
          { store, composeFollowup: compose, sendOutbound: holdSender('DIRECT_DISABLED') },
        );
        const before = calls;
        await sql`UPDATE call_sessions SET completed_at = now() - interval '25 hours', post_call_followup_next_at = now() - interval '1 second' WHERE id = ${fixture.callId}::uuid`;
        await harness.cron();
        expect(calls).toBe(before);
        expect(await postCallOutboundDeliveryCount(fixture.callId)).toBe(0);
      } finally { harness.restore(); }
    });

    it('does not retry a failed follow-up before next_at even when it is a freshly recovered call', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      let calls = 0;
      const compose = async (): Promise<string> => { calls += 1; throw new Error('COMPOSER_UNAVAILABLE'); };
      const harness = await setup(fixture, compose);
      try {
        await sql`UPDATE call_sessions SET retell_recovered_at = now(), completed_at = now() WHERE id = ${fixture.callId}::uuid`;
        await firstAttempt(fixture.callId, compose);
        expect(calls).toBe(1);
        await harness.cron(); await harness.cron();
        expect(calls).toBe(1);
        await sql`UPDATE call_sessions SET post_call_followup_next_at = now() - interval '1 second' WHERE id = ${fixture.callId}::uuid`;
        await harness.cron();
        expect(calls).toBe(2);
      } finally { harness.restore(); }
    });

    it('excludes an exhausted call from the daily listPendingFollowups sweep', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      const listed = async () => (await store.listPendingFollowups({ limit: 500, grace_seconds: 0, call_id: fixture.callId }))
        .map((call) => call.call_id);
      expect(await listed()).toEqual([fixture.callId]);
      await sql`UPDATE call_sessions SET post_call_followup_attempts = 2 WHERE id = ${fixture.callId}::uuid`;
      expect(await listed()).toEqual([fixture.callId]);
      await sql`UPDATE call_sessions SET post_call_followup_attempts = 3 WHERE id = ${fixture.callId}::uuid`;
      expect(await listed()).toEqual([]);
    });

    it('stops after the third failure and logs exhaustion', async () => {
      const fixture = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
      let calls = 0;
      const compose = async (): Promise<string> => { calls += 1; throw new Error('COMPOSER_UNAVAILABLE'); };
      const harness = await setup(fixture, compose);
      const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const makeDue = () => sql`UPDATE call_sessions SET post_call_followup_next_at = now() - interval '1 second' WHERE id = ${fixture.callId}::uuid`;
      try {
        await firstAttempt(fixture.callId, compose);
        await makeDue(); await harness.cron();
        expect(await attemptsOf(fixture.callId)).toMatchObject({ attempts: 2, due: true });
        expect(errors).not.toHaveBeenCalled();
        await makeDue(); await harness.cron();
        expect(await attemptsOf(fixture.callId)).toEqual({ attempts: 3, error: 'COMPOSER_UNAVAILABLE', due: null });
        expect(errors).toHaveBeenCalledWith(expect.objectContaining({ event: 'calls.post_call_followup.exhausted', call_id: fixture.callId }));
        await harness.cron();
        expect(calls).toBe(3);
        expect(await systemCallResultEventCount(fixture.callId)).toBe(0);
      } finally { errors.mockRestore(); harness.restore(); }
    });
  });

});
