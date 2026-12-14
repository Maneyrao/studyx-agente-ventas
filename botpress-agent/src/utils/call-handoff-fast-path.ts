import type { ClaimedTurn, Decision } from '../schemas/contracts'
import { containsCompleteInternationalPhoneV1 } from '../../../src/shared/conversation/call-destination'
import {
  classifyBatchSalesSignal,
} from '../../../src/features/orchestration/domain/sales-signal'

/**
 * Deterministic fast path for the call handoff.
 *
 * A single-message batch whose text is an unambiguous call signal does not
 * need catalog, embeddings or a model call: the right decision is fixed by
 * `sales_context.allowed_actions` and the complete contact intake returned by
 * the backend at claim time; the backend re-validates consent on commit too. The backend owns the
 * bounded classifier and exposes `deterministic_route`; Botpress renders the
 * route and keeps no duplicated regular-expression vocabulary.
 *
 *   - "llamame ahora" with request_call_now allowed → immediate v4 request.
 *   - "llamame" after the persisted availability question → immediate v4 request.
 *   - plain "llamame" before that checkpoint → null, so Agent A asks once
 *     whether the customer can attend now.
 *   - exact "sí"/"dale" after the separate availability question and with
 *     request_call_now allowed → immediate v4 request (accepted_offer).
 *   - exact "sí" without an open offer → one clarification, never a call.
 *   - any decline or opt-out wording → null: this path never requests a
 *     call on a negation, and the reply stays with the normal pipeline.
 *
 * The dispatch copy («Perfecto, te llamo ahora.») is only emitted together
 * with the authorized request_call_now action; it never claims the call is
 * connected — the backend only reserved it; dispatch and provider acceptance
 * come later.
 */

export const CALL_HANDOFF_FAST_PATH_MODEL = 'deterministic:call-handoff-fast-path-v1'

export const CALL_CONFIRMATION_RESPONSE =
  'Perfecto, te llamo ahora.'

const CALL_CLARIFICATION_RESPONSE =
  '¿Me confirmás a qué te referís? Contame qué curso o información estás buscando.'

const CALL_ALREADY_ACTIVE_RESPONSE =
  'La llamada ya está en proceso. Atendé el teléfono y seguimos por ahí.'

const RETRIEVAL_NONE = { kb: false, long_term_memory: false, summary_version: null }

function hasCompleteCallIdentity(claimed: ClaimedTurn): boolean {
  return claimed.call_intake_readiness?.status === 'ready'
}

function hasRecentExplicitDestinationContextV1(claimed: ClaimedTurn): boolean {
  return [
    ...claimed.context.batch_messages.map((message) => message.content),
    ...claimed.context.recent_turns.slice(-24).map((turn) => turn.content),
  ].some((text) => containsCompleteInternationalPhoneV1(text, claimed.contact_intake?.telefono))
}

function callConfirmation(
  reason: 'direct_request' | 'accepted_offer',
  courseOfInterest: string | null,
): Decision {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: CALL_CONFIRMATION_RESPONSE,
    response_type: 'call_confirmation',
    confidence: 1,
    reason_code: reason === 'direct_request' ? 'CALL_DIRECT_REQUEST' : 'CALL_CONSENT_ACCEPTED',
    business_action: {
      type: 'request_call_now',
      reason,
      ...(courseOfInterest ? { course_of_interest: courseOfInterest } : {}),
    },
    memory_candidates: [],
    missing_information: [],
    next_state: 'completed',
    retrieval_used: RETRIEVAL_NONE,
  }
}

function ambiguousAcceptanceClarification(): Decision {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'clarify',
    response: CALL_CLARIFICATION_RESPONSE,
    response_type: 'clarification',
    confidence: 1,
    reason_code: 'CALL_CONSENT_AMBIGUOUS',
    business_action: null,
    memory_candidates: [],
    missing_information: ['call_consent_confirmation'],
    next_state: 'waiting_user',
    retrieval_used: RETRIEVAL_NONE,
  }
}

export function matchCallHandoffFastPath(claimed: ClaimedTurn): Decision | null {
  const allowed = claimed.sales_context.allowed_actions
  const course = claimed.sales_context.course_of_interest

  if (claimed.deterministic_route === 'call_already_active') {
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: 'reply',
      response: CALL_ALREADY_ACTIVE_RESPONSE,
      response_type: 'commercial_reply',
      confidence: 1,
      reason_code: 'CALL_ALREADY_ACTIVE',
      business_action: null,
      memory_candidates: [],
      missing_information: [],
      next_state: 'completed',
      retrieval_used: RETRIEVAL_NONE,
    }
  }

  if (claimed.deterministic_route === 'call_direct_request') {
    const currentTexts = claimed.context.batch_messages.map((message) => message.content)
    const state = claimed.conversation_state_v1
    const pendingAvailabilitySignal = classifyBatchSalesSignal(currentTexts, { pendingCallReply: true }).type
    const confirmsPersistedAvailability = state?.call_preference === 'call'
      && state.call_offer_status === 'accepted'
      && state.awaiting_reply === 'call_or_chat'
      && (pendingAvailabilitySignal === 'call_acceptance'
        || pendingAvailabilitySignal === 'direct_call_request')
    const confirmsPostCallRetry = claimed.sales_context.last_call_result !== null
      && classifyBatchSalesSignal(currentTexts).type === 'call_acceptance'
    // An immediacy request ("llamame ahora") is not an answer to the
    // availability question: Emma must ask first, so it never dispatches here.
    if (!confirmsPersistedAvailability
      && !confirmsPostCallRetry) return null
    if (hasRecentExplicitDestinationContextV1(claimed)) return null
    if (!allowed.includes('request_call_now') || !hasCompleteCallIdentity(claimed)) return null
    return callConfirmation('direct_request', course)
  }

  if (claimed.deterministic_route === 'call_accepted_offer') {
    if (hasRecentExplicitDestinationContextV1(claimed)) return null
    // An open invitation and a later availability question share the same
    // linguistic answer ("sí") but not the same durable state. Only the
    // accepted+awaiting combination proves the latter was actually asked.
    const state = claimed.conversation_state_v1
    if (state?.call_preference !== 'call'
      || state.call_offer_status !== 'accepted'
      || state.awaiting_reply !== 'call_or_chat') return null
    if (
      !allowed.includes('request_call_now')
      || !claimed.sales_context.accepted_call_offer
      || !hasCompleteCallIdentity(claimed)
    ) return null
    return callConfirmation('accepted_offer', course)
  }

  if (claimed.deterministic_route === 'call_acceptance_clarification') {
    if (claimed.sales_context.accepted_call_offer) return null
    return ambiguousAcceptanceClarification()
  }

  return null
}
