import { describe, expect, it, vi } from 'vitest';
import type { CallEvent } from '@/lib/contracts/call-event';
import { mergeCallAnalyses, projectCallState, resolveCallDoNotContact } from '@/features/calls/domain/call-state';
import { decidePostCallFollowup } from '@/features/calls/domain/post-call-followup';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import type { PostCallFollowupStore, TerminalCallForFollowup } from '@/features/calls/ports/post-call-followup-store';

// Synthetic reproduction of the 7602 → 4497 call of 2026-12-17: the in-call
// tool labelled a voicemail `no_contactar` without `pidio_no_contactar`, and
// the final webhook settled it as `buzon_de_voz` with an explicit false.
const callId = '00000000-0000-4000-8000-0000000000c1';
const providerCallId = 'call_synthetic_voicemail';

const started: CallEvent = {
  schema_version: 1, event_id: `retell:started:${providerCallId}`, call_id: callId, event_type: 'started',
  sequence: 1, occurred_at: '2026-12-17T13:29:12.233Z', provider: 'retell', payload: { event_type: 'started' },
} as CallEvent;
const toolClaim: CallEvent = {
  schema_version: 1, event_id: `retell:tool:call_analyzed:${providerCallId}:revision:1`, call_id: callId,
  event_type: 'analyzed', sequence: 3, occurred_at: '2026-12-17T13:29:35.260Z', provider: 'retell',
  payload: { event_type: 'analyzed', revision: 1, analysis: {
    result: 'no_contactar', resultado: 'no_contactar', nivel_interes: null, objecion: '',
    notas: 'La llamada cayó en un sistema automatizado de mensajes. No hubo contacto con la persona.\nPróximo paso: ninguno',
    compromiso_pendiente: 'Llamada cayó en casilla de mensajes.', cursos_promocionales: [], enviar_resumen_whatsapp: false,
  } },
};
const ended: CallEvent = {
  schema_version: 1, event_id: `retell:ended:${providerCallId}`, call_id: callId, event_type: 'ended',
  sequence: 2, occurred_at: '2026-12-17T13:30:02.039Z', provider: 'retell',
  payload: { event_type: 'ended', ended_at: '2026-12-17T13:30:02.039Z', duration_seconds: 49,
    disconnection_reason: 'agent_hangup', provider_disconnection_reason: 'agent_hangup' },
} as CallEvent;
function webhook(analysis: Record<string, unknown>): CallEvent {
  return {
    schema_version: 1, event_id: `retell:webhook:call_analyzed:${providerCallId}`, call_id: callId,
    event_type: 'analyzed', sequence: 3, occurred_at: '2026-12-17T13:30:02.039Z', provider: 'retell',
    payload: { event_type: 'analyzed', analysis: {
      result: 'buzon_de_voz', resultado: 'buzon_de_voz', nivel_interes: 'nulo', objecion: 'ninguna',
      notas: 'La llamada llegó a una casilla de mensajes y no hubo contacto con la persona.',
      call_summary: 'La llamada llegó a una casilla de mensajes y no hubo contacto con la persona.',
      pidio_humano: false, user_sentiment: 'neutral', pago_confirmado: false, link_pago_enviado: false,
      pregunto_si_es_ia: false, objecion_principal: 'ninguna', pidio_no_contactar: false,
      ...analysis,
    } },
  } as CallEvent;
}
const voicemailWebhook = webhook({});
const project = (events: CallEvent[]) => projectCallState({ providerAccepted: true, cancelledAt: null, events });

describe('in-call no_contactar claim vs. customer opt-out', () => {
  it('reproduces the incident order: the early claim neither revokes nor completes the analysis', () => {
    expect(resolveCallDoNotContact([toolClaim])).toBe('unresolved');
    expect(mergeCallAnalyses([toolClaim]).pidio_no_contactar).not.toBe(true);
    // Close arrives before the webhook: no conclusive result to act on yet.
    expect(project([started, toolClaim, ended])).toEqual({ status: 'completed', analysisStatus: 'pending', result: null });
  });

  it('settles a confirmed voicemail as buzon_de_voz without an opt-out, in any order and with duplicates', () => {
    const orders = [
      [started, toolClaim, ended, voicemailWebhook],
      [voicemailWebhook, ended, toolClaim, started],
      [started, toolClaim, toolClaim, ended, voicemailWebhook, voicemailWebhook],
    ];
    for (const events of orders) {
      expect(resolveCallDoNotContact(events)).toBe('not_requested');
      expect(project(events)).toEqual({ status: 'completed', analysisStatus: 'completed', result: 'buzon_de_voz' });
      expect(mergeCallAnalyses(events)).toMatchObject({ result: 'buzon_de_voz', pidio_no_contactar: false });
    }
    expect(decidePostCallFollowup({ status: 'completed', result: 'buzon_de_voz', analysisStatus: 'completed',
      paymentVerified: false, doNotContact: false })).toMatchObject({ action: 'send', reason: 'VOICEMAIL_OUTCOME',
      brief: { allowed_next_steps: ['retry_call', 'continue_chat'] } });
  });

  it('keeps the claim unresolved when the final analysis does not explicitly deny an opt-out', () => {
    const withoutFlag = { ...(voicemailWebhook.payload as { analysis: Record<string, unknown> }).analysis };
    delete withoutFlag.pidio_no_contactar;
    const silent = { ...voicemailWebhook, payload: { event_type: 'analyzed', analysis: withoutFlag } } as CallEvent;
    expect(resolveCallDoNotContact([toolClaim, silent])).toBe('unresolved');
    expect(project([toolClaim, ended, silent]).analysisStatus).toBe('pending');
  });

  it('never lets a false flag undo an explicit or final-analysis opt-out', () => {
    const explicitTool = { ...toolClaim, payload: { ...toolClaim.payload, analysis: {
      ...(toolClaim.payload as { analysis: Record<string, unknown> }).analysis, pidio_no_contactar: true } } } as CallEvent;
    expect(resolveCallDoNotContact([explicitTool, voicemailWebhook])).toBe('requested');
    expect(mergeCallAnalyses([explicitTool, voicemailWebhook]).pidio_no_contactar).toBe(true);

    const explicitWebhook = webhook({ result: 'no_interesado', resultado: 'no_interesado', pidio_no_contactar: true });
    expect(resolveCallDoNotContact([toolClaim, explicitWebhook])).toBe('requested');

    // Legacy contract: a final analysis labelled no_contactar is an opt-out even with a false flag.
    const legacyWebhook = webhook({ result: 'no_contactar', resultado: 'no_contactar', pidio_no_contactar: false });
    expect(resolveCallDoNotContact([legacyWebhook])).toBe('requested');
    expect(project([ended, legacyWebhook]).result).toBe('no_contactar');
  });

  it('leaves ordinary calls untouched', () => {
    const sale = webhook({ result: 'link_enviado_sin_pago', resultado: 'link_enviado_sin_pago', nivel_interes: 'alto' });
    expect(resolveCallDoNotContact([ended, sale])).toBe('not_requested');
    expect(project([started, ended, sale])).toEqual({ status: 'completed', analysisStatus: 'completed', result: 'link_enviado_sin_pago' });
    expect(resolveCallDoNotContact([ended, voicemailWebhook])).toBe('not_requested');
    expect(project([started, ended, voicemailWebhook]).result).toBe('buzon_de_voz');
  });
});

describe('post-call follow-up with an unresolved opt-out claim', () => {
  function storeFor(unresolved: 'pending' | 'expired') {
    const call: TerminalCallForFollowup = {
      call_id: callId, contact_id: '00000000-0000-4000-8000-0000000000c2',
      conversation_id: '00000000-0000-4000-8000-0000000000c3', workspace_id: '00000000-0000-4000-8000-0000000000c4',
      channel: 'whatsapp', provider: 'retell', status: 'completed', result: null, reported_result: null,
      analysis_status: 'pending', prompt_version: 'agent-b-v1', disconnection_reason: 'agent_hangup',
      provider_disconnection_reason: 'agent_hangup', do_not_contact: false, do_not_contact_unresolved: unresolved,
    };
    const store = {
      listPendingFollowups: vi.fn(async () => [call]),
      revokeContact: vi.fn(async () => undefined),
      markFollowupCompleted: vi.fn(async () => undefined),
      recordFollowupDeferral: vi.fn(async () => undefined),
      isContactBlocked: vi.fn(async () => false),
      hasVerifiedPayment: vi.fn(async () => false),
      loadNarrativeContext: vi.fn(async () => { throw new Error('MUST_NOT_COMPOSE'); }),
      readFollowupNarrative: vi.fn(async () => null),
      commitFollowupNarrative: vi.fn(async () => { throw new Error('MUST_NOT_COMPOSE'); }),
    };
    return store as typeof store & PostCallFollowupStore;
  }
  const sendOutbound = vi.fn(async () => { throw new Error('MUST_NOT_SEND'); });
  const composeFollowup = vi.fn(async () => { throw new Error('MUST_NOT_COMPOSE'); });

  it('holds without sending, revoking or consuming the single follow-up', async () => {
    const store = storeFor('pending');
    const result = await runPostCallFollowup({ trace_id: 't-hold', call_id: callId, grace_seconds: 0 },
      { store, sendOutbound, composeFollowup });
    expect(result).toMatchObject({ sent: 0, revoked: 0, skipped: 1 });
    expect(store.recordFollowupDeferral).toHaveBeenCalledWith({ call_id: callId, reason: 'DO_NOT_CONTACT_UNRESOLVED' });
    expect(store.revokeContact).not.toHaveBeenCalled();
    expect(store.markFollowupCompleted).not.toHaveBeenCalled();
    expect(sendOutbound).not.toHaveBeenCalled();
  });

  it('closes an expired claim without sending and without touching consent', async () => {
    const store = storeFor('expired');
    const result = await runPostCallFollowup({ trace_id: 't-expired', call_id: callId, grace_seconds: 0 },
      { store, sendOutbound, composeFollowup });
    expect(result).toMatchObject({ sent: 0, revoked: 0 });
    expect(store.recordFollowupDeferral).toHaveBeenCalledWith({ call_id: callId, reason: 'DO_NOT_CONTACT_UNRESOLVED_EXPIRED' });
    expect(store.markFollowupCompleted).toHaveBeenCalledOnce();
    expect(store.revokeContact).not.toHaveBeenCalled();
    expect(sendOutbound).not.toHaveBeenCalled();
  });
});
