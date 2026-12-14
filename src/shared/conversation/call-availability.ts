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

const AVAILABILITY_AFFIRMATIVES = [
  'ok', 'oki', 'okay', 'okey', 'perfecto', 'dale', 'sisi', 'claro', 'si claro', 'si dale',
  'si puedo', 'ya te dije que si', 'ya te dije q si',
] as const;

function foldedReply(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase()
    .replace(/[¿¡!?.,;:]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    .split(' ').map(token => token.replace(/(.)\1+$/u, '$1')).join(' ');
}

// One-key typo: a single substitution or adjacent swap, never a deletion
// ("caro" is a price objection, not "claro"); words under four letters are exact.
function oneKeyTypo(reply: string, known: string): boolean {
  if (reply.length !== known.length || known.length < 4) return false;
  const diff = [...reply].flatMap((char, index) => (char === known[index] ? [] : [index]));
  if (diff.length === 1) return true;
  return diff.length === 2 && diff[1] === diff[0]! + 1
    && reply[diff[0]!] === known[diff[1]!] && reply[diff[1]!] === known[diff[0]!];
}

/** Everyday affirmatives that answer "can you take the call now?". Without a
 * pending availability question they mean nothing; "gracias" never qualifies. */
export function isAvailabilityAffirmative(text: string): boolean {
  const reply = foldedReply(text);
  return reply.length > 0 && AVAILABILITY_AFFIRMATIVES.some(known => reply === known || oneKeyTypo(reply, known));
}

const SHORT_ACKNOWLEDGEMENTS = ['ok', 'oki', 'okay', 'okey', 'perfecto', 'dale', 'claro'] as const;

/** «ok / perfecto / dale / claro» alone are acknowledgements: they only answer
 * availability when the last delivered message actually asked it. «Sí», «si
 * puedo», «sisi» and «ya te dije que sí» are unambiguous and need no proof. */
export function isShortAcknowledgementAffirmative(text: string): boolean {
  const reply = foldedReply(text);
  return reply.length > 0 && SHORT_ACKNOWLEDGEMENTS.some(known => reply === known || oneKeyTypo(reply, known));
}

/** The availability question as the backend and the agent phrase it
 * («¿Podés atender si te llamamos ahora?», «Podés atender una llamada ahora?»). */
export const AVAILABILITY_QUESTION_PATTERN =
  /(?:pod[eé]s|puedes)\s+atender|te\s+(?:puedo\s+llamar|llamamos|llamo)\s+ahora|est[aá]s\s+disponible|ten[eé]s\s+un\s+momento/iu;

export function asksCallAvailability(text: string): boolean {
  return AVAILABILITY_QUESTION_PATTERN.test(text);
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
  if (!source || source !== evidence.source_quote.trim()
    || (isCallConsentAcknowledgement(source) && !isAvailabilityAffirmative(source))) return false;
  return messages.every(({text}) => {
    const signal = classifyBatchSalesSignal([text], {pendingCallReply:true});
    return signal.type !== 'call_decline' && signal.type !== 'opt_out';
  });
}

export function interpretsCall(step?: string): boolean {
  return step === 'interpret_availability';
}
