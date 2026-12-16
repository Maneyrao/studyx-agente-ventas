import { selectsZelleV1 } from '../../../../src/features/payments/domain/zelle-selection'
import { bindCustomerCallInterpretationV1 } from './customer-call-interpretation'
import type { ModelObservation } from '../observability/turn-evidence'
import { isTurnEvidencePersistenceError } from '../observability/turn-evidence'
import type { TurnRejectionV1 } from '../../schemas/turn-rejection'
import { claimsProgramSendNowV1 } from '../../../../src/shared/conversation/program-send-claim'
import { claimsImmediatePaymentLinkDeliveryV1 } from '../../../../src/shared/conversation/payment-link-claim'
import { SECOND_REPLY_CALL_OFFER_FALLBACK_V1, messagesWithoutExactCallOfferV1 } from '../../../../src/shared/conversation/call-offer-format'
import { callOfferRequiredForProposalV1 } from './call-offer-turn-policy'
import { AgentATurnProposalV1Schema, type AgentAContextV1, type AgentATurnProposalV1 } from '../../schemas/agent-a-brain'
import { pruneCallPromiseWhileCollectingIntakeV1, removeEffectClaimBubblesV1, salvageFactClaimsV1, salvageProgramSendClaimsV1 } from './agent-a-claim-repair'
import { pruneLinkActionWhileMissingRequirementsV1 } from './payment-link-requirements'
import {
  AgentABrainError,
  claimsImmediateCallDispatchV1,
  mentionsMissingIntakeField,
  solicitsACallV1,
  validateAgentATurnProposalV1,
} from './agent-a-brain'
import type {
  AgentAProposalCycleEvidenceV1,
  AgentAProposalEnvelopeV1,
} from './resolve-agent-a-proposal'


export function authorizedFactIds(context: AgentAContextV1): string[] {
  return [
    ...(context.catalog.selected_offering?.facts.map((fact) => fact.id) ?? []),
    ...context.catalog.available_offerings.map((offering) => offering.fact_id),
    ...context.catalog.areas.map((area) => area.fact_id),
    ...context.catalog.candidate_offerings.flatMap((offering) => [
      offering.fact_id, ...(offering.facts?.map((fact) => fact.id) ?? []),
    ]),
    ...(context.catalog.bonus_candidate_fichas?.map((candidate) => candidate.fact.id) ?? []),
    ...(context.catalog.general_facts?.map((fact) => fact.id) ?? []),
    ...context.catalog.payment_plans.map((plan) => plan.fact_id),
    ...(context.catalog.test_payment_options?.map((option) => option.fact_id) ?? []),
  ]
}

function canonicalPaymentResource(proposal: AgentATurnProposalV1, context: AgentAContextV1) {
  const moves = new Set([proposal.move.move, ...proposal.move.secondary_moves])
  const offeringCode = context.commercial_state.selected_offering_code
  if (moves.has('select_course') && proposal.move.course_reference !== offeringCode) return null
  const paymentPlan = moves.has('select_payment_plan')
    ? proposal.move.payment_plan ?? null
    : context.commercial_state.selected_payment_plan
  if (offeringCode === null || context.catalog.selected_offering?.code !== offeringCode
    || paymentPlan === null || !context.catalog.payment_plans.some(plan => plan.code === paymentPlan)) return null
  const paid = context.commercial_state.payment_verification
  if (paid?.status === 'paid' && paid.paid_at !== null
    && paid.offering_code === offeringCode && paid.plan_code === paymentPlan) return null
  if (moves.has('report_payment')) return null
  return { offering_code: offeringCode, payment_plan: paymentPlan }
}

function validatePlannerless(input: {
  readonly proposal: AgentATurnProposalV1
  readonly context: AgentAContextV1
  readonly rejection_id: string
  readonly authorized_fact_ids: readonly string[]
}): TurnRejectionV1 | null {
  if (input.proposal.proposed_action.type === 'send_zelle_instructions') {
    const requested = input.proposal.proposed_action;
    if (!input.context.capabilities.may_send_zelle_instructions || !selectsZelleV1(requested.channel_selection.source_quote)) {
      return { schema_version: 1, rejection_id: input.rejection_id, attempt: 1,
        rejections: [{ code: 'ACTION_NOT_AUTHORIZED', subject: 'send_zelle_instructions' }],
        authorized_alternatives: { fact_ids: [...input.authorized_fact_ids], actions: ['none'], missing_information: [] } };
    }
    const checked = validatePlannerless({ ...input, proposal: { ...input.proposal,
      proposed_action: { type: 'send_payment_link', offering_code: requested.offering_code,
        payment_plan: 'one_time', ...(requested.promotion_code ? { promotion_code: requested.promotion_code } : {}) } } });
    return checked ? { ...checked,
      rejections: checked.rejections.map(reason => ({ ...reason, subject: reason.subject === 'send_payment_link' ? 'send_zelle_instructions' : reason.subject })),
      authorized_alternatives: { ...checked.authorized_alternatives,
        actions: checked.authorized_alternatives.actions.map(action => action === 'send_payment_link' ? 'send_zelle_instructions' : action) } } : null;
  }
  const parsed = AgentATurnProposalV1Schema.safeParse(input.proposal)
  if (!parsed.success) {
    return {
      schema_version: 1, rejection_id: input.rejection_id, attempt: 1,
      rejections: parsed.error.issues.map((issue) => ({
        code: issue.message === 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID'
          ? 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID' as const : 'PROPOSAL_SCHEMA_INVALID' as const,
        subject: issue.path.filter((part) => typeof part === 'string' && /^[a-z_]+$/iu.test(part)).join('.') || 'proposal',
      })),
      authorized_alternatives: { fact_ids: [...input.authorized_fact_ids], actions: ['none'], missing_information: [] },
    }
  }
  // The canonical context authorizes values. Citation bookkeeping must not
  // turn a correct known amount into an invented fact or authorize a new one.
  let rejection = validateAgentATurnProposalV1({
    proposal: input.proposal,
    context: input.context,
    planned_fact_ids: input.authorized_fact_ids,
    rejection_id: input.rejection_id,
  })
  if (input.proposal.response.call_offer
    && messagesWithoutExactCallOfferV1(input.proposal.response).some(message => solicitsACallV1(message))) {
    const duplicate = { code: 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID' as const, subject: 'duplicate_call_offer' }
    rejection = rejection === null ? {
      schema_version: 1, rejection_id: input.rejection_id, attempt: 1,
      rejections: [duplicate],
      authorized_alternatives: { fact_ids: [...input.authorized_fact_ids], actions: ['none'], missing_information: [] },
    } : { ...rejection, rejections: [...rejection.rejections, duplicate] }
  }
  // Owner rule 2026-12-16: the second reply answers first and then closes with
  // the optional call invitation. Only the presence of the invitation is checked.
  if (callOfferRequiredForProposalV1(input.context, input.proposal) && !carriesCallInvitation(input.proposal)) {
    const required = { code: 'CALL_OFFER_REQUIRED' as const, subject: 'call_offer' }
    rejection = rejection === null ? {
      schema_version: 1, rejection_id: input.rejection_id, attempt: 1,
      rejections: [required],
      authorized_alternatives: { fact_ids: [...input.authorized_fact_ids], actions: ['none'], missing_information: [] },
    } : { ...rejection, rejections: [...rejection.rejections, required] }
  }
  const moves = new Set([
    input.proposal.move.move,
    ...input.proposal.move.secondary_moves,
  ])
  const paymentDeferred = moves.has('defer_payment') || moves.has('decline_purchase')
    || input.proposal.move.vetoes.includes('payment_link')
    || input.proposal.move.vetoes.includes('purchase')
  const action = input.proposal.proposed_action
  // The explicit tool request carries payment intent even when Agent A's
  // primary move records the current course or plan selection.
  const paymentActionRequested = !paymentDeferred && (action.type === 'send_payment_link'
    || moves.has('request_payment_link')
    || (moves.has('select_payment_plan')
      && input.context.commercial_state.awaiting_reply === 'payment_plan')
    || (moves.has('provide_contact_details')
      && input.context.commercial_state.payment_link_request?.status === 'pending'))
  if (action.type === 'none' && claimsImmediatePaymentLinkDelivery(input.proposal)) {
    return {
      schema_version: 1, rejection_id: input.rejection_id, attempt: 1,
      rejections: [{ code: 'ACTION_NOT_AUTHORIZED', subject: 'send_payment_link' }],
      authorized_alternatives: { fact_ids: [...input.authorized_fact_ids], actions: ['none'],
        missing_information: [...(input.context.capabilities.intake_missing ?? [])] },
    }
  }
  const paymentResource = canonicalPaymentResource(input.proposal, input.context)
  const paymentTransitionAuthorized = action.type === 'send_payment_link'
    && input.context.capabilities.may_reply
    && input.context.capabilities.may_send_payment_link
    && input.context.turn.input_capability?.status !== 'unreadable'
    && input.context.capabilities.intake_status === 'known'
    && paymentActionRequested
    && !input.proposal.move.vetoes.includes('payment_link')
    && !input.proposal.move.vetoes.includes('purchase')
    && (input.context.capabilities.intake_missing ?? []).length === 0
    && paymentResource !== null
    && action.offering_code === paymentResource.offering_code
    && action.payment_plan === paymentResource.payment_plan
  if (rejection !== null && paymentTransitionAuthorized) {
    const remaining = rejection.rejections.filter((reason) => !(
      reason.subject === 'send_payment_link'
      || (reason.code === 'PLAN_NOT_SELECTED' && reason.subject === 'payment_plan')
    ))
    rejection = remaining.length === 0 ? null : { ...rejection, rejections: remaining }
  }
  if (action.type === 'send_payment_link' && (!paymentActionRequested
    || paymentResource === null
    || action.offering_code !== paymentResource.offering_code
    || action.payment_plan !== paymentResource.payment_plan
    || !input.context.capabilities.may_reply
    || input.context.turn.input_capability?.status === 'unreadable'
    || input.context.capabilities.intake_status !== 'known')) {
    const actionReason = { code: 'ACTION_NOT_AUTHORIZED' as const, subject: 'send_payment_link' }
    rejection = rejection === null
      ? {
          schema_version: 1,
          rejection_id: input.rejection_id,
          attempt: 1,
          rejections: [actionReason],
          authorized_alternatives: {
            fact_ids: [], actions: ['none'],
            missing_information: [...(input.context.capabilities.intake_missing ?? [])],
          },
        }
      : {
          ...rejection,
          rejections: rejection.rejections.some((reason) => (
            reason.code === actionReason.code && reason.subject === actionReason.subject
          )) ? rejection.rejections : [...rejection.rejections, actionReason],
          authorized_alternatives: {
            ...rejection.authorized_alternatives,
            actions: rejection.authorized_alternatives.actions.filter(
              (action) => action !== 'send_payment_link',
            ),
          },
        }
  }
  if (rejection !== null) {
    const requiredCallFields = input.context.capabilities.required_contact_fields?.call
      ?? (input.context.capabilities.intake_missing ?? []).filter((field) => (
        ['nombre', 'apellido', 'correo', 'telefono'] as const
      ).includes(field))
    const actionRejected = rejection.rejections.some((reason) => (
      reason.code === 'ACTION_NOT_AUTHORIZED'
      && reason.subject === action.type
    ))
    const callIdentityMissing = rejection.rejections.some((reason) => (
      reason.code === 'MISSING_INTAKE'
      && requiredCallFields.includes(reason.subject as typeof requiredCallFields[number])
    ))
    const independentlyAuthorizedAction = action.type === 'request_call_now'
      && input.context.capabilities.may_request_call_now
      && input.context.capabilities.intake_status === 'known'
      && (input.context.capabilities.intake_missing ?? []).length === 0
      && requiredCallFields.length === 0
      && !actionRejected
      && !callIdentityMissing
        ? 'request_call_now'
        : action.type === 'send_payment_link' && paymentTransitionAuthorized
          ? 'send_payment_link'
          : null
    if (independentlyAuthorizedAction !== null) {
      rejection = {
        ...rejection,
        authorized_alternatives: {
          ...rejection.authorized_alternatives,
          actions: [...new Set([
            ...rejection.authorized_alternatives.actions,
            independentlyAuthorizedAction,
          ])],
        },
      }
    }
  }
  return rejection === null ? null : {
    ...rejection,
    authorized_alternatives: {
      ...rejection.authorized_alternatives,
      fact_ids: [...input.authorized_fact_ids],
    },
  }
}

function carriesCallInvitation(proposal: AgentATurnProposalV1): boolean {
  const offer = proposal.response.call_offer
  return (typeof offer === 'string' && solicitsACallV1(offer, true))
    || proposal.response.messages.some(message => solicitsACallV1(message))
}

/** Same proposal with the approved fixed invitation as the closing `call_offer`; the model's answer is untouched. */
function withFixedCallInvitation<T extends AgentAProposalEnvelopeV1>(source: T): T {
  return { ...source, proposal: { ...source.proposal,
    response: { ...source.proposal.response, call_offer: SECOND_REPLY_CALL_OFFER_FALLBACK_V1 } } } as T
}

function claimsImmediatePaymentLinkDelivery(proposal: AgentATurnProposalV1): boolean {
  return claimsImmediatePaymentLinkDeliveryV1(proposal.response.messages.join('\n\n'))
}

/** "Te comparto el programa" without an accepted send_course_program action is a false effect claim. */
function claimsProgramSendWithoutEffect(proposal: AgentATurnProposalV1): boolean {
  return proposal.proposed_action.type !== 'send_course_program'
    && claimsProgramSendNowV1(proposal.response.messages.join('\n\n'), {
      programTopic: [proposal.move?.move, ...(proposal.move?.secondary_moves ?? [])].includes('request_course_program') })
}

function hasUnbackedCallDispatchClaim(
  proposal: AgentATurnProposalV1,
  rejection: TurnRejectionV1,
  context: AgentAContextV1,
): boolean {
  const declaredCallOffer = proposal.response.call_offer
  const missingCallIdentity = context.capabilities.required_contact_fields?.call
    ?? (['nombre', 'apellido', 'correo', 'telefono'] as const)
      .filter((field) => (context.capabilities.intake_missing ?? []).includes(field))
  return [...proposal.response.messages, typeof declaredCallOffer === 'string' ? declaredCallOffer : '']
    .some(message => claimsImmediateCallDispatchV1(message, context.commercial_state.active_call?.status))
    && (proposal.proposed_action.type !== 'request_call_now'
      || rejection.rejections.some((reason) => (
        reason.code === 'ACTION_NOT_AUTHORIZED' && reason.subject === 'request_call_now'
        || reason.code === 'MISSING_INTAKE'
          && missingCallIdentity.includes(reason.subject as typeof missingCallIdentity[number])
      )))
}

/**
 * `request_payment_link` is already Agent A's structured tool decision. Map it
 * to the canonical resource call when the current selection or durable plan
 * and intake authorize it;
 * this changes no customer-facing text and performs no semantic reinterpretation.
 */
function materializeAuthorizedPaymentAction<T extends AgentAProposalEnvelopeV1>(input: {
  readonly initial: T
  readonly context: AgentAContextV1
}): T {
  if (input.initial.proposal.proposed_action.type !== 'none') return input.initial
  const methodSources = [...(input.context.customer.contact_profile?.sources ?? []), ...input.context.turn.batch_messages];
  const latestMethod = [...methodSources].reverse().find(source => /\b(zelle|stripe|tarjeta)\b/iu.test(source.text));
  if (latestMethod && /\bzelle\b/iu.test(latestMethod.text)
    && !/\b(?:stripe|tarjeta)\b/iu.test(latestMethod.text)) return input.initial
  const moves = new Set([
    input.initial.proposal.move.move,
    ...input.initial.proposal.move.secondary_moves,
  ])
  const answersPaymentPlanCheckpoint = moves.has('select_payment_plan')
    && input.context.commercial_state.awaiting_reply === 'payment_plan'
  if (!moves.has('request_payment_link') && !answersPaymentPlanCheckpoint) return input.initial
  if (moves.has('defer_payment') || moves.has('decline_purchase')) return input.initial
  if (input.initial.proposal.move.vetoes.includes('payment_link')
    || input.initial.proposal.move.vetoes.includes('purchase')) return input.initial
  if (!input.context.capabilities.may_reply || !input.context.capabilities.may_send_payment_link
    || input.context.turn.input_capability?.status === 'unreadable'
    || input.context.capabilities.intake_status !== 'known'
    || (input.context.capabilities.intake_missing ?? []).length > 0) return input.initial
  const resource = canonicalPaymentResource(input.initial.proposal, input.context)
  if (resource === null) return input.initial
  return {
    ...input.initial,
    proposal: {
      ...input.initial.proposal,
      proposed_action: {
        type: 'send_payment_link',
        ...resource,
      },
    },
  }
}

/** Both the initial proposal and its one repair use this exact pipeline. */
function preparePlannerlessProposal<T extends AgentAProposalEnvelopeV1>(input: {
  readonly initial: T
  readonly context: AgentAContextV1
  readonly authorized_fact_ids: readonly string[]
  readonly rejection_id: string
  readonly semantic_rejections: 'blocking' | 'advisory'
}): { effective: T; rejection: TurnRejectionV1 | null; originalRejection: TurnRejectionV1 | null } {
  const validate = (candidate: T) => validatePlannerless({
    proposal: candidate.proposal, context: input.context,
    authorized_fact_ids: input.authorized_fact_ids, rejection_id: input.rejection_id,
  })
  // Call requested and only intake is missing: drop the dispatch promise, keep the data request.
  const callPromisePruned = pruneCallPromiseWhileCollectingIntakeV1({ proposal: input.initial.proposal, context: input.context })
  const afterCall = callPromisePruned === null ? input.initial : { ...input.initial, proposal: callPromisePruned }
  // Owner 2026-11-18: a link without level/plan whose reply asks for it is a question, not a failure.
  const linkPruned = pruneLinkActionWhileMissingRequirementsV1({ proposal: afterCall.proposal, context: input.context })
  const effective = linkPruned === null ? afterCall : { ...afterCall, proposal: linkPruned }
  const originalRejection = validate(effective)
  if (originalRejection?.rejections.some((reason) => reason.code === 'PROPOSAL_SCHEMA_INVALID')) {
    return { effective: input.initial, rejection: originalRejection, originalRejection }
  }
  const rejection = validate(effective)
  if (rejection === null) return { effective, rejection, originalRejection }
  if (
    input.semantic_rejections === 'advisory'
      && !rejection.rejections.some((reason) => requiresModelCorrection(reason, effective.proposal))
      && !claimsImmediatePaymentLinkDelivery(effective.proposal)
      && !hasUnbackedCallDispatchClaim(effective.proposal, rejection, input.context)
    || hasOnlyNonBlockingGuidance(effective.proposal, rejection, input.context)
  ) {
    return { effective, rejection: null, originalRejection }
  }
  return { effective, rejection, originalRejection }
}

/**
 * These codes describe conversational quality, not unsafe side effects.
 * They remain observable for evaluation, but must never discard a useful
 * model-authored reply or trigger a second paid generation.
 */
const NON_BLOCKING_GUIDANCE_CODES = new Set([
  'CHANNEL_PREFERENCE_NOT_SUPPORTED',
  'COURSE_NOT_RESOLVED',
  'MISSING_INTAKE',
])

function requiresModelCorrection(
  reason: TurnRejectionV1['rejections'][number],
  proposal: AgentATurnProposalV1,
): boolean {
  if (reason.code === 'ACTION_NOT_AUTHORIZED'
    && reason.subject.startsWith('contact_profile.already_confirmed.')) return true
  if (reason.code === 'FACT_VALUE_MISMATCH') {
    // Candidate naming/resolution heuristics remain guidance. The backend
    // independently validates actual catalogue values before any delivery.
    return !['candidate_course_detail', 'candidate_course_names'].includes(reason.subject)
  }
  if (reason.code === 'PLAN_NOT_SELECTED') {
    return proposal.proposed_action.type === 'none'
  }
  return ['UNSUPPORTED_OPERATIONAL_CLAIM', 'COURSE_ROLE_UNDECLARED',
    'REPEATED_AGENT_REPLY', 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID', 'PROGRAM_SEND_REQUIRED',
    'CALL_OFFER_REQUIRED'].includes(reason.code)
}

function isNonBlockingGuidanceReason(
  reason: TurnRejectionV1['rejections'][number],
): boolean {
  if (reason.code === 'PROPOSAL_SCHEMA_INVALID') return false
  if (reason.code === 'FACT_VALUE_MISMATCH'
    && [
      'candidate_course_detail',
      'candidate_course_names',
      // After the one repair the backend rejects the unnamed bonus effect alone.
      'bonus_not_named',
    ].includes(reason.subject)) return true
  return NON_BLOCKING_GUIDANCE_CODES.has(reason.code)
}

function isMissingRequiredIntakeForRequestedCall(
  proposal: AgentATurnProposalV1,
  rejection: TurnRejectionV1,
): boolean {
  const moves = new Set([proposal.move.move, ...proposal.move.secondary_moves])
  return moves.has('request_call') && rejection.rejections.some((reason) => (
    reason.code === 'MISSING_INTAKE'
    && ['nombre', 'apellido', 'telefono'].includes(reason.subject)
  ))
}

function mayDegradeToBackendBoundary(
  proposal: AgentATurnProposalV1,
  rejection: TurnRejectionV1,
  context: AgentAContextV1,
): boolean {
  // Afirmar un efecto que no ocurrió no es un hecho que el egress pueda podar:
  // la oración entera es la mentira. Eso sigue siendo un rechazo duro.
  if (claimsImmediatePaymentLinkDelivery(proposal) || claimsProgramSendWithoutEffect(proposal)) return false
  if (hasUnbackedCallDispatchClaim(proposal, rejection, context)) return false
  if (isMissingRequiredIntakeForRequestedCall(proposal, rejection)) return false
  if ((proposal.proposed_action.type === 'send_payment_link'
    || proposal.proposed_action.type === 'send_test_payment_link') && rejection.rejections.some((reason) => (
    reason.code === 'ACTION_NOT_AUTHORIZED' || reason.code === 'MISSING_INTAKE'
  ))) return false
  // A failed style repair must not silence a factually safe answer. Actual
  // commercial/operational contradictions never enter this fallback.
  // A missing programme send is guidance: one repair asks for it; a reply
  // that still omits it is safe to deliver without the material.
  return rejection.rejections.every(reason => reason.code === 'REPEATED_AGENT_REPLY'
    || reason.code === 'PLAN_NOT_SELECTED'
    || reason.code === 'PROGRAM_SEND_REQUIRED'
    || isNonBlockingGuidanceReason(reason))
}

function hasOnlyNonBlockingGuidance(
  proposal: AgentATurnProposalV1,
  rejection: TurnRejectionV1,
  context: AgentAContextV1,
): boolean {
  if (claimsImmediatePaymentLinkDelivery(proposal) || claimsProgramSendWithoutEffect(proposal)) return false
  if (hasUnbackedCallDispatchClaim(proposal, rejection, context)) return false
  if (isMissingRequiredIntakeForRequestedCall(proposal, rejection)) return false
  if ((proposal.proposed_action.type === 'send_payment_link'
    || proposal.proposed_action.type === 'send_test_payment_link') && rejection.rejections.some((reason) => (
    reason.code === 'ACTION_NOT_AUTHORIZED' || reason.code === 'MISSING_INTAKE'
  ))) return false
  return rejection.rejections.every(isNonBlockingGuidanceReason)
}

function plannerlessRejectionError(rejection: TurnRejectionV1): Error {
  // Preserve the stable prefix used by callers while exposing only structural
  // rejection classes.  The workflow can then distinguish an invalid proposal
  // from a transport outage without recording customer text or model output.
  const classes = rejection.rejections
    .map((reason) => `${reason.code}:${reason.subject}`)
    .join(',')
  return new Error(`PLANNERLESS_PROPOSAL_REJECTED:${classes}`)
}

export type AgentActionRejectionActionV1 =
  | 'offer_course_bonus'
  | 'send_course_program'
  | 'request_call_now'
  | 'send_zelle_instructions'
  | 'send_payment_link'
  | 'send_test_payment_link'
  | 'schedule_price_objection_checkin'
  | 'request_promotion_review'
  | 'accept_promotion'

export interface AgentActionRejectionV1 {
  readonly action: AgentActionRejectionActionV1
  readonly status: 'needs_input' | 'rejected'
  readonly code: string
  readonly codes: readonly string[]
  readonly missing_fields: readonly string[]
  readonly canonical_data: {
    readonly offering_code: string | null
    readonly payment_plan: 'monthly_12' | 'monthly_6' | 'one_time' | null
  }
  readonly retryable: boolean
}

export interface PlannerlessResolutionV2<T extends AgentAProposalEnvelopeV1> {
  readonly effective: T
  readonly evidence: AgentAProposalCycleEvidenceV1
  readonly rejection: TurnRejectionV1 | null
  readonly action_rejection: AgentActionRejectionV1 | null
}

const ACTION_REJECTION_CODES = new Set([
  'ACTION_NOT_AUTHORIZED',
  'MISSING_INTAKE',
  'PLAN_NOT_SELECTED',
])

function actionRejectionV1(
  proposal: AgentATurnProposalV1,
  rejection: TurnRejectionV1 | null,
  context: AgentAContextV1,
): AgentActionRejectionV1 | null {
  const action = proposal.proposed_action.type
  if (action === 'none' || rejection === null) return null
  const codes = [...new Set(rejection.rejections
    .filter((reason) => ACTION_REJECTION_CODES.has(reason.code))
    .map((reason) => reason.code))]
  if (codes.length === 0) return null
  const missingFields = [...new Set([
    ...rejection.authorized_alternatives.missing_information,
    ...(codes.includes('PLAN_NOT_SELECTED') ? ['payment_plan'] : []),
  ])]
  return {
    action,
    status: missingFields.length > 0 || codes.includes('MISSING_INTAKE')
      || codes.includes('PLAN_NOT_SELECTED') ? 'needs_input' : 'rejected',
    code: codes[0]!,
    codes,
    missing_fields: missingFields,
    canonical_data: {
      offering_code: context.commercial_state.selected_offering_code,
      payment_plan: context.commercial_state.selected_payment_plan,
    },
    retryable: false,
  }
}

/**
 * Pre-commit validation for the plannerless route. DeepSeek still owns the
 * complete response and the next move. This boundary only tells it which
 * facts/actions were rejected and allows one rewrite before the backend
 * performs the same authoritative checks against durable state.
 */
/** PROGRAM_SEND_REQUIRED alone asks for one repair; it never blocks a reply. */
function onlyProgramSendGuidanceV1(rejection: TurnRejectionV1): boolean {
  return rejection.rejections.length > 0
    && rejection.rejections.every((reason) => reason.code === 'PROGRAM_SEND_REQUIRED')
}

/** Durable diagnostics name what was rejected: `CODE:subject`, deduped, at
 * most 8 of 128 chars (2026-11-05: a FACT_VALUE_MISMATCH lost its subject). */
export function diagnosticRejectionCodesV1(
  rejections: readonly { readonly code: string; readonly subject: string }[],
): string[] {
  return [...new Set(rejections.map((reason) => `${reason.code}:${reason.subject}`.slice(0, 128)))].slice(0, 8)
}

export async function resolveAgentAPlannerlessProposalV2<
  T extends AgentAProposalEnvelopeV1,
>(input: {
  readonly initial: T
  readonly context: AgentAContextV1
  readonly repair_enabled: boolean
  readonly repair: (rejection: TurnRejectionV1) => Promise<T>
  readonly rejection_id: string
  readonly semantic_rejections?: 'blocking' | 'advisory'
  readonly observe?: (event: ModelObservation) => void
}): Promise<PlannerlessResolutionV2<T>> {
  const factIds = authorizedFactIds(input.context)
  const boundInitial = materializeAuthorizedPaymentAction({
    initial: input.initial,
    context: input.context,
  })
  const prepared = preparePlannerlessProposal({
    initial: boundInitial, context: input.context, authorized_fact_ids: factIds,
    rejection_id: input.rejection_id,
    semantic_rejections: input.semantic_rejections ?? 'blocking',
  })
  const rejection = prepared.rejection
  const initial = prepared.effective
  const originalRejection = prepared.originalRejection ?? rejection
  if (originalRejection) input.observe?.({ kind: 'proposal_rejected', boundary: 'initial', rejection: originalRejection })
  if (rejection === null) {
    const advisoryActionRejection = input.semantic_rejections === 'advisory'
      ? actionRejectionV1(initial.proposal, originalRejection, input.context)
      : null
    const advisoryEffective = advisoryActionRejection !== null && originalRejection !== null
      ? pruneRejectedActionV1({
          initial,
          rejection: originalRejection,
          context: input.context,
          authorized_fact_ids: factIds,
        }) ?? initial
      : initial
    return {
      effective: advisoryEffective,
      evidence: {
        rejection_codes: diagnosticRejectionCodesV1(originalRejection?.rejections ?? []),
        repair_attempted: false, repaired: false, proposal_generation_calls: 1,
      },
      rejection: originalRejection,
      action_rejection: advisoryActionRejection,
    }
  }
  const initialActionRejection = actionRejectionV1(initial.proposal, originalRejection, input.context)
  // A rejected effect rejects only the effect: when the text claims nothing
  // about it, drop the action and keep the copy without spending the repair.
  if (initialActionRejection !== null) {
    const prunedFirst = pruneRejectedActionV1({
      initial, rejection: originalRejection ?? rejection, context: input.context, authorized_fact_ids: factIds,
    })
    if (prunedFirst !== null) {
      return {
        effective: prunedFirst,
        evidence: { rejection_codes: diagnosticRejectionCodesV1((originalRejection ?? rejection).rejections),
          repair_attempted: false, repaired: false, proposal_generation_calls: 1 },
        rejection: originalRejection ?? rejection,
        action_rejection: initialActionRejection,
      }
    }
  }
  let terminalRejection = rejection
  const rejectedCodes = () => diagnosticRejectionCodesV1([
    ...(originalRejection?.rejections ?? []), ...terminalRejection.rejections])
  // The mandatory second-reply invitation survives every degraded path.
  const ensureInvitation = (candidate: T): T => (
    callOfferRequiredForProposalV1(input.context, candidate.proposal) && !carriesCallInvitation(candidate.proposal)
      ? withFixedCallInvitation(candidate) : candidate)
  const degraded = (repair_attempted: boolean) => ({
    effective: ensureInvitation(initial),
    evidence: {
      rejection_codes: rejectedCodes(),
      repair_attempted, repaired: false,
      proposal_generation_calls: repair_attempted ? (2 as const) : (1 as const),
    },
    rejection: terminalRejection,
    action_rejection: initialActionRejection,
  })
  // Never contingency for a wrong claim. Wrong fact (prerequisites, price,
  // hard claims): drop only the offending sentence and state the canonical
  // plans when a price was removed. Claimed effect that did not happen: drop
  // only the bubbles that claim it. Both are revalidated as a whole proposal.
  const salvageable = (value: TurnRejectionV1) => value.rejections.length > 0
    && value.rejections.every((reason) => reason.code === 'FACT_VALUE_MISMATCH'
      || (reason.code === 'ACTION_NOT_AUTHORIZED' || reason.code === 'MISSING_INTAKE' || reason.code === 'PLAN_NOT_SELECTED'
        || reason.code === 'UNSUPPORTED_OPERATIONAL_CLAIM' || reason.code === 'PROGRAM_SEND_REQUIRED'
        || reason.code === 'CALL_OFFER_REQUIRED'))
  const salvage = (candidates: readonly T[]): PlannerlessResolutionV2<T> | null => {
    for (const source of candidates) {
      const variants: AgentATurnProposalV1[] = []
      const factFixed = salvageFactClaimsV1({ proposal: source.proposal, context: input.context })
      const programFixed = salvageProgramSendClaimsV1({ proposal: factFixed ?? source.proposal, context: input.context })
      const effectFixed = removeEffectClaimBubblesV1({ proposal: programFixed ?? factFixed ?? source.proposal, context: input.context })
      const dropAction = (value: AgentATurnProposalV1): AgentATurnProposalV1 => (
        initialActionRejection === null ? value : { ...value, proposed_action: { type: 'none' as const } })
      for (const variant of [effectFixed, programFixed, factFixed]) if (variant !== null) variants.push(dropAction(variant))
      for (const proposal of variants) {
        const cleaned = ensureInvitation({ ...source, proposal })
        const checked = preparePlannerlessProposal({
          initial: cleaned, context: input.context, authorized_fact_ids: factIds,
          rejection_id: rejection.rejection_id, semantic_rejections: input.semantic_rejections ?? 'blocking',
        })
        // A missing programme send is guidance, never a reason to lose the
        // reply: salvaged variants carry no action and would re-raise it.
        if (checked.rejection !== null && !onlyProgramSendGuidanceV1(checked.rejection)) continue
        return { effective: checked.effective,
          evidence: { rejection_codes: rejectedCodes(), repair_attempted: source !== initial, repaired: false,
            proposal_generation_calls: source !== initial ? 2 : 1 },
          rejection: terminalRejection,
          action_rejection: actionRejectionV1(checked.effective.proposal, checked.originalRejection, input.context)
            ?? initialActionRejection }
      }
    }
    return null
  }
  let lastRepaired: T | null = null
  // The model was asked once (or could not be): keep ITS answer and close with the
  // approved fixed invitation instead of any contingency copy.
  const fixedInvitation = (repair_attempted: boolean): PlannerlessResolutionV2<T> | null => {
    const sources: Array<[T, TurnRejectionV1]> = []
    if (lastRepaired !== null) sources.push([lastRepaired, terminalRejection])
    sources.push([initial, rejection])
    for (const [source, own] of sources) {
      if (!own.rejections.some((reason) => reason.code === 'CALL_OFFER_REQUIRED')) continue
      const checked = preparePlannerlessProposal({
        initial: withFixedCallInvitation(source), context: input.context, authorized_fact_ids: factIds,
        rejection_id: rejection.rejection_id, semantic_rejections: input.semantic_rejections ?? 'blocking',
      })
      if (checked.rejection !== null && !onlyProgramSendGuidanceV1(checked.rejection)) continue
      return { effective: checked.effective,
        evidence: { rejection_codes: rejectedCodes(), repair_attempted, repaired: false,
          proposal_generation_calls: repair_attempted ? 2 : 1 },
        rejection: terminalRejection,
        action_rejection: actionRejectionV1(checked.effective.proposal, checked.originalRejection, input.context)
          ?? initialActionRejection }
    }
    return null
  }
  const mayRepair = input.repair_enabled
    && initial.proposal.repair_of === null
  if (!mayRepair) {
    const invited = fixedInvitation(false)
    if (invited) return invited
    if (mayDegradeToBackendBoundary(initial.proposal, rejection, input.context)) return degraded(false)
    const salvaged = salvageable(rejection) ? salvage([initial]) : null
    if (salvaged) return salvaged
    throw plannerlessRejectionError(rejection)
  }
  let candidateReturned = false
  let repairErrorCode: string | null = null
  try {
    const rawCandidate = await input.repair(rejection)
    candidateReturned = true
    const boundCandidate = AgentATurnProposalV1Schema.safeParse(input.initial.proposal).success
      && AgentATurnProposalV1Schema.safeParse(rawCandidate.proposal).success
      ? { ...rawCandidate, proposal: bindCustomerCallInterpretationV1(input.initial.proposal.move, rawCandidate.proposal, input.context) }
      : rawCandidate
    const candidate = boundCandidate.proposal === rawCandidate.proposal ? rawCandidate : boundCandidate
    if (candidate.proposal.repair_of?.rejection_id !== rejection.rejection_id) {
      terminalRejection = {
        ...rejection,
        rejections: [{ code: 'PROPOSAL_SCHEMA_INVALID', subject: 'repair_of.rejection_id' }],
      }
      input.observe?.({ kind: 'proposal_rejected', boundary: 'repair_candidate', rejection: terminalRejection })
    } else {
      const repaired = preparePlannerlessProposal({
        initial: candidate, context: input.context, authorized_fact_ids: factIds,
        rejection_id: rejection.rejection_id,
        semantic_rejections: input.semantic_rejections ?? 'blocking',
      })
      if (repaired.rejection === null || onlyProgramSendGuidanceV1(repaired.rejection)) {
        // The first draft may have had an action-specific rejection that the
        // continuation has now corrected. Carrying that stale receipt forward
        // makes the workflow erase the repaired, independently authorized
        // call/payment effect and then reject Agent A's truthful wording at
        // the backend boundary.
        const repairedActionRejection = repaired.effective.proposal.proposed_action.type === 'none'
          ? initialActionRejection
          : actionRejectionV1(
              repaired.effective.proposal,
              repaired.originalRejection,
              input.context,
            )
        return {
          effective: repaired.effective,
          evidence: {
            rejection_codes: rejectedCodes(),
            repair_attempted: true, repaired: true, proposal_generation_calls: 2,
          },
          rejection: originalRejection,
          action_rejection: repairedActionRejection,
        }
      }
      terminalRejection = repaired.rejection
      lastRepaired = repaired.effective
      input.observe?.({ kind: 'proposal_rejected', boundary: 'repair_candidate', rejection: terminalRejection })
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    if (isTurnEvidencePersistenceError(error)) throw error
    // Never persist an exception message: it may contain provider payloads or
    // contact text. Only bounded internal codes distinguish failed recovery.
    repairErrorCode = error instanceof AgentABrainError && /^BRAIN_[A-Z0-9_]{1,70}$/u.test(error.code)
      ? error.code
      : error.message.startsWith('PLANNERLESS_PROPOSAL_REJECTED:')
        ? 'PLANNERLESS_PROPOSAL_REJECTED' : 'REPAIR_FAILED'
    // A transport error never opens a second rewrite or authorizes a draft.
    // Retain the last structured validation result, not any customer text.
    if (error instanceof AgentABrainError && error.code === 'BRAIN_INVALID_SCHEMA') {
      const path = error.detail?.split(':')[0] ?? ''
      terminalRejection = {
        ...rejection,
        rejections: [{
          code: 'PROPOSAL_SCHEMA_INVALID',
          subject: /^[a-z_]+(?:\.[a-z_]+)*$/iu.test(path) ? path.slice(0, 160) : 'proposal',
        }],
      }
    }
  }
  const invitedAfterRepair = fixedInvitation(true)
  if (invitedAfterRepair) return invitedAfterRepair
  const actionRejectedCandidate = pruneRejectedActionV1({
    initial,
    rejection,
    context: input.context,
    authorized_fact_ids: factIds,
  })
  if (actionRejectedCandidate !== null) {
    return {
      effective: actionRejectedCandidate,
      evidence: {
        rejection_codes: rejectedCodes(),
        repair_attempted: true, repaired: false, proposal_generation_calls: 2,
      },
      rejection: terminalRejection,
      action_rejection: initialActionRejection,
    }
  }
  if (mayDegradeToBackendBoundary(initial.proposal, rejection, input.context)) return degraded(true)
  const salvaged = salvageable(terminalRejection)
    ? salvage([...(lastRepaired ? [lastRepaired] : []), ...(salvageable(rejection) ? [initial] : [])]) : null
  if (salvaged) return salvaged
  input.observe?.({ kind: 'proposal_recovery_exhausted', boundary: 'recovery_exhausted',
    candidate_returned: candidateReturned,
    repair_failed_before_candidate: !candidateReturned && repairErrorCode !== null,
    ...(repairErrorCode !== null ? { error_code: repairErrorCode } : {}),
    rejection: terminalRejection })
  throw plannerlessRejectionError(terminalRejection)
}

/**
 * An action rejection is not a conversation rejection. After the single
 * model repair has failed, remove only the structured effect and revalidate
 * the exact model-authored remainder. Existing validation still rejects any
 * wording that falsely claims the effect happened.
 */
function pruneRejectedActionV1<T extends AgentAProposalEnvelopeV1>(input: {
  readonly initial: T
  readonly rejection: TurnRejectionV1
  readonly context: AgentAContextV1
  readonly authorized_fact_ids: readonly string[]
}): T | null {
  if (actionRejectionV1(input.initial.proposal, input.rejection, input.context) === null) return null
  // P:236: a failed repair never authorizes clause/sentence deletion.
  const source = input.initial
  // Removing the structured action cannot make an authored success claim
  // true. The response itself stays byte-for-byte model-owned; when it claims
  // an effect that did not happen, the whole proposal remains rejected and is
  // returned to Agent A for repair.
  if (claimsImmediatePaymentLinkDelivery(source.proposal)) return null
  if (hasUnbackedCallDispatchClaim(source.proposal, input.rejection, input.context)) return null
  const candidate = {
    ...source,
    proposal: {
      ...source.proposal,
      proposed_action: { type: 'none' as const },
    },
  } as T
  const candidateRejection = validatePlannerless({
    proposal: candidate.proposal,
    context: input.context,
    rejection_id: input.rejection.rejection_id,
    authorized_fact_ids: input.authorized_fact_ids,
  })
  return candidateRejection === null
    || hasOnlyNonBlockingGuidance(candidate.proposal, candidateRejection, input.context)
    ? candidate
    : null
}


export type PlannerlessAgentATurnProposalV2 = AgentATurnProposalV1
