import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  handleRetellWebhook,
  handleXendraRelayedRetellWebhook,
} from '@/features/calls/application/retell-webhook';
import {
  mapRetellLifecycleEvent,
  verifyRetellSignature,
} from '@/features/calls/adapters/retell-lifecycle';
import { RetellCallCorrelationError } from '@/features/calls/ports/retell-call-correlation-store';
import type { CallStore } from '@/features/calls/ports/call-store';
import type { RetellCallCorrelationStore } from '@/features/calls/ports/retell-call-correlation-store';
import { constantTimeSecretEqual } from '@/lib/security/shared-secret';

/** logger routes warn/error to console.warn/error; collect every level into one call list. */
function captureLogs() {
  const spies = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => undefined));
  return {
    get mock() { return { calls: spies.flatMap(spy => spy.mock.calls) }; },
    mockRestore: () => spies.forEach(spy => spy.mockRestore()),
  };
}


const apiKey = 'retell-webhook-test-key';
const nowMs = 1_788_966_000_000;
const internalCallId = randomUUID();
const contactId = randomUUID();
const conversationId = randomUUID();
const providerCallId = 'call_retell_fixture_1';
const expectedBodyLimit = 4 * 1_024 * 1_024;
const orchestratorSecret = 'xendra-relay-test-secret';

function wrapper(event: 'call_started' | 'call_ended' | 'call_analyzed') {
  const common = {
    call_id: providerCallId,
    metadata: {
      internal_call_id: internalCallId,
      contact_id: contactId,
      conversation_id: conversationId,
    },
    start_timestamp: nowMs - 65_400,
    end_timestamp: nowMs - 1_000,
    disconnection_reason: 'user_hangup',
    transcript: 'sensitive transcript that must never enter the canonical event',
    transcript_object: [{ role: 'agent', content: 'sensitive' }],
    recording_url: 'https://example.invalid/sensitive-recording',
    public_log_url: 'https://example.invalid/sensitive-log',
    call_analysis: {
      call_summary: 'Pidió información y cerró sin comprar.',
      custom_analysis_data: {
        resultado: 'no_interesado',
        nivel_interes: 'bajo',
        objecion_principal: 'precio',
        precio_ofrecido: 'sensitive-commercial-detail',
        link_pago_enviado: false,
        pago_confirmado: false,
        pidio_humano: false,
        pidio_no_contactar: false,
        pregunto_si_es_ia: false,
      },
    },
  };
  return { event, call: common };
}

function signature(rawBody: string, timestamp = nowMs): string {
  const digest = createHmac('sha256', apiKey).update(rawBody + String(timestamp), 'utf8').digest('hex');
  return `v=${timestamp},d=${digest}`;
}

function request(rawBody: string, header = signature(rawBody)): Request {
  return new Request('http://localhost/retell/eventos', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-retell-signature': header },
    body: rawBody,
  });
}

function xendraRequest(
  body: unknown,
  event: string | null,
  secret = orchestratorSecret,
): Request {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-studyx-orchestrator-secret': secret,
  });
  if (event !== null) headers.set('x-studyx-event', event);
  return new Request('http://localhost/retell/eventos', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function streamedRequest(input: {
  chunks: Array<string | Uint8Array>;
  signatureHeader?: string;
  contentLength?: string;
}): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of input.chunks) {
        controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  const headers = new Headers({ 'content-type': 'application/json' });
  if (input.signatureHeader) headers.set('x-retell-signature', input.signatureHeader);
  if (input.contentLength) headers.set('content-length', input.contentLength);
  return new Request('http://localhost/retell/eventos', {
    method: 'POST',
    headers,
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

function dependencies(overrides: Partial<CallStore & RetellCallCorrelationStore> = {}) {
  const calls = {
    claimDispatch: vi.fn(),
    attachProviderCall: vi.fn(),
    markDispatchAmbiguous: vi.fn(),
    markDispatchFailed: vi.fn(),
    appendEvent: vi.fn(async () => 'recorded' as const),
    recomputeProjection: vi.fn(async () => ({
      status: 'completed' as const,
      analysisStatus: 'completed' as const,
      result: 'no_interesado' as const,
    })),
    resolveRetellCall: vi.fn(async () => ({ callId: internalCallId })),
    ...overrides,
  } satisfies CallStore & RetellCallCorrelationStore;
  return { apiKey, calls, now: () => new Date(nowMs) };
}

describe('Retell signature verification', () => {
  it('authenticates the untouched body plus timestamp and rejects a changed byte', () => {
    const rawBody = JSON.stringify(wrapper('call_started'));
    const header = signature(rawBody);
    expect(verifyRetellSignature({ rawBody, signature: header, apiKey, nowMs })).toBe(true);
    expect(verifyRetellSignature({ rawBody: `${rawBody} `, signature: header, apiKey, nowMs })).toBe(false);
  });

  it('fails closed for stale, future, malformed, and uppercase signatures', () => {
    const rawBody = '{}';
    expect(verifyRetellSignature({ rawBody, signature: signature(rawBody, nowMs - 300_001), apiKey, nowMs })).toBe(false);
    expect(verifyRetellSignature({ rawBody, signature: signature(rawBody, nowMs + 300_001), apiKey, nowMs })).toBe(false);
    expect(verifyRetellSignature({ rawBody, signature: `d=${'0'.repeat(64)},v=${nowMs}`, apiKey, nowMs })).toBe(false);
    expect(verifyRetellSignature({ rawBody, signature: `v=${nowMs},d=${'A'.repeat(64)}`, apiKey, nowMs })).toBe(false);
  });
});

describe('shared-secret verification', () => {
  it('accepts exact equality and rejects missing, changed, and different-length values', () => {
    expect(constantTimeSecretEqual('same-secret', 'same-secret')).toBe(true);
    expect(constantTimeSecretEqual(null, 'same-secret')).toBe(false);
    expect(constantTimeSecretEqual('changed-secret', 'same-secret')).toBe(false);
    expect(constantTimeSecretEqual('short', 'same-secret')).toBe(false);
  });
});

describe('Retell lifecycle mapping', () => {
  it('maps started, ended, and analyzed to stable canonical identities and timestamps', () => {
    const started = mapRetellLifecycleEvent(wrapper('call_started'), internalCallId);
    const ended = mapRetellLifecycleEvent(wrapper('call_ended'), internalCallId);
    const analyzed = mapRetellLifecycleEvent(wrapper('call_analyzed'), internalCallId);

    expect(started).toEqual({
      schema_version: 1,
      event_id: `retell:call_started:${providerCallId}`,
      call_id: internalCallId,
      event_type: 'started',
      sequence: 1,
      occurred_at: new Date(nowMs - 65_400).toISOString(),
      provider: 'retell',
      payload: { event_type: 'started', started_at: new Date(nowMs - 65_400).toISOString() },
    });
    expect(ended.payload).toEqual({
      event_type: 'ended',
      ended_at: new Date(nowMs - 1_000).toISOString(),
      duration_seconds: 64,
      disconnection_reason: 'user_hangup',
      provider_disconnection_reason: 'user_hangup',
    });
    expect(analyzed.payload).toEqual({
      event_type: 'analyzed',
      analysis: {
        call_summary: 'Pidió información y cerró sin comprar.',
        result: 'no_interesado',
        resultado: 'no_interesado',
        nivel_interes: 'bajo',
        objecion: 'precio',
        objecion_principal: 'precio',
        precio_ofrecido: 'sensitive-commercial-detail',
        link_pago_enviado: false,
        pago_confirmado: false,
        pidio_humano: false,
        pidio_no_contactar: false,
        pregunto_si_es_ia: false,
        notas: 'Pidió información y cerró sin comprar.',
      },
    });
    expect(JSON.stringify([started, ended, analyzed])).not.toContain('transcript');
    expect(JSON.stringify([started, ended, analyzed])).not.toContain('recording');
    expect([started.sequence, ended.sequence, analyzed.sequence]).toEqual([1, 2, 3]);
  });

  it('keeps only grounded voice memories and never persists the raw transcript or JSON envelope', () => {
    const payload = wrapper('call_analyzed');
    payload.call.transcript = 'Cliente: Prefiero estudiar de noche. También quiero pagar en cuotas.';
    (payload.call.call_analysis.custom_analysis_data as Record<string, unknown>).memory_candidates_json_v1 = JSON.stringify({
      schema_version: 1,
      candidates: [
        {
          type: 'preference', key: 'horario', value: 'estudiar de noche',
          source_quote: 'Prefiero estudiar de noche', confidence: 0.93,
        },
        {
          type: 'preference', key: 'payment_plan', value: 'pagar en cuotas',
          source_quote: 'quiero pagar en cuotas', confidence: 0.99,
        },
      ],
    });

    const event = mapRetellLifecycleEvent(payload, internalCallId, contactId);
    expect(event.payload).toMatchObject({
      event_type: 'analyzed',
      analysis: {
        voice_memory_candidates: [{
          type: 'preference',
          key: 'horario',
          value: 'estudiar de noche',
          source_quote: 'Prefiero estudiar de noche',
          confidence: 0.93,
        }],
      },
    });
    expect(JSON.stringify(event)).not.toContain('memory_candidates_json_v1');
    expect(JSON.stringify(event)).not.toContain('También quiero pagar');
  });

  it('ignores malformed voice-memory JSON without rejecting the call analysis', () => {
    const payload = wrapper('call_analyzed');
    (payload.call.call_analysis.custom_analysis_data as Record<string, unknown>).memory_candidates_json_v1 = '{';
    expect(() => mapRetellLifecycleEvent(payload, internalCallId, contactId)).not.toThrow();
    expect(mapRetellLifecycleEvent(payload, internalCallId, contactId).payload).not.toHaveProperty(
      'analysis.voice_memory_candidates',
    );
  });

  it.each([
    ['agent_hangup', 'agent_hangup'],
    ['manual_stopped', 'agent_hangup'],
    ['dial_busy', 'busy'],
    ['dial_no_answer', 'no_answer'],
    ['user_declined', 'no_answer'],
    ['voicemail_reached', 'voicemail'],
    ['inactivity', 'timed_out'],
    ['max_duration_reached', 'timed_out'],
    ['registered_call_timeout', 'failed_to_connect'],
    ['dial_failed', 'failed_to_connect'],
    ['telephony_provider_unavailable', 'failed_to_connect'],
    ['error_llm_websocket_runtime', 'failed_to_connect'],
    ['error_no_audio_received', 'failed_to_connect'],
    ['error_asr', 'failed_to_connect'],
    ['future_retell_reason', 'other'],
  ] as const)('maps disconnection reason %s to %s', (source, expected) => {
    const payload = wrapper('call_ended');
    payload.call.disconnection_reason = source;
    expect(mapRetellLifecycleEvent(payload, internalCallId).payload).toMatchObject({
      disconnection_reason: expected,
    });
  });

  it.each(['buzon_de_voz', 'corto_la_llamada'] as const)('maps supplied analysis outcome %s without an unsafe cast', (result) => {
    const payload = wrapper('call_analyzed');
    payload.call.call_analysis.custom_analysis_data.resultado = result;
    expect(mapRetellLifecycleEvent(payload, internalCallId).payload).toMatchObject({
      analysis: { result },
    });
  });
});

describe('Retell webhook application boundary', () => {
  it('returns 413 for an oversized signed body before parsing or correlation', async () => {
    const deps = dependencies();
    const rawBody = 'x'.repeat(expectedBodyLimit + 1);
    const response = await handleRetellWebhook(request(rawBody), deps);
    expect(response.status).toBe(413);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it('returns 413 for an oversized unsigned body before authentication or correlation', async () => {
    const deps = dependencies();
    const response = await handleRetellWebhook(streamedRequest({
      chunks: ['x'.repeat(expectedBodyLimit), 'x'],
    }), deps);
    expect(response.status).toBe(413);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it('enforces the streamed byte cap when Content-Length lies about a chunked body', async () => {
    const deps = dependencies();
    const chunks = ['x'.repeat(expectedBodyLimit / 2), 'x'.repeat(expectedBodyLimit / 2), 'x'];
    const rawBody = chunks.join('');
    const response = await handleRetellWebhook(streamedRequest({
      chunks,
      contentLength: '12',
      signatureHeader: signature(rawBody),
    }), deps);
    expect(response.status).toBe(413);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it('preserves exact signed UTF-8 bytes when a multibyte character is split across chunks', async () => {
    const deps = dependencies();
    const payload = wrapper('call_started');
    payload.call.transcript = 'señal';
    const rawBody = JSON.stringify(payload);
    const encoded = new TextEncoder().encode(rawBody);
    const marker = new TextEncoder().encode('ñ');
    const markerIndex = encoded.findIndex((byte, index) => (
      byte === marker[0] && encoded[index + 1] === marker[1]
    ));
    const response = await handleRetellWebhook(streamedRequest({
      chunks: [encoded.slice(0, markerIndex + 1), encoded.slice(markerIndex + 1)],
      signatureHeader: signature(rawBody),
    }), deps);
    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledOnce();
  });

  it('returns 401 before parsing or persistence for a bad signature', async () => {
    const deps = dependencies();
    const response = await handleRetellWebhook(request('{invalid-json', 'v=0,d=bad'), deps);
    expect(response.status).toBe(401);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it('rejects a malformed authenticated wrapper without touching correlation', async () => {
    const deps = dependencies();
    const rawBody = JSON.stringify({ event: 'call_started', call: { call_id: providerCallId } });
    const response = await handleRetellWebhook(request(rawBody), deps);
    expect(response.status).toBe(400);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
  });

  it('rejects unknown correlation before event append', async () => {
    const deps = dependencies({
      resolveRetellCall: vi.fn(async () => {
        throw new RetellCallCorrelationError('CALL_CORRELATION_NOT_FOUND');
      }),
    });
    const rawBody = JSON.stringify(wrapper('call_started'));
    const response = await handleRetellWebhook(request(rawBody), deps);
    expect(response.status).toBe(404);
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it.each(['call_started', 'call_ended', 'call_analyzed'] as const)('correlates and durably records %s before acknowledging', async (event) => {
    const deps = dependencies();
    const rawBody = JSON.stringify(wrapper(event));
    const response = await handleRetellWebhook(request(rawBody), deps);
    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: { internalCallId, contactId, conversationId },
    });
    expect(deps.calls.appendEvent).toHaveBeenCalledWith(expect.objectContaining({
      event_id: event === 'call_analyzed'
        ? `retell:webhook:call_analyzed:${providerCallId}`
        : `retell:${event}:${providerCallId}`,
      call_id: internalCallId,
    }));
    expect(deps.calls.recomputeProjection).toHaveBeenCalledWith(internalCallId);
  });

  it('acknowledges an identical provider replay only after canonical duplicate proof', async () => {
    const deps = dependencies({ appendEvent: vi.fn(async () => 'duplicate' as const) });
    const rawBody = JSON.stringify(wrapper('call_ended'));
    expect((await handleRetellWebhook(request(rawBody), deps)).status).toBe(204);
    expect(deps.calls.recomputeProjection).toHaveBeenCalledTimes(1);
  });

  it('returns non-2xx for a changed replay or persistence failure so Retell can retry', async () => {
    const conflict = dependencies({
      appendEvent: vi.fn(async () => { throw new Error('CALL_EVENT_REPLAY_CONFLICT'); }),
    });
    const failed = dependencies({
      appendEvent: vi.fn(async () => { throw new Error('DATABASE_UNAVAILABLE'); }),
    });
    const rawBody = JSON.stringify(wrapper('call_analyzed'));
    expect((await handleRetellWebhook(request(rawBody), conflict)).status).toBe(409);
    expect((await handleRetellWebhook(request(rawBody), failed)).status).toBe(500);
  });
});

describe('Xendra-relayed Retell webhook boundary', () => {
  function relayed(event: 'call_started' | 'call_ended' | 'call_analyzed') {
    const payload = wrapper(event) as unknown as {
      event: typeof event;
      call: { metadata: Record<string, unknown> };
    };
    payload.call.metadata = { lead_id: contactId, conversation_id: conversationId };
    return payload;
  }

  it('rejects an invalid secret before parsing or persistence', async () => {
    const deps = dependencies();
    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest('{invalid-json', 'call_started', 'wrong-secret'),
      { orchestratorSecret, calls: deps.calls },
    );
    expect(response.status).toBe(401);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'call_started'],
    ['unknown_event', 'call_started'],
    ['call_ended', 'call_started'],
  ])('rejects missing, unknown, or mismatched x-studyx-event %s', async (header, bodyEvent) => {
    const deps = dependencies();
    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(relayed(bodyEvent as 'call_started'), header),
      { orchestratorSecret, calls: deps.calls },
    );
    expect(response.status).toBe(400);
    expect(deps.calls.resolveRetellCall).not.toHaveBeenCalled();
  });

  it.each(['call_started', 'call_ended', 'call_analyzed'] as const)(
    'accepts %s without a Retell API key and verifies provider/contact/conversation identity',
    async (event) => {
      const deps = dependencies();
      const response = await handleXendraRelayedRetellWebhook(
        xendraRequest(relayed(event), event),
        { orchestratorSecret, calls: deps.calls },
      );
      expect(response.status).toBe(204);
      expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
        providerCallId,
        metadata: { contactId, conversationId },
      });
      expect(deps.calls.appendEvent).toHaveBeenCalledOnce();
    },
  );

  it('schedules received analysis even when an unverified commercial result is cleared', async () => {
    const deps = dependencies({ recomputeProjection: vi.fn(async () => ({
      status: 'completed' as const, analysisStatus: 'completed' as const, result: null,
    })) });
    const afterPersisted = vi.fn(async () => {});
    await handleXendraRelayedRetellWebhook(xendraRequest(relayed('call_analyzed'), 'call_analyzed'),
      { orchestratorSecret, calls: deps.calls, afterPersisted });
    expect(afterPersisted).toHaveBeenCalledWith(expect.objectContaining({ analysisReady: true }));
  });

  it('kicks the event-driven post-call processor only after the lifecycle event is durable', async () => {
    const order: string[] = [];
    const deps = dependencies({
      appendEvent: vi.fn(async () => {
        order.push('append');
        return 'recorded' as const;
      }),
      recomputeProjection: vi.fn(async () => {
        order.push('project');
        return {
          status: 'no_answer' as const,
          analysisStatus: 'pending' as const,
          result: null,
        };
      }),
    });
    const afterPersisted = vi.fn(async () => {
      order.push('followup');
    });

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(relayed('call_ended'), 'call_ended'),
      { orchestratorSecret, calls: deps.calls, afterPersisted },
    );

    expect(response.status).toBe(204);
    expect(afterPersisted).toHaveBeenCalledWith({
      callId: internalCallId,
      eventId: `retell:call_ended:${providerCallId}`,
      eventType: 'ended',
      callStatus: 'no_answer',
      analysisReady: false,
    });
    expect(order).toEqual(['append', 'project', 'followup']);
  });

  it('accepts Lucas Xendra lifecycle payloads correlated only by internal_call_id', async () => {
    const deps = dependencies();
    const payload = relayed('call_started');
    payload.call.metadata = {
      internal_call_id: internalCallId,
      agent_id: 'agent_published_fixture',
    };

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_started'),
      { orchestratorSecret, calls: deps.calls },
    );

    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: { internalCallId },
    });
  });

  it('normalizes empty optional analysis fields and ignores provider envelope additions', async () => {
    const deps = dependencies();
    const payload = relayed('call_analyzed') as ReturnType<typeof wrapper> & Record<string, unknown>;
    payload.delivery_attempt = 1;
    const custom = payload.call.call_analysis.custom_analysis_data as Record<string, unknown>;
    custom.precio_ofrecido = '';
    custom.email_capturado = '';
    custom.compromiso_pendiente = '';

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_analyzed'),
      { orchestratorSecret, calls: deps.calls },
    );

    expect(response.status).toBe(204);
    expect(deps.calls.appendEvent).toHaveBeenCalledOnce();
  });

  it('correlates an authenticated lifecycle event by the unique provider call id when Xendra relays partial metadata', async () => {
    const deps = dependencies();
    const payload = relayed('call_ended');
    payload.call.metadata = { conversation_id: conversationId };
    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_ended'),
      { orchestratorSecret, calls: deps.calls },
    );
    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: null,
    });
    expect(deps.calls.appendEvent).toHaveBeenCalledWith(expect.objectContaining({
      event_type: 'ended',
    }));
  });

  it('uses StudyX lead_id when Retell relays its own different contact_id', async () => {
    const deps = dependencies();
    const payload = relayed('call_ended');
    payload.call.metadata = {
      internal_call_id: internalCallId,
      contact_id: randomUUID(),
      lead_id: contactId,
      conversation_id: conversationId,
    };

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_ended'),
      { orchestratorSecret, calls: deps.calls },
    );

    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: { internalCallId, contactId, conversationId },
    });
    expect(deps.calls.appendEvent).toHaveBeenCalledWith(expect.objectContaining({
      event_type: 'ended',
    }));
  });

  it('logs a rejected correlation using only the code and identifier presence', async () => {
    const log = captureLogs();
    const deps = dependencies({
      resolveRetellCall: vi.fn(async () => {
        throw new RetellCallCorrelationError('CALL_CORRELATION_MISMATCH', {
          internalCallIdMatches: true,
          contactIdMatches: false,
          conversationIdMatches: true,
          providerCallIdMatches: true,
        });
      }),
    });
    const payload = relayed('call_ended');
    payload.call.metadata = {
      internal_call_id: internalCallId,
      lead_id: contactId,
      conversation_id: conversationId,
      secret_note: 'SECRET_METADATA_SENTINEL',
    };
    (payload.call as Record<string, unknown>).transcript = 'PII_TRANSCRIPT_SENTINEL';

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_ended'),
      { orchestratorSecret, calls: deps.calls },
    );

    expect(response.status).toBe(409);
    const entries = log.mock.calls.map(([entry]) => String(entry));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('retell.lifecycle.correlation_rejected');
    expect(entries[0]).toContain('CALL_CORRELATION_MISMATCH');
    expect(entries[0]).toContain('"internal_call_id_present":true');
    expect(entries[0]).toContain('"lead_id_present":true');
    expect(entries[0]).toContain('"conversation_id_present":true');
    expect(entries[0]).toContain('"provider_call_id_present":true');
    expect(entries[0]).toContain('"internal_call_id_match":true');
    expect(entries[0]).toContain('"lead_id_match":false');
    expect(entries[0]).toContain('"conversation_id_match":true');
    expect(entries[0]).toContain('"provider_call_id_match":true');
    expect(entries[0]).not.toContain(internalCallId);
    expect(entries[0]).not.toContain(contactId);
    expect(entries[0]).not.toContain(conversationId);
    expect(entries[0]).not.toContain(providerCallId);
    expect(entries[0]).not.toContain('PII_TRANSCRIPT_SENTINEL');
    expect(entries[0]).not.toContain('SECRET_METADATA_SENTINEL');
    log.mockRestore();
  });

  it('acknowledges an empty no-answer analysis without inventing a commercial result', async () => {
    const deps = dependencies();
    const afterPersisted = vi.fn();
    const payload = relayed('call_analyzed') as ReturnType<typeof wrapper>;
    payload.call.metadata = { lead_id: contactId } as never;
    payload.call.call_analysis.call_summary = '';
    (payload.call.call_analysis as Record<string, unknown>).user_sentiment = '';
    payload.call.call_analysis.custom_analysis_data.resultado = '' as never;
    payload.call.call_analysis.custom_analysis_data.nivel_interes = null as never;
    payload.call.call_analysis.custom_analysis_data.objecion_principal = null as never;

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_analyzed'),
      { orchestratorSecret, calls: deps.calls, afterPersisted },
    );

    expect(response.status).toBe(204);
    expect(deps.calls.resolveRetellCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: null,
    });
    expect(deps.calls.appendEvent).not.toHaveBeenCalled();
    expect(afterPersisted).not.toHaveBeenCalled();
  });

  it('logs only safe schema diagnostics for an invalid relayed lifecycle payload', async () => {
    const log = captureLogs();
    const deps = dependencies();
    const payload = relayed('call_started') as unknown as {
      event: 'call_started';
      call: Record<string, unknown>;
    };
    delete payload.call.start_timestamp;
    payload.call.transcript = 'PII_TRANSCRIPT_SENTINEL';
    payload.call.metadata = {
      lead_id: contactId,
      conversation_id: conversationId,
      secret_note: 'SECRET_METADATA_SENTINEL',
    };

    const response = await handleXendraRelayedRetellWebhook(
      xendraRequest(payload, 'call_started'),
      { orchestratorSecret, calls: deps.calls },
    );

    expect(response.status).toBe(400);
    const entries = log.mock.calls.map(([entry]) => String(entry));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('retell.lifecycle.invalid_request');
    expect(entries[0]).toContain('call.start_timestamp');
    expect(entries[0]).not.toContain('PII_TRANSCRIPT_SENTINEL');
    expect(entries[0]).not.toContain('SECRET_METADATA_SENTINEL');
    log.mockRestore();
  });
});
