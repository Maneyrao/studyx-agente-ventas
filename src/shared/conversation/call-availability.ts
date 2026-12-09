import { classifyBatchSalesSignal } from '@/features/orchestration/domain/sales-signal';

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
