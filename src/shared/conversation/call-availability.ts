import { classifyBatchSalesSignal } from '../../features/orchestration/domain/sales-signal';

/** Only the persisted availability checkpoint gives this bounded reply meaning. */
export function confirmsCurrentCallAvailability(texts: readonly string[], pending: boolean): boolean {
  if (!pending || !texts.length) return false;
  const signal = classifyBatchSalesSignal(texts, { pendingCallReply: true });
  if (signal.type === 'call_decline' || signal.type === 'opt_out') return false;
  const confirmation = (text: string) => /^(?:así|asi)\s+es[.!\s]*$/iu.test(text.trim());
  return texts.some(confirmation) && texts.every(text => confirmation(text) || isCallConsentAcknowledgement(text));
}

/** These words preserve an existing permission; they never create one. */
export function isCallConsentAcknowledgement(text: string): boolean {
  return /^(?:ok(?:i|ay)?|gracias|muchas gracias|perfecto|entendido)[.!\s]*$/iu.test(text.trim());
}

export const IMMEDIATE_CALL_REQUEST_LIFETIME_MS = 3 * 60 * 1000;
export function immediateCallRequestIsCurrent(requestedAt: Date | string, now = Date.now()): boolean {
  const age = now - new Date(requestedAt).getTime();
  return Number.isFinite(age) && age >= 0 && age <= IMMEDIATE_CALL_REQUEST_LIFETIME_MS;
}

// A factual repair can preserve consent, but a rejected call cannot grant itself permission.
export function canInterpretAvailability(rejection?: {
  rejections: readonly {subject:string; code:string}[];
  authorized_alternatives: {actions: readonly string[]};
}): boolean {
  return !rejection || (rejection.authorized_alternatives.actions.includes('request_call_now')
    && !rejection.rejections.some(r => r.subject === 'request_call_now' || (r.subject.startsWith('call') && r.subject !== 'call_in_progress')
      || r.code === 'ACTION_NOT_AUTHORIZED'));
}

/** Only an exact current reply can support the interpretation. A trailing
 * acknowledgement cannot become the source or erase a prior confirmation. */
export function matchesCurrentAvailabilityEvidence(
  messages: readonly {id: string; text: string}[],
  evidence?: {source_message_id: string; source_quote: string},
): boolean {
  if (!evidence) return false;
  const index = messages.findIndex(m => m.id === evidence.source_message_id);
  const source = messages[index]?.text.trim();
  if (!source || source !== evidence.source_quote.trim() || isCallConsentAcknowledgement(source)) return false;
  return messages.every(({text}) => {
    const signal = classifyBatchSalesSignal([text], {pendingCallReply:true});
    return signal.type !== 'call_decline' && signal.type !== 'opt_out';
  });
}

export function interpretsCall(step?: string): boolean {
  return step === 'interpret_availability' || step === 'interpret_immediate';
}
