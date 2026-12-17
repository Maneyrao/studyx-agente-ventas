import { CallAnalysisSchema, type CallAnalysis, type CallEvent, type CallResult } from '@/lib/contracts/call-event';

export type CallStatus =
  | 'requested'
  | 'dispatching'
  | 'provider_accepted'
  | 'dispatch_ambiguous'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'no_answer'
  | 'timed_out'
  | 'cancelled';

/** Statuses after which a call session can no longer ring or talk. */
export const TERMINAL_CALL_STATUSES = ['completed', 'failed', 'no_answer', 'timed_out', 'cancelled'] as const satisfies readonly CallStatus[];

export type AnalysisStatus = 'pending' | 'completed' | 'failed';

export interface CallProjection {
  status: CallStatus;
  analysisStatus: AnalysisStatus;
  result: CallResult | null;
}

export type CallDoNotContact = 'requested' | 'not_requested' | 'unresolved';

type AnalyzedPayload = Extract<CallEvent['payload'], { event_type: 'analyzed' }>;

const isInCallReport = (event: CallEvent): boolean => (
  event.event_id.startsWith('retell:tool:') || event.event_id.startsWith('retell:partial:')
);
const analysisOf = (event: CallEvent): AnalyzedPayload['analysis'] | null => (
  event.event_type === 'analyzed' && event.payload.event_type === 'analyzed' ? event.payload.analysis : null
);
const labelsNoContact = (analysis: AnalyzedPayload['analysis']): boolean => (
  analysis.result === 'no_contactar' || analysis.resultado === 'no_contactar'
);
/** An in-call `no_contactar` label without the explicit flag classifies the call; it is not the customer's request. */
const isUnconfirmedNoContactClaim = (event: CallEvent): boolean => {
  const analysis = analysisOf(event);
  return analysis !== null && isInCallReport(event) && labelsNoContact(analysis) && analysis.pidio_no_contactar !== true;
};

/**
 * The customer's will, kept apart from the call classification. An explicit
 * request (from any source) or a final-analysis `no_contactar` label is an
 * opt-out and stays monotone. An in-call label alone is only a claim: the
 * final analysis settles it, and only when that analysis explicitly says the
 * customer did not ask and classifies the call otherwise. Until then it is
 * unresolved: neither a revocation nor permission to send.
 */
export function resolveCallDoNotContact(events: readonly CallEvent[]): CallDoNotContact {
  const reports = events.flatMap((event) => {
    const analysis = analysisOf(event);
    return analysis ? [{ event, analysis }] : [];
  });
  if (reports.some(({ analysis }) => analysis.pidio_no_contactar === true)) return 'requested';
  if (reports.some(({ event, analysis }) => !isInCallReport(event) && labelsNoContact(analysis))) return 'requested';
  if (!reports.some(({ event }) => isUnconfirmedNoContactClaim(event))) return 'not_requested';
  return reports.some(({ event, analysis }) => !isInCallReport(event) && analysis.pidio_no_contactar === false)
    ? 'not_requested'
    : 'unresolved';
}

/**
 * Retell can report the same call through the tool and the webhook. Those are
 * two durable facts, not competing last-writer updates. `registrar_resultado`
 * is the operational authority for the outcome because it arrives during the
 * call; the later webhook enriches CRM fields. Sorting by source identity
 * makes the merge independent of delivery/replay order.
 */
export function mergeCallAnalyses(events: readonly CallEvent[]): CallAnalysis {
  const analyzed = events.filter((event) => event.event_type === 'analyzed');
  if (analyzed.length === 0) {
    throw new Error('CALL_ANALYSIS_MISSING');
  }
  const doNotContact = resolveCallDoNotContact(analyzed);

  const output: Record<string, unknown> = {};
  const toolRevision = (event: CallEvent): number => (
    (event.event_id.startsWith('retell:tool:') || event.event_id.startsWith('retell:partial:'))
      && event.payload.event_type === 'analyzed'
      ? event.payload.revision ?? 0
      : 0
  );
  const keys: readonly (keyof CallAnalysis)[] = [
    'result', 'resultado', 'nivel_interes', 'objecion', 'notas', 'call_summary',
    'user_sentiment', 'curso_ofrecido', 'precio_ofrecido', 'objecion_principal',
    'email_capturado', 'link_pago_enviado', 'pago_confirmado', 'pidio_humano',
    'pidio_no_contactar', 'pregunto_si_es_ia', 'compromiso_pendiente',
    'cursos_promocionales', 'voice_memory_candidates', 'enviar_resumen_whatsapp',
  ];
  const enrichmentOrder = [...analyzed].sort((left, right) => {
    const sourceRank = (event: CallEvent): number => {
      if (event.event_id.startsWith('retell:partial:')) return 3;
      if (event.event_id.startsWith('retell:webhook:')) return 0;
      if (event.event_id.startsWith('retell:call_analyzed:')) return 1;
      return 2;
    };
    return sourceRank(left) - sourceRank(right)
      || toolRevision(right) - toolRevision(left)
      || left.event_id.localeCompare(right.event_id);
  });
  const operationalOrder = [...analyzed].sort((left, right) => {
    const sourceRank = (event: CallEvent): number => {
      if (event.event_id.startsWith('retell:partial:')) return 3;
      if (event.event_id.startsWith('retell:tool:')) return 0;
      if (event.event_id.startsWith('retell:webhook:')) return 1;
      return 2;
    };
    return sourceRank(left) - sourceRank(right)
      || toolRevision(right) - toolRevision(left)
      || left.event_id.localeCompare(right.event_id);
  });
  for (const key of keys) {
    const ordered = key === 'result' || key === 'resultado' || key === 'enviar_resumen_whatsapp'
      ? operationalOrder
      : enrichmentOrder;
    for (const event of ordered) {
      // A claim the final analysis settled as not requested yields to that analysis.
      if (ordered === operationalOrder && doNotContact === 'not_requested' && isUnconfirmedNoContactClaim(event)) continue;
      const analysis = event.payload as Extract<CallEvent['payload'], { event_type: 'analyzed' }>;
      const value = analysis.analysis[key];
      // Nullable legacy fields use null as "not supplied".  A concrete value
      // from the higher-precedence source must survive a replay regardless of
      // which event happened to be inserted first.
      if (value !== undefined && value !== null && output[key] === undefined) {
        output[key] = value;
      }
    }
  }
  // Consent revocation is a monotone safety fact: an explicit opt-out cannot
  // be undone by a later/other source saying false.
  if (doNotContact === 'requested') {
    output.pidio_no_contactar = true;
  }
  return CallAnalysisSchema.parse(output);
}

export function projectCallState(input: {
  providerAccepted: boolean;
  cancelledAt: string | null;
  events: readonly CallEvent[];
}): CallProjection {
  if (input.cancelledAt !== null) {
    return { status: 'cancelled', ...projectAnalysis(input.events) };
  }

  const started = input.events.some((event) => event.event_type === 'started');
  const ended = input.events
    .filter((event) => event.event_type === 'ended')
    .map((event) => event.payload)
    .find((payload) => payload.event_type === 'ended');

  let status: CallStatus;
  if (ended) {
    switch (ended.disconnection_reason) {
      case 'no_answer':
      case 'voicemail':
        status = 'no_answer';
        break;
      case 'timed_out':
        status = 'timed_out';
        break;
      case 'busy':
      case 'failed_to_connect':
        status = 'failed';
        break;
      default:
        status = 'completed';
    }
  } else if (started) {
    status = 'in_progress';
  } else {
    status = input.providerAccepted ? 'provider_accepted' : 'requested';
  }

  return { status, ...projectAnalysis(input.events) };
}

function projectAnalysis(events: readonly CallEvent[]): Pick<CallProjection, 'analysisStatus' | 'result'> {
  const analyzed = events.some((event) => event.event_type === 'analyzed');
  // An unresolved opt-out claim keeps the analysis open: the final analysis
  // (webhook or Retell recovery) decides it, never a timer or the last event.
  return analyzed && resolveCallDoNotContact(events) !== 'unresolved'
    ? { analysisStatus: 'completed', result: mergeCallAnalyses(events).result }
    : { analysisStatus: 'pending', result: null };
}
