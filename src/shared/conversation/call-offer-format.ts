/**
 * Technical delivery adaptation authorized on 2026-11-01: keep the dedicated
 * call_offer and remove only a whole, byte-identical copy from messages.
 * Raw proposals and their profile indices remain untouched for validation/audit.
 * An invitation-only reply remains visible through call_offer (authority :236).
 */
export function messagesWithoutExactCallOfferV1(response: {
  readonly messages: readonly string[];
  readonly call_offer?: string | null;
}): readonly string[] {
  return typeof response.call_offer==='string' && response.call_offer.length>0
    ? response.messages.filter(message=>message!==response.call_offer)
    : response.messages;
}

/**
 * Owner rule 2026-12-16: the agent invites to a call once on its own initiative
 * (mandatorily in its second real reply). After that invitation it never offers
 * again; only a customer request opens a call. `call_offer_count` keeps its 0|1|2
 * shape, but proactive invitations stop at this number.
 */
export const PROACTIVE_CALL_OFFER_LIMIT_V1 = 1;

/**
 * Fixed closing used only when the second reply still lacks the mandatory
 * invitation after the single model rewrite. Copy already approved in AGENTS.md
 * ("Voz": tú, respaldo de la llamada).
 */
export const SECOND_REPLY_CALL_OFFER_FALLBACK_V1 = 'Si quieres, coordinamos una llamada corta para verlo juntos. Te sirve?';
