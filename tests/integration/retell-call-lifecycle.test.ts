import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { recoverRetellCalls } from '@/features/calls/adapters/retell-recovery';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { mapRetellLifecycleEvent } from '@/features/calls/adapters/retell-lifecycle';
import { recordCallEvent } from '@/features/calls/application/record-call-event';
import { dispatchCall } from '@/features/calls/application/dispatch-call';
import {
  handleRetellWebhook,
  handleXendraRelayedRetellWebhook,
} from '@/features/calls/application/retell-webhook';
import { hashCallContext } from '@/features/calls/domain/call-context';
import type { CallStatus } from '@/features/calls/domain/call-state';
import { RetellCallCorrelationError } from '@/features/calls/ports/retell-call-correlation-store';
import type { VoiceProvider } from '@/features/calls/ports/voice-provider';
import { openIndependentLocalTestDatabases, openLocalTestDatabase } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => db?.end());

async function fixture(input: {
  ageSeconds?: number;
  provider?: 'retell' | 'telegram_sandbox';
  providerCallId?: string | null;
  status?: CallStatus;
  channel?: 'whatsapp' | 'telegram';
} = {}) {
  const callId = randomUUID();
  const phone = `+999${Math.floor(10_000_000 + Math.random() * 89_999_999).toString().padStart(10, '0')}`;
  const contacts = await db!<Array<{ id: string }>>`
    INSERT INTO contacts (phone, channel_origin) VALUES (${phone}, ${input.channel ?? 'whatsapp'}) RETURNING id
  `;
  const conversations = await db!<Array<{ id: string }>>`
    INSERT INTO conversations (contact_id, channel)
    VALUES (${contacts[0].id}::uuid, ${input.channel ?? 'whatsapp'}) RETURNING id
  `;
  const workspaces = await db!<Array<{ id: string }>>`
    INSERT INTO workspaces (slug, display_name, environment, status)
    VALUES (${`lifecycle-${randomUUID()}`}, 'Lifecycle test', 'sandbox', 'active') RETURNING id
  `;
  await db!`INSERT INTO workspace_contacts (workspace_id, contact_id) VALUES (${workspaces[0].id}::uuid, ${contacts[0].id}::uuid)`;
  await db!`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
             VALUES (${workspaces[0].id}::uuid, ${conversations[0].id}::uuid, ${contacts[0].id}::uuid)`;
  const messages = await db!<Array<{ id: string }>>`
    INSERT INTO messages (conversation_id, contact_id, direction, content)
    VALUES (${conversations[0].id}::uuid, ${contacts[0].id}::uuid, 'inbound', 'Llamame') RETURNING id
  `;
  const context = {
    call_id: callId,
    nombre_lead: '',
    curso_interes: 'Python',
    pais: '',
    email_lead: '',
    resumen_whatsapp: 'Llamada preautorizada.',
    prompt_version: 'agent-b-v1',
  };
  const provider = input.provider ?? 'retell';
  const status = input.status ?? 'dispatch_ambiguous';
  const providerCallId = input.providerCallId ?? null;
  await db!`
    INSERT INTO call_sessions (
      id, source_turn_id, contact_id, conversation_id, workspace_id, provider, provider_call_id,
      request_idempotency_key, status, consent_source_message_id, context_snapshot,
      context_hash, prompt_version, requested_at
    ) VALUES (
      ${callId}::uuid, ${messages[0].id}::uuid, ${contacts[0].id}::uuid,
      ${conversations[0].id}::uuid, ${workspaces[0].id}::uuid, ${provider}, ${providerCallId}, ${`voice-call:${callId}`},
      ${status}, ${messages[0].id}::uuid, ${db!.json(context)},
      decode(${hashCallContext(context)}, 'hex'), 'agent-b-v1', now() - make_interval(secs => ${input.ageSeconds ?? 0})
    )
  `;
  return {
    callId,
    contactId: contacts[0].id,
    conversationId: conversations[0].id,
  };
}

function wrapper(
  event: 'call_started' | 'call_ended' | 'call_analyzed',
  providerCallId: string,
  ids: Awaited<ReturnType<typeof fixture>>,
) {
  return {
    event,
    call: {
      call_id: providerCallId,
      metadata: {
        internal_call_id: ids.callId,
        contact_id: ids.contactId,
        conversation_id: ids.conversationId,
      },
      start_timestamp: 1_788_960_000_000,
      end_timestamp: 1_788_960_060_000,
      disconnection_reason: 'user_hangup',
      transcript: 'must not persist',
      recording_url: 'https://example.invalid/must-not-persist',
      call_analysis: {
        call_summary: 'Terminó sin interés.',
        custom_analysis_data: {
          resultado: 'no_interesado',
          nivel_interes: 'bajo',
          objecion_principal: 'precio',
          link_pago_enviado: false,
          pago_confirmado: false,
          pidio_humano: false,
          pidio_no_contactar: false,
          pregunto_si_es_ia: false,
        },
      },
    },
  };
}

run('Retell call lifecycle persistence', () => {
  it.each([true, false])('exposes the persisted voicemail result in either webhook order, analysis first=%s', async analysisFirst => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'provider_accepted' });
    const calls = new PostgresCallStore(db!);
    const orchestratorSecret = 'fixture-only';
    const projections: Array<{ callStatus: string; analysisReady: boolean }> = [];
    const deliver = async (event: Parameters<typeof wrapper>[0]) => {
      const payload = wrapper(event, providerCallId, ids);
      payload.call.call_analysis.custom_analysis_data.resultado = 'buzon_de_voz';
      const response = await handleXendraRelayedRetellWebhook(new Request('http://localhost/retell/eventos', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-studyx-event': event,
          'x-studyx-orchestrator-secret': orchestratorSecret }, body: JSON.stringify(payload),
      }), { orchestratorSecret, calls, afterPersisted: async ({ callStatus, analysisReady }) => {
        projections.push({ callStatus, analysisReady });
      } });
      expect(response.status).toBe(204);
    };
    await deliver('call_started');
    await deliver(analysisFirst ? 'call_analyzed' : 'call_ended');
    await deliver(analysisFirst ? 'call_ended' : 'call_analyzed');
    expect(projections).toEqual([
      { callStatus: 'in_progress', analysisReady: false },
      { callStatus: analysisFirst ? 'in_progress' : 'completed', analysisReady: analysisFirst },
      { callStatus: 'completed', analysisReady: true },
    ]);
  });

  it('persists a relayed no-answer event with partial metadata by provider call id', async () => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'provider_accepted' });
    const payload = wrapper('call_ended', providerCallId, ids);
    payload.call.metadata = {
      internal_call_id: ids.callId,
      contact_id: randomUUID(),
      lead_id: ids.contactId,
      conversation_id: ids.conversationId,
    } as typeof payload.call.metadata;
    payload.call.disconnection_reason = 'user_declined';
    const orchestratorSecret = 'xendra-lifecycle-integration-secret';

    const response = await handleXendraRelayedRetellWebhook(
      new Request('http://localhost/retell/eventos', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-studyx-event': 'call_ended',
          'x-studyx-orchestrator-secret': orchestratorSecret,
        },
        body: JSON.stringify(payload),
      }),
      { orchestratorSecret, calls: new PostgresCallStore(db!) },
    );

    expect(response.status).toBe(204);
    await expect(db!<Array<{ status: string }>>`
      SELECT status
      FROM call_sessions WHERE id = ${ids.callId}::uuid
    `).resolves.toEqual([{ status: 'no_answer' }]);
    await expect(db!<Array<{ normalized: string; provider_raw: string }>>`
      SELECT
        payload->>'disconnection_reason' AS normalized,
        payload->>'provider_disconnection_reason' AS provider_raw
      FROM call_events
      WHERE call_id = ${ids.callId}::uuid AND event_type = 'ended'
    `).resolves.toEqual([{
      normalized: 'no_answer',
      provider_raw: 'user_declined',
    }]);
  });

  it.each([
    ['call_started', 'in_progress'],
    ['call_ended', 'completed'],
  ] as const)('keeps dispatch accepted when %s wins the provider attach race', async (event, expectedStatus) => {
    const ids = await fixture({ status: 'requested' });
    const providerCallId = `retell:${randomUUID()}`;
    const clients = openIndependentLocalTestDatabases(2);
    let releaseProvider!: () => void;
    let signalProviderStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => { signalProviderStarted = resolve; });
    const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const provider: VoiceProvider = {
      placeCall: async () => {
        signalProviderStarted();
        await providerRelease;
        return { providerCallId, acceptedAt: '2026-09-09T15:00:00.000Z' };
      },
      findCallByInternalId: async () => null,
      cancelCall: async () => undefined,
    };

    try {
      const dispatch = dispatchCall(
        { callId: ids.callId, workerId: `race-${event}` },
        { store: new PostgresCallStore(clients[0]), provider },
      );
      await providerStarted;

      const rawBody = JSON.stringify(wrapper(event, providerCallId, ids));
      const apiKey = 'retell-race-test-key';
      const timestamp = 1_788_960_060_000;
      const digest = createHmac('sha256', apiKey)
        .update(rawBody + String(timestamp), 'utf8')
        .digest('hex');
      const response = await handleRetellWebhook(new Request('http://localhost/retell/eventos', {
        method: 'POST',
        headers: { 'x-retell-signature': `v=${timestamp},d=${digest}` },
        body: rawBody,
      }), {
        apiKey,
        calls: new PostgresCallStore(clients[1]),
        now: () => new Date(timestamp),
      });
      expect(response.status).toBe(204);

      const beforeResume = await db!<Array<{
        status: string;
        provider_call_id: string;
        provider_accepted_at: Date;
        started_at: Date | null;
        completed_at: Date | null;
      }>>`
        SELECT status, provider_call_id, provider_accepted_at, started_at, completed_at
        FROM call_sessions WHERE id = ${ids.callId}::uuid
      `;
      releaseProvider();
      await expect(dispatch).resolves.toEqual({
        status: 'provider_accepted',
        providerCallId,
      });
      const afterResume = await db!<typeof beforeResume>`
        SELECT status, provider_call_id, provider_accepted_at, started_at, completed_at
        FROM call_sessions WHERE id = ${ids.callId}::uuid
      `;
      expect(afterResume[0]).toEqual(beforeResume[0]);
      expect(afterResume[0].status).toBe(expectedStatus);
      expect(afterResume[0].provider_call_id).toBe(providerCallId);
    } finally {
      releaseProvider?.();
      await Promise.all(clients.map((client) => client.end()));
    }
  });

  it('heals the create/attach race only with exact Retell tenant correlation', async () => {
    const ids = await fixture({ status: 'dispatch_ambiguous' });
    const providerCallId = `retell:${randomUUID()}`;
    const store = new PostgresCallStore(db!);

    await expect(store.resolveRetellCall({
      providerCallId,
      metadata: {
        internalCallId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
      },
    })).resolves.toEqual({ callId: ids.callId });
    await expect(store.resolveRetellCall({ providerCallId, metadata: null }))
      .resolves.toEqual({ callId: ids.callId });

    const rows = await db!<Array<{ provider_call_id: string; status: string }>>`
      SELECT provider_call_id, status FROM call_sessions WHERE id = ${ids.callId}::uuid
    `;
    expect(rows[0]).toEqual({ provider_call_id: providerCallId, status: 'provider_accepted' });

    await expect(store.resolveRetellCall({
      providerCallId,
      metadata: {
        internalCallId: ids.callId,
        contactId: randomUUID(),
        conversationId: ids.conversationId,
      },
    })).rejects.toEqual(expect.objectContaining<Partial<RetellCallCorrelationError>>({
      code: 'CALL_CORRELATION_MISMATCH',
    }));
    await expect(store.resolveRetellCall({
      providerCallId: `retell:${randomUUID()}`,
      metadata: {
        internalCallId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
      },
    })).rejects.toEqual(expect.objectContaining<Partial<RetellCallCorrelationError>>({
      code: 'CALL_PROVIDER_ID_CONFLICT',
    }));
  });

  it('correlates Xendra metadata by provider call, lead, and conversation without an internal id', async () => {
    const ids = await fixture({ status: 'dispatch_ambiguous' });
    const providerCallId = `retell:${randomUUID()}`;
    const store = new PostgresCallStore(db!);

    await expect(store.resolveRetellCall({
      providerCallId,
      metadata: {
        contactId: ids.contactId,
        conversationId: ids.conversationId,
      },
    })).resolves.toEqual({ callId: ids.callId });

    await expect(db!<Array<{ provider_call_id: string; status: string }>>`
      SELECT provider_call_id, status FROM call_sessions WHERE id = ${ids.callId}::uuid
    `).resolves.toEqual([{ provider_call_id: providerCallId, status: 'provider_accepted' }]);
  });

  it('rejects crossed Xendra identity when the provider call is already bound', async () => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'provider_accepted' });
    const store = new PostgresCallStore(db!);

    await expect(store.resolveRetellCall({
      providerCallId,
      metadata: {
        contactId: randomUUID(),
        conversationId: ids.conversationId,
      },
    })).rejects.toEqual(expect.objectContaining<Partial<RetellCallCorrelationError>>({
      code: 'CALL_CORRELATION_MISMATCH',
    }));
  });

  it('revokes the original Telegram channel when registrar_resultado reports an explicit opt-out', async () => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'in_progress', channel: 'telegram' });
    const store = new PostgresCallStore(db!);
    await store.appendEvent({
      schema_version: 1,
      event_id: `retell:tool:call_analyzed:${providerCallId}`,
      call_id: ids.callId,
      event_type: 'analyzed',
      sequence: 3,
      occurred_at: new Date().toISOString(),
      provider: 'retell',
      payload: {
        event_type: 'analyzed',
        analysis: {
          result: 'no_contactar',
          nivel_interes: null,
          objecion: null,
          notas: 'Pidió no recibir más mensajes.',
          pidio_no_contactar: true,
        },
      },
    });

    await expect(db!<Array<{ channel: string; consent_status: string }>>`
      SELECT channel, consent_status
      FROM contact_channel_permissions
      WHERE contact_id = ${ids.contactId}::uuid
      ORDER BY channel
    `).resolves.toEqual([{ channel: 'telegram', consent_status: 'revoked' }]);
  });

  it('holds an in-call no_contactar label until the final analysis settles the customer request', async () => {
    const consent = (contactId: string) => db!<Array<{ consent_status: string }>>`
      SELECT consent_status FROM contact_channel_permissions WHERE contact_id = ${contactId}::uuid`;
    const session = (callId: string) => db!<Array<{ result: string | null; analysis_status: string }>>`
      SELECT result, analysis_status FROM call_sessions WHERE id = ${callId}::uuid`;
    const claim = (providerCallId: string, callId: string) => ({
      schema_version: 1 as const, event_id: `retell:tool:call_analyzed:${providerCallId}:revision:1`, call_id: callId,
      event_type: 'analyzed' as const, sequence: 3, occurred_at: new Date().toISOString(), provider: 'retell' as const,
      payload: { event_type: 'analyzed' as const, revision: 1, analysis: {
        result: 'no_contactar' as const, nivel_interes: null, objecion: null,
        notas: 'La llamada cayó en un sistema automatizado de mensajes. No hubo contacto con la persona.' } },
    });
    const final = (providerCallId: string, callId: string, analysis: Record<string, unknown>) => ({
      schema_version: 1 as const, event_id: `retell:webhook:call_analyzed:${providerCallId}`, call_id: callId,
      event_type: 'analyzed' as const, sequence: 3, occurred_at: new Date().toISOString(), provider: 'retell' as const,
      payload: { event_type: 'analyzed' as const, analysis: {
        nivel_interes: null, objecion: null, notas: 'Casilla de mensajes, sin contacto con la persona.', ...analysis } },
    }) as Parameters<PostgresCallStore['appendEvent']>[0];
    const store = new PostgresCallStore(db!);

    // Voicemail: the claim neither revokes nor settles the result; the final analysis resolves it.
    const voicemailCall = `retell:${randomUUID()}`;
    const voicemail = await fixture({ providerCallId: voicemailCall, status: 'in_progress', channel: 'telegram' });
    await store.appendEvent(claim(voicemailCall, voicemail.callId));
    await store.appendEvent(claim(voicemailCall, voicemail.callId));
    await expect(consent(voicemail.contactId)).resolves.not.toContainEqual({ consent_status: 'revoked' });
    await expect(session(voicemail.callId)).resolves.toEqual([{ result: null, analysis_status: 'pending' }]);
    await store.appendEvent(final(voicemailCall, voicemail.callId,
      { result: 'buzon_de_voz', resultado: 'buzon_de_voz', pidio_no_contactar: false }));
    await expect(consent(voicemail.contactId)).resolves.not.toContainEqual({ consent_status: 'revoked' });
    await expect(session(voicemail.callId)).resolves.toEqual([{ result: 'buzon_de_voz', analysis_status: 'completed' }]);

    // Real opt-out: the same claim is confirmed by the final analysis and revokes.
    const optOutCall = `retell:${randomUUID()}`;
    const optOut = await fixture({ providerCallId: optOutCall, status: 'in_progress', channel: 'telegram' });
    await store.appendEvent(claim(optOutCall, optOut.callId));
    await store.appendEvent(final(optOutCall, optOut.callId,
      { result: 'no_contactar', resultado: 'no_contactar', pidio_no_contactar: true }));
    await expect(consent(optOut.contactId)).resolves.toEqual([{ consent_status: 'revoked' }]);
    await expect(session(optOut.callId)).resolves.toEqual([{ result: 'no_contactar', analysis_status: 'completed' }]);
  });

  it('attaches a provider call found while reconciling an ambiguous dispatch', async () => {
    const ids = await fixture({ status: 'dispatch_ambiguous' });
    const providerCallId = `retell:${randomUUID()}`;
    const store = new PostgresCallStore(db!);

    await expect(store.attachProviderCall(
      ids.callId,
      providerCallId,
      '2026-09-09T15:00:00.000Z',
    )).resolves.toBeUndefined();
    await expect(db!<Array<{ status: string; provider_call_id: string }>>`
      SELECT status, provider_call_id FROM call_sessions WHERE id = ${ids.callId}::uuid
    `).resolves.toEqual([{ status: 'provider_accepted', provider_call_id: providerCallId }]);
  });

  it('projects grounded Agent B memories onto the original lead without retaining the transcript', async () => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'in_progress' });
    const payload = wrapper('call_analyzed', providerCallId, ids);
    payload.call.transcript = 'Agente: ¿Qué buscás? Cliente: Quiero conseguir trabajo remoto.';
    (payload.call.call_analysis.custom_analysis_data as Record<string, unknown>).memory_candidates_json_v1 = JSON.stringify({
      schema_version: 1,
      candidates: [{
        type: 'study_goal',
        key: 'motivation',
        value: 'conseguir trabajo remoto',
        source_quote: 'Quiero conseguir trabajo remoto',
        confidence: 0.94,
      }],
    });
    const orchestratorSecret = 'xendra-voice-memory-secret';

    const response = await handleXendraRelayedRetellWebhook(
      new Request('http://localhost/retell/eventos', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-studyx-event': 'call_analyzed',
          'x-studyx-orchestrator-secret': orchestratorSecret,
        },
        body: JSON.stringify(payload),
      }),
      { orchestratorSecret, calls: new PostgresCallStore(db!) },
    );

    expect(response.status).toBe(204);
    await expect(db!<Array<{
      memory_type: string;
      memory_key: string;
      value_normalized: string;
      source_call_event_id: string;
    }>>`
      SELECT memory_type, memory_key, value_normalized, source_call_event_id
      FROM selected_memories
      WHERE contact_id = ${ids.contactId}::uuid AND status = 'active'
    `).resolves.toEqual([{
      memory_type: 'study_goal',
      memory_key: 'motivation',
      value_normalized: 'conseguir trabajo remoto',
      source_call_event_id: expect.any(String),
    }]);
    const events = await db!<Array<{ payload: unknown }>>`
      SELECT payload FROM call_events
      WHERE call_id = ${ids.callId}::uuid AND event_type = 'analyzed'
    `;
    expect(JSON.stringify(events)).toContain('voice_memory_candidates');
    expect(JSON.stringify(events)).not.toContain('¿Qué buscás?');
  });

  it('rejects a cross-provider internal ID even when all metadata IDs match', async () => {
    const ids = await fixture({ provider: 'telegram_sandbox', status: 'dispatching' });
    const store = new PostgresCallStore(db!);
    await expect(store.resolveRetellCall({
      providerCallId: `retell:${randomUUID()}`,
      metadata: {
        internalCallId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
      },
    })).rejects.toEqual(expect.objectContaining<Partial<RetellCallCorrelationError>>({
      code: 'CALL_CORRELATION_NOT_FOUND',
    }));
  });

  it('rejects a different provider ID and does not reopen failed or cancelled sessions', async () => {
    const store = new PostgresCallStore(db!);
    const existingProviderId = `retell:${randomUUID()}`;
    const dispatching = await fixture({
      providerCallId: existingProviderId,
      status: 'dispatching',
    });
    await expect(store.attachProviderCall(
      dispatching.callId,
      `retell:${randomUUID()}`,
      '2026-09-09T15:00:00.000Z',
    )).rejects.toThrow('CALL_DISPATCH_FENCE_LOST');
    const unchanged = await db!<Array<{ status: string; provider_call_id: string }>>`
      SELECT status, provider_call_id FROM call_sessions WHERE id = ${dispatching.callId}::uuid
    `;
    expect(unchanged[0]).toEqual({ status: 'dispatching', provider_call_id: existingProviderId });

    for (const status of ['failed', 'cancelled'] as const) {
      const providerCallId = `retell:${randomUUID()}`;
      const ids = await fixture({ providerCallId, status });
      await expect(store.attachProviderCall(
        ids.callId,
        providerCallId,
        '2026-09-09T15:00:00.000Z',
      )).rejects.toThrow('CALL_DISPATCH_FENCE_LOST');
      const rows = await db!<Array<{ status: string; provider_call_id: string }>>`
        SELECT status, provider_call_id FROM call_sessions WHERE id = ${ids.callId}::uuid
      `;
      expect(rows[0]).toEqual({ status, provider_call_id: providerCallId });
    }
  });

  it('deduplicates replay, rejects changed replay, and reaches one final state out of order', async () => {
    const providerCallId = `retell:${randomUUID()}`;
    const ids = await fixture({ providerCallId, status: 'provider_accepted' });
    const store = new PostgresCallStore(db!);
    const analyzed = mapRetellLifecycleEvent(wrapper('call_analyzed', providerCallId, ids), ids.callId);
    const ended = mapRetellLifecycleEvent(wrapper('call_ended', providerCallId, ids), ids.callId);
    const started = mapRetellLifecycleEvent(wrapper('call_started', providerCallId, ids), ids.callId);

    await recordCallEvent(analyzed, { store });
    await recordCallEvent(ended, { store });
    await recordCallEvent(started, { store });
    await expect(recordCallEvent(ended, { store })).resolves.toMatchObject({ persistence: 'duplicate' });
    await expect(store.appendEvent({ ...ended, sequence: 99 })).rejects.toThrow('CALL_EVENT_REPLAY_CONFLICT');

    const sessions = await db!<Array<{ status: string; analysis_status: string; result: string | null }>>`
      SELECT status, analysis_status, result FROM call_sessions WHERE id = ${ids.callId}::uuid
    `;
    expect(sessions[0]).toEqual({
      status: 'completed',
      analysis_status: 'completed',
      result: 'no_interesado',
    });
    const events = await db!<Array<{ event_type: string; payload: Record<string, unknown> }>>`
      SELECT event_type, payload FROM call_events WHERE call_id = ${ids.callId}::uuid ORDER BY sequence
    `;
    expect(events.map((event) => event.event_type)).toEqual(['started', 'ended', 'analyzed']);
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain('transcript');
    expect(JSON.stringify(events)).not.toContain('recording');
  });
});

run('Retell Get Call recovery', () => {
  async function setup(status: CallStatus = 'in_progress') {
    const providerCallId = 'call_' + randomUUID();
    const ids = await fixture({ providerCallId, status, ageSeconds: 1800 });
    const [workspace] = await db!`SELECT w.slug FROM workspaces w JOIN call_sessions cs ON cs.workspace_id=w.id WHERE cs.id=${ids.callId}`;
    const call = { ...wrapper('call_ended', providerCallId, ids).call,
      call_status: 'ended', start_timestamp: Date.now()-200000, end_timestamp: Date.now()-10000 };
    const sweep = (value: unknown) => recoverRetellCalls(db!, workspace.slug, 'test', async () => Response.json(value));
    const again = () => db!`UPDATE call_sessions SET retell_recheck_at=NULL WHERE id=${ids.callId}`;
    const state = async () => (await db!`SELECT status,analysis_status,completed_at FROM call_sessions WHERE id=${ids.callId}`)[0];
    return { ids, call, slug: workspace.slug, sweep, again, state };
  }

  it.each(['webhook', 'recovery'])('keeps analysis but rejects an invented sale via %s', async source => {
    const { ids, call, sweep, state } = await setup();
    Object.assign(call.call_analysis.custom_analysis_data, {
      resultado: 'venta_confirmada', pago_confirmado: true, email_capturado: 'Ya lo compartió por WhatsApp',
    });
    if (source === 'recovery') {
      expect((await sweep(call)).analyzed).toBe(1);
    } else {
      const calls = new PostgresCallStore(db!);
      for (const event of ['call_ended', 'call_analyzed']) {
        const response = await handleXendraRelayedRetellWebhook(new Request('http://localhost/retell/eventos', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-studyx-event': event,
            'x-studyx-orchestrator-secret': 'test' }, body: JSON.stringify({event, call}),
        }), { calls, orchestratorSecret: 'test' });
        expect(response.status).toBe(204);
      }
    }
    expect((await state()).analysis_status).toBe('completed');
    const [row] = await db!`SELECT cs.result, cs.workspace_id, e.payload->'analysis' AS analysis
      FROM call_sessions cs JOIN call_events e ON e.call_id=cs.id
      WHERE cs.id=${ids.callId} AND e.event_type='analyzed'`;
    expect(row.analysis).not.toHaveProperty('email_capturado');
    expect(row.analysis.pago_confirmado).toBe(true);
    expect(row.result).toBeNull();
    const store = new PostgresPostCallFollowupStore(db!);
    expect(await store.hasVerifiedPayment(ids.contactId, row.workspace_id, ids.callId, 'retell')).toBe(false);
  });

  it('claims once, closes at the provider time and later recovers the analysis without a stale message', async () => {
    const { ids, call, slug, sweep, again, state } = await setup();
    const peers = openIndependentLocalTestDatabases(2);
    let reads = 0;
    try {
      await Promise.all(peers.map(peer => recoverRetellCalls(peer, slug, 'test', async (url, init) => {
        expect(String(url)).toBe('https://api.retellai.com/v2/get-call/' + call.call_id);
        expect(init?.method).toBe('GET');
        reads++;
        return Response.json({ ...call, call_analysis: {} });
      })));
    } finally { await Promise.all(peers.map(peer => peer.end())); }
    expect(reads).toBe(1);
    expect(await state()).toMatchObject({status:'completed',analysis_status:'pending',completed_at:new Date(call.end_timestamp)});
    await again();
    expect(await sweep(call)).toMatchObject({analyzed:1});
    expect((await state()).analysis_status).toBe('completed');
    await again();
    expect((await sweep(call)).analyzed).toBe(0);
    const store = new PostgresPostCallFollowupStore(db!);
    expect(await store.listPendingFollowups({call_id:ids.callId,grace_seconds:0,limit:1})).toHaveLength(0);
    expect(await store.revalidateFollowup({call_id:ids.callId,trace_id:randomUUID()})).toMatchObject({conversation_resumed:true});
  });

  it('keeps an ongoing call open and can recover its missing start', async () => {
    const { call, sweep, state } = await setup('provider_accepted');
    expect((await sweep({...call,call_status:'ongoing'})).started).toBe(1);
    expect(await state()).toMatchObject({status:'in_progress',completed_at:null});
  });

  it('keeps an old recovered voicemail out of the follow-up queue', async () => {
    const { call, sweep, ids, state } = await setup();
    expect((await sweep({...call,start_timestamp:Date.now()-1300000,end_timestamp:Date.now()-1200000,
      disconnection_reason:'voicemail_reached',call_analysis:null})).closed).toBe(1);
    expect((await state()).status).toBe('no_answer');
    expect(await new PostgresPostCallFollowupStore(db!).listPendingFollowups({
      call_id:ids.callId,grace_seconds:0,limit:1})).toHaveLength(0);
  });

  it('recovers a fresh missed call and preserves the normal follow-up path', async () => {
    const { call, sweep, ids } = await setup();
    await db!`SELECT pg_sleep(0.01)`;
    expect((await sweep({...call,end_timestamp:Date.now(),disconnection_reason:'dial_no_answer',call_analysis:null})).closed).toBe(1);
    expect(await new PostgresPostCallFollowupStore(db!).listPendingFollowups({
      call_id:ids.callId,grace_seconds:0,limit:1})).toHaveLength(1);
  });

  it('rejects wrong identities, incomplete evidence and backwards time', async () => {
    const { call, sweep, again, state } = await setup();
    for (const patch of [{call_id:'call_other'}, {metadata:{lead_id:randomUUID()}}, {end_timestamp:null},
      {end_timestamp:call.start_timestamp-1}, {disconnection_reason:''}, {call_status:'unknown'}]) {
      expect((await sweep({...call,...patch})).invalid).toBe(1);
      await again();
    }
    expect((await state()).status).toBe('in_progress');
  });

  it('does not close on auth, rate limit, missing call or provider errors', async () => {
    const { slug, again, state } = await setup();
    for (const status of [401,404,429,503]) {
      const result = await recoverRetellCalls(db!,slug,'test',async () => new Response(null,{status}));
      expect(result).toMatchObject({errors:1,providerStatus:status});
      await again();
    }
    expect((await state()).status).toBe('in_progress');
  });

  it('protects accepted calls against the timeout sweep while polling', async () => {
    const { call, ids, slug, state } = await setup('provider_accepted');
    await db!`UPDATE call_sessions SET provider_accepted_at = requested_at WHERE id = ${ids.callId}`;
    const result = await recoverRetellCalls(db!,slug,'test',async () => {
      await new PostgresPostCallFollowupStore(db!).expireStaleAcceptedCalls({timeout_seconds:900});
      expect((await state()).status).toBe('provider_accepted');
      return Response.json(call);
    });
    expect(result).toMatchObject({analyzed:1,errors:0});
    expect((await state()).status).toBe('completed');
  });

  it('converges when the real webhook commits while GET is in flight', async () => {
    const { call, ids, slug, state } = await setup();
    call.start_timestamp = Date.now()-1300000;
    call.end_timestamp = Date.now()-1200000;
    const calls = new PostgresCallStore(db!);
    const result = await recoverRetellCalls(db!,slug,'test',async () => {
      const res = await handleXendraRelayedRetellWebhook(new Request('http://localhost/retell/eventos',{
        method:'POST',headers:{'content-type':'application/json','x-studyx-event':'call_ended',
          'x-studyx-orchestrator-secret':'test'},body:JSON.stringify({event:'call_ended',call}),
      }),{calls,orchestratorSecret:'test'});
      expect(res.status).toBe(204);
      return Response.json(call);
    });
    expect(result).toMatchObject({analyzed:1,errors:0});
    expect((await state()).completed_at).toEqual(new Date(call.end_timestamp));
    const rows = await db!`SELECT event_type FROM call_events WHERE call_id=${ids.callId} ORDER BY sequence`;
    expect(rows.map(r=>r.event_type)).toEqual(['ended','analyzed']);
  });
});
