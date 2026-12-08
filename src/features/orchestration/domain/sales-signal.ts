/**
 * Deterministic classification of customer text into a small, fixed set of
 * sales signals.
 *
 * This module answers exactly one question — does the customer's own words,
 * read literally, already settle whether they want a call — without any
 * model call and without any knowledge of what offer (if any) is currently
 * open. That context-free scope is deliberate: a bare "sí" means nothing on
 * its own, so this classifier commits only to what the text itself carries.
 * Combining a `call_acceptance` classification with an actual open offer is
 * the call-offer policy's job (`call-offer-policy.ts`), not this one's.
 *
 * The pattern list stays intentionally narrow. Anything that is not an exact
 * match for a known pattern returns `model_required` rather than guessing —
 * a wrong deterministic call (offering or declining on the customer's
 * behalf) is worse than asking the model to read one more turn of context.
 */

export type DeterministicSalesSignal =
  | { type: 'direct_call_request' }
  | { type: 'call_acceptance' }
  | { type: 'call_decline' }
  | { type: 'opt_out' }
  | { type: 'model_required' };

export interface SalesSignalContext {
  /** The durable conversation is waiting for a call/availability answer. */
  readonly pendingCallReply?: boolean;
}

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

// Broader than a call decline: the customer wants no further contact at all,
// not just no phone call.
// Call-specific: the customer does not want to be called, but did not ask to
// stop all contact.
const CALL_DECLINE_PATTERNS: RegExp[] = [
  /\bno\s+(?:me\s+)?llam(?:es|en)?\b/,
  /\bno\s+quiero\s+(?:una\s+|la\s+)?llamadas?\b/,
  /\bno\s+(?:quisiera|me\s+gustaria)\s+(?:(?:una\s+)?llamada|que\s+me\s+(?:llam\w*|contact\w*)(?:\s+por\s+telefono)?)\b/,
  /\bno\s+quiero\s+que\s+me\s+llam(?:es|en)\b/,
  /\bsin\s+llamadas?\b/,
  /\bno\s+por\s+telefono\b/,
  /\bno\s+por\s+llamada\b/,
  /\bprefiero\s+(?:whatsapp|chat|texto)\b/,
  /\bsolo\s+(?:whatsapp|chat|texto)\b/,
  /\bno\s+puedo\s+atender\s+llamadas?\b/,
  /\b(?:ahora\s+)?no\s+puedo\s+(?:atender|hablar)\b/,
  /\bno\s+estoy\s+disponible\b/,
  /\bdeja\s+de\s+llamarme\b/,
];

const DIRECT_CALL_REQUEST_PATTERNS: RegExp[] = [
  /\bllamame\b/,
  /\bllamenme\b/,
  /\bpodes llamarme\b/,
  /\b(?:quiero|necesito)\s+que\s+me\s+llam(?:es|en)\b/,
  /\b(?:pueden|podrian|podes)\s+llamarme\b/,
  /\bme\s+(?:pueden|podrian|podes|puedes)\s+llamar\b/,
  /\bme\s+llamas\b/,
  /^que\s+me\s+llam(?:es|en)\b.{0,32}\bpuede\s+ser\b/,
  /\bme\s+volves\s+a\s+llamar\b/,
  /\bvolveme\s+a\s+llamar\b/,
  /\b(?:quiero|necesito)\s+una\s+llamada\b/,
  /\b(?:quisiera|desearia|me\s+gustaria)\s+(?:(?:una\s+)?llamada|(?:que\s+me\s+)?(?:llam\w*|contact\w*)(?:\s+por\s+telefono)?|(?:hablar|conversar)\s+por\s+telefono)\b/,
  /\bque\s+me\s+llame\s+(?:un|una)\s+asesor(?:a)?\b/,
  /\bnecesito\s+hablar\s+por\s+telefono\b/,
  /\bcomuniquense\s+conmigo\b/,
  /\bpor\s+llamada\b/,
  /^(?:llamar|llamada)$/,
];

// These phrases are affirmative only in the presence of a durable retry
// prompt produced after a failed/interrupted call. The classifier reports the
// linguistic signal; the call-offer policy still refuses it without that
// persisted context.
const RETRY_ACCEPTANCE_PATTERNS: RegExp[] = [
  /^(?:(?:si|dale)\s+)?(?:intenta|intenten|intentemos|proba|probe|probemos|prueba|prueben|reintenta|reintentemos)\s+(?:nuevamente|de\s+nuevo|otra\s+vez)$/,
];

// Availability is authority only when the durable conversation state says
// the agent already asked whether the customer can answer now. Keep the
// language set bounded here; arbitrary model interpretation must never start
// a phone call.
const AVAILABILITY_ACCEPTANCE_PATTERNS: RegExp[] = [
  /^(?:si\s+)?ahora\s+puedo(?:\s+(?:atender|hablar))?$/,
  /^(?:si\s+)?(?:estoy|estamos)\s+disponible(?:s)?(?:\s+ahora)?$/,
  /^(?:si\s+)?puedo\s+(?:atender|hablar)\s+ahora$/,
  /\by\s+ahora\s+puedo(?:\s+(?:atender|hablar))?\b/,
];

// Real WhatsApp typing can split the last syllable ("si llamam e"). It is
// safe only as the answer to the durable availability checkpoint; outside
// that context the same malformed text remains model-owned and cannot dial.
const PENDING_AVAILABILITY_ACCEPTANCE_PATTERNS: RegExp[] = [
  /^si\s+llama(?:me|m\s+e)$/,
];

// Only an exact short reply counts — the moment the customer adds words
// ("sí, contame más") the affirmative is no longer unambiguous on its own,
// so it falls through to `model_required`.
const SHORT_ACCEPTANCE_REPLIES = new Set(['si', 'si dale', 'dale', 'de una', 'dale de una']);
const SHORT_DECLINE_REPLIES = new Set(['no', 'no gracias', 'mejor no', 'no mejor no']);
const PENDING_CALL_DECLINE_REPLIES = new Set([
  ...SHORT_DECLINE_REPLIES,
  'ahora no',
  'ahora no puedo',
  'por ahora no',
  'prefiero que no',
]);

function normalizedPhrase(text: string): string {
  return normalize(text)
    .replace(/[¿¡!.,;:]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Normalize emphasis only for complete, bounded short replies. In a burst,
// each token may be stretched ("sii daleee"), not just the final one.
// The original message remains untouched for consent provenance.
function normalizedShortReply(text: string): string {
  return normalizedPhrase(text)
    .split(' ')
    .map((token) => token.replace(/(.)\1+$/u, '$1'))
    .join(' ')
    .replace(/^bueno\s+/u, '');
}

/**
 * A call request and permission to dial right now are separate facts. Only an
 * explicit present-time request skips the later availability confirmation.
 */
export function isImmediateCallRequestV1(text: string): boolean {
  if (classifyDeterministicSalesSignal(text).type !== 'direct_call_request') return false;
  const value = normalizedPhrase(text);
  return /\b(?:ahora|en\s+este\s+momento|ya\s+mismo)\b/u.test(value);
}

export function batchHasImmediateCallRequestV1(texts: readonly string[]): boolean {
  const classified = classifyBatchSalesSignalWithIndex(texts);
  return classified.signal.type === 'direct_call_request'
    && classified.index !== null
    && isImmediateCallRequestV1(texts[classified.index]!);
}

/** A bounded refusal whose meaning is call-specific only while the durable
 * conversation is waiting for a call/availability answer. */
export function isBoundedPendingCallDecline(text: string): boolean {
  // An affirmative followed by a bounded reservation is not availability.
  // Keep the whole remaining reply exact, rather than accepting substrings.
  const reply = normalizedShortReply(text);
  if (PENDING_CALL_DECLINE_REPLIES.has(reply)) return true;
  const [affirmation, reservation, ...rest] = reply.split(' pero ');
  return rest.length === 0 && SHORT_ACCEPTANCE_REPLIES.has(affirmation)
    && PENDING_CALL_DECLINE_REPLIES.has(reservation);
}

export function classifyDeterministicSalesSignal(
  text: string,
  context: SalesSignalContext = {},
): DeterministicSalesSignal {
  const normalized = normalize(text);
  const phrase = normalizedPhrase(text);

  // Negations run before affirmative patterns: "Sí, pero no me llames" must
  // classify as a decline even though it contains an affirmative "sí".
  if (isExplicitOptOut(text)) {
    return { type: 'opt_out' };
  }
  if (
    SHORT_DECLINE_REPLIES.has(phrase)
    || (context.pendingCallReply === true && isBoundedPendingCallDecline(text))
    || CALL_DECLINE_PATTERNS.some((pattern) => pattern.test(normalized))
  ) {
    return { type: 'call_decline' };
  }

  if (DIRECT_CALL_REQUEST_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return { type: 'direct_call_request' };
  }

  if (RETRY_ACCEPTANCE_PATTERNS.some((pattern) => pattern.test(phrase))) {
    return { type: 'call_acceptance' };
  }

  if (AVAILABILITY_ACCEPTANCE_PATTERNS.some((pattern) => pattern.test(phrase))) {
    return { type: 'call_acceptance' };
  }

  if (
    context.pendingCallReply === true
    && PENDING_AVAILABILITY_ACCEPTANCE_PATTERNS.some((pattern) => pattern.test(phrase))
  ) {
    return { type: 'call_acceptance' };
  }

  const canonicalShortReply = normalizedShortReply(text);
  if (SHORT_ACCEPTANCE_REPLIES.has(canonicalShortReply)) {
    return { type: 'call_acceptance' };
  }

  return { type: 'model_required' };
}

/**
 * Classify a whole inbound burst: the customer's most recent decisive words
 * win. Scanning from the newest message backwards, the first message that
 * carries a definite signal decides the batch — "llamame" followed by
 * "gracias" is still a direct request, while "llamame" followed by
 * "no, mejor no" is a decline. A batch with no decisive message at all is
 * `model_required`, exactly like a single ambiguous message.
 */
export function classifyBatchSalesSignal(
  texts: readonly string[],
  context: SalesSignalContext = {},
): DeterministicSalesSignal {
  return classifyBatchSalesSignalWithIndex(texts, context).signal;
}

/**
 * Same scan, but also reports WHICH message decided the batch, so callers
 * that need evidence (e.g. the call-consent source message) can point at the
 * exact text that carried the signal. `index` is null for `model_required`.
 */
export function classifyBatchSalesSignalWithIndex(
  texts: readonly string[],
  context: SalesSignalContext = {},
): {
  signal: DeterministicSalesSignal;
  index: number | null;
} {
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const signal = classifyDeterministicSalesSignal(texts[index], context);
    if (signal.type !== 'model_required') return { signal, index };
  }
  return { signal: { type: 'model_required' }, index: null };
}
import { isExplicitOptOut } from '../../../lib/heuristics/opt-out';
