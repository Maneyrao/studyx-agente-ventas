import { PROACTIVE_CALL_OFFER_LIMIT_V1 } from '../../../../src/shared/conversation/call-offer-format';
import type { AgentAContextV1, AgentATurnProposalV1 } from '../../schemas/agent-a-brain';
import {
  supportsCallDeclineV1,
  supportsCallRequestV1,
  supportsChatPreferenceV1,
} from './channel-preference-evidence';
import { isPriceObjectionTextV1 } from './sales-objection-turn-policy';
import { isCheckoutStateV1, isCheckoutV1 } from '../../../../src/shared/conversation/deterministic-sales-rules';

export type CallOfferTurnReasonV1 =
  | 'FIRST_NAME_OR_NEED_MISSING'
  | 'FIRST_OFFER_DUE'
  | 'FIRST_NOT_YET_USEFUL'
  | 'FIRST_USEFUL_MOMENT'
  | 'FIRST_REPEATED_PRICE_OBJECTION'
  | 'FIRST_EXCEPTION_REQUEST'
  | 'SECOND_REPLY_OFFER_REQUIRED'
  | 'SOFT_CHAT_PREFERENCE_THIS_TURN'
  | 'CALL_ACCEPTED'
  | 'CALL_REJECTED'
  | 'OPTED_OUT'
  | 'HANDOFF_OR_CLOSED'
  | 'DIRECT_PURCHASE'
  | 'CALL_OFFER_LIMIT_REACHED'
  | 'CALL_OFFER_NOT_AUTHORIZED';

export type CallOfferCustomerSignalV1 =
  | 'none'
  | 'acceptance'
  | 'rejection'
  | 'chat_preference'
  | 'opt_out'
  | 'direct_purchase';

export interface CallOfferTurnPolicyV1 {
  readonly offer_required: boolean;
  readonly offer_allowed: boolean;
  readonly reason: CallOfferTurnReasonV1;
  readonly customer_signal: CallOfferCustomerSignalV1;
}

function normalized(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase();
}

function currentText(context: AgentAContextV1): string {
  return context.turn.batch_messages.map((message) => message.text).join('\n');
}

function directPurchase(text: string): boolean {
  const value = normalized(text);
  if (/\bno\s+(?:me\s+)?quiero\b[^.!?\n]{0,36}\b(?:comprar|pagar|inscribirme|inscribir|anotarme|anotar|avanzar)\b/u.test(value)) {
    return false;
  }
  return /\b(?:mandame|enviame|pasame|compartime)\s+(?:el\s+)?(?:link|enlace)\b/u.test(value)
    || /\b(?:quiero|voy\s+a|listo\s+para|decidi)\b[^.!?\n]{0,36}\b(?:comprar|pagar|inscribirme|anotarme|avanzar)\b/u.test(value);
}

function optOut(text: string): boolean {
  const value = normalized(text);
  return /\b(?:no\s+(?:quiero|deseo)\s+(?:recibir\s+)?mas\s+mensajes|deja\s+de\s+(?:escribirme|contactarme)|dame\s+de\s+baja|no\s+me\s+contactes|stop)\b/u.test(value);
}

function exceptionRequest(text: string): boolean {
  const value = normalized(text);
  return /\b(?:hacer|hacen|pueden\s+hacer|pedir|dar|ofrecer)\s+(?:una\s+)?excepcion\b/u.test(value)
    || /\b(?:cobrar|pagar|dejar)\b[^.!?\n]{0,48}\b(?:menos|otra\s+cuota|cuota\s+menor)\b/u.test(value)
    || /\b(?:descuento|bonificacion|precio\s+especial|promo(?:cion(?:es)?)?|negoci(?:ar|amos|acion))\b/u.test(value)
    || /\b(?:agregar|sumar|incluir)\b[^.!?\n]{0,56}\b(?:curso|marketing)\b[^.!?\n]{0,40}\b(?:mismo\s+valor|mismo\s+precio|sin\s+costo|incluido)\b/u.test(value);
}

function priorPriceObjection(context: AgentAContextV1): boolean {
  return context.turn.recent_turns.some((turn) => (
    turn.direction === 'inbound' && isPriceObjectionTextV1(turn.content)
  ));
}

function severalQuestions(context: AgentAContextV1, text: string): boolean {
  const closingQuestionMarks = (text.match(/\?/gu) ?? []).length;
  const currentQuestionMarks = closingQuestionMarks > 0
    ? closingQuestionMarks
    : (text.match(/¿/gu) ?? []).length;
  if (currentQuestionMarks >= 2 || /\b(?:varias|muchas)\s+(?:dudas|preguntas)\b/u.test(normalized(text))) {
    return true;
  }
  const priorQuestionTurns = context.turn.recent_turns.filter((turn) => (
    turn.direction === 'inbound' && /[?¿]/u.test(turn.content)
  )).length;
  return priorQuestionTurns >= 2 && /[?¿]/u.test(text);
}

function indecision(text: string): boolean {
  const value = normalized(text);
  return /\b(?:no\s+se\s+(?:si|cual|que)|no\s+estoy\s+(?:(?:muy|tan|del\s+todo)\s+)?segur[oa]|no\s+me\s+decido|estoy\s+entre|dudo\s+entre|indecis[oa]|cual\s+me\s+conviene|comparando)\b/u.test(value);
}

function detailsRequest(text: string): boolean {
  const value = normalized(text);
  return /\b(?:en\s+detalle|detalladamente|mas\s+detalle|todos?\s+los\s+detalles|temario|contenidos?|que\s+incluye)\b/u.test(value);
}

function prepaymentFriction(text: string): boolean {
  const value = normalized(text);
  return /\b(?:antes\s+de\s+pagar|pensarlo|mas\s+adelante|lo\s+veo\s+despues|ahora\s+no|todavia\s+no|no\s+estoy\s+(?:(?:muy|tan|del\s+todo)\s+)?segur[oa]|consultarlo|falta\s+de\s+tiempo|no\s+tengo\s+tiempo)\b/u.test(value);
}

function hasCanonicalOrientation(input: {
  readonly context: AgentAContextV1;
  readonly response_messages?: readonly string[];
  readonly proposed_course_reference?: string | null;
}): boolean {
  const orientedOfferings = [
    ...(input.context.catalog.selected_offering ? [input.context.catalog.selected_offering] : []),
    ...input.context.catalog.candidate_offerings,
  ];
  const canonicalOfferings = [
    ...orientedOfferings,
    ...input.context.catalog.available_offerings,
  ];
  if (canonicalOfferings.length === 0) return false;

  const proposed = normalized(input.proposed_course_reference ?? '').trim();
  if (proposed.length > 0 && canonicalOfferings.some((offering) => (
    normalized(offering.code) === proposed
    || normalized(offering.display_name) === proposed
  ))) return true;

  const customerText = normalized([
    ...input.context.turn.recent_turns
      .filter((turn) => turn.direction === 'inbound')
      .map((turn) => turn.content),
    currentText(input.context),
  ].join('\n'));
  const meaningfulCatalogTerms = new Set(
    canonicalOfferings
      .flatMap((offering) => normalized(offering.display_name).split(/[^\p{L}\p{N}]+/u))
      .filter((term) => term.length >= 4 && !/^\d+$/u.test(term)),
  );
  if ([...meaningfulCatalogTerms].some((term) => (
    new RegExp(`\\b${term}\\b`, 'u').test(customerText)
  ))) return true;

  const assistantText = normalized([
    ...input.context.turn.recent_turns
      .filter((turn) => turn.direction === 'outbound')
      .map((turn) => turn.content),
    ...(input.response_messages ?? []),
  ].join('\n'));
  return orientedOfferings.some((offering) => {
    const displayName = normalized(offering.display_name).trim();
    return displayName.length > 0 && assistantText.includes(displayName);
  });
}

/**
 * Per-turn call-offer decision shared by generation, validation and audit.
 * It never writes customer copy and never infers consent from model output.
 */
export function evaluateCallOfferTurnPolicyV1(input: {
  readonly context: AgentAContextV1;
  readonly response_messages?: readonly string[];
  /** Course resolved by the proposal being validated/audited in this turn. */
  readonly proposed_course_reference?: string | null;
}): CallOfferTurnPolicyV1 {
  const { context } = input;
  const text = currentText(context);
  const pendingOffer = context.commercial_state.call_offer_status === 'offered';
  const completedHistoricalCall = context.commercial_state.active_call == null
    && context.commercial_state.last_call_result != null
    && context.commercial_state.call_preference === 'call'
    && context.commercial_state.call_offer_status === 'accepted'
    && context.commercial_state.awaiting_reply === 'none'
    && context.commercial_state.stage !== 'payment_link_sent'
    && context.commercial_state.stage !== 'closed';
  const customerSignal: CallOfferCustomerSignalV1 = optOut(text)
    ? 'opt_out'
    : supportsCallDeclineV1(text, pendingOffer)
      ? 'rejection'
      : supportsCallRequestV1(text, pendingOffer)
        ? 'acceptance'
        : directPurchase(text)
          ? 'direct_purchase'
          : supportsChatPreferenceV1(text, pendingOffer)
            ? 'chat_preference'
            : 'none';

  if (customerSignal === 'opt_out') {
    return { offer_required: false, offer_allowed: false, reason: 'OPTED_OUT', customer_signal: customerSignal };
  }
  if (customerSignal === 'rejection') {
    return { offer_required: false, offer_allowed: false, reason: 'CALL_REJECTED', customer_signal: customerSignal };
  }
  if (customerSignal === 'acceptance'
      || (!completedHistoricalCall && (
        context.commercial_state.call_offer_status === 'accepted'
        || context.commercial_state.call_preference === 'call'
      ))) {
    return { offer_required: false, offer_allowed: false, reason: 'CALL_ACCEPTED', customer_signal: customerSignal };
  }
  if ((!completedHistoricalCall && context.commercial_state.stage === 'handoff')
      || context.commercial_state.stage === 'closed'
      || (context.commercial_state.stage === 'payment_link_sent' && !context.capabilities.may_offer_call)
      || context.commercial_state.payment_reported) {
    return { offer_required: false, offer_allowed: false, reason: 'HANDOFF_OR_CLOSED', customer_signal: customerSignal };
  }
  if (context.commercial_state.call_offer_count >= PROACTIVE_CALL_OFFER_LIMIT_V1) {
    return { offer_required: false, offer_allowed: false, reason: 'CALL_OFFER_LIMIT_REACHED', customer_signal: customerSignal };
  }
  if (!context.capabilities.may_offer_call) {
    return { offer_required: false, offer_allowed: false, reason: 'CALL_OFFER_NOT_AUTHORIZED', customer_signal: customerSignal };
  }

  if (customerSignal === 'direct_purchase') {
    return { offer_required: false, offer_allowed: false, reason: 'DIRECT_PURCHASE', customer_signal: customerSignal };
  }
  if (customerSignal === 'chat_preference') {
    return { offer_required: false, offer_allowed: false, reason: 'SOFT_CHAT_PREFERENCE_THIS_TURN', customer_signal: customerSignal };
  }

  // Owner rule 2026-12-16: the second real reply closes with the optional call
  // invitation. The backend counts the replies (`agent_reply_number`); the
  // exceptions above (accepted/requested call, decline, hold, opt-out, active
  // call, checkout, safety) have already returned without a requirement.
  const state = context.commercial_state;
  const callAlreadyDeclinedOrActive = state.call_preference === 'chat' || state.call_preference === 'declined'
    || state.call_offer_status === 'declined' || state.active_call != null;
  const checkoutOpen = isCheckoutStateV1({
    stage: state.stage, awaiting_reply: state.awaiting_reply,
    payment_link_request_pending: state.payment_link_request?.status === 'pending',
  });
  if (context.continuity?.agent_reply_number === 2 && !callAlreadyDeclinedOrActive && !checkoutOpen) {
    return { offer_required: true, offer_allowed: true, reason: 'SECOND_REPLY_OFFER_REQUIRED', customer_signal: customerSignal };
  }

  const introductionAlreadyDelivered = context.continuity?.assistant_has_spoken === true
    || context.turn.recent_turns.some((turn) => turn.direction === 'outbound');
  if (!introductionAlreadyDelivered) {
    return { offer_required: false, offer_allowed: false, reason: 'FIRST_NAME_OR_NEED_MISSING', customer_signal: customerSignal };
  }
  if (exceptionRequest(text)) {
    return { offer_required: false, offer_allowed: true, reason: 'FIRST_EXCEPTION_REQUEST', customer_signal: customerSignal };
  }
  if (isPriceObjectionTextV1(text) && priorPriceObjection(context)) {
    return { offer_required: false, offer_allowed: true, reason: 'FIRST_REPEATED_PRICE_OBJECTION', customer_signal: customerSignal };
  }
  if (context.commercial_state.selected_offering_code !== null
    || context.catalog.selected_offering !== null) {
    return { offer_required: false, offer_allowed: true, reason: 'FIRST_OFFER_DUE', customer_signal: customerSignal };
  }
  const strongUsefulMoment = isPriceObjectionTextV1(text)
    || severalQuestions(context, text)
    || indecision(text)
    || prepaymentFriction(text);
  if (strongUsefulMoment && hasCanonicalOrientation(input)) {
    return { offer_required: false, offer_allowed: true, reason: 'FIRST_OFFER_DUE', customer_signal: customerSignal };
  }
  const usefulMoment = strongUsefulMoment || detailsRequest(text);
  if (
    usefulMoment
  ) {
    return { offer_required: false, offer_allowed: true, reason: 'FIRST_USEFUL_MOMENT', customer_signal: customerSignal };
  }
  return { offer_required: false, offer_allowed: false, reason: 'FIRST_NOT_YET_USEFUL', customer_signal: customerSignal };
}

/**
 * Whether THIS proposal still owes the mandatory second-reply invitation. The
 * backend demanded it (`capabilities.call_offer_required`), but a reply that is
 * itself the customer's call request, a channel choice, a call veto or an actual
 * checkout step is not a place for it: the backend would refuse the invitation
 * there (`mayDeliverCallOffer`), so requiring it would only trap the turn.
 */
export function callOfferRequiredForProposalV1(
  context: AgentAContextV1,
  proposal: AgentATurnProposalV1,
): boolean {
  if (context.capabilities.call_offer_required !== true) return false;
  const moves = new Set([proposal.move.move, ...proposal.move.secondary_moves]);
  if (proposal.move.vetoes.includes('call')) return false;
  if (['request_call', 'continue_by_chat', 'decline_call'].some((move) => moves.has(move as never))) return false;
  const state = context.commercial_state;
  return !isCheckoutV1({
    stage: state.stage,
    awaiting_reply: state.awaiting_reply,
    payment_link_request_pending: state.payment_link_request?.status === 'pending',
  }, proposal);
}
