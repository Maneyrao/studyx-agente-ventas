import { interpretsCall } from '../../../shared/conversation/call-availability'
import { claimsUnverifiedCallProgressV1 } from '../../../shared/conversation/call-progress-claim'
import { createTurnEvidenceJournal, isTurnEvidencePersistenceError } from '../../../../botpress-agent/src/lib/observability/turn-evidence'
import { commitDecisionWithRejectionReceiptV1, backendDecisionRejectionReason, backendDecisionRejectionSubjects, backendDecisionRejectionSentences } from '../../../../botpress-agent/src/lib/delivery/commit-decision-receipt'
import { removeEffectClaimBubblesV1, repairCourseMentionRolesV1, salvageFactClaimsV1, salvageProgramSendClaimsV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-claim-repair'
import { eligibleContactRequestFieldsV1 } from '../../../../botpress-agent/src/lib/conversation/contact-profile-request-policy'
import { rejectedProfileValuesInReplyV1 } from '../../../../botpress-agent/src/lib/conversation/contact-profile-receipt-claims'
import { bindRecoveryFeedbackV1 } from '../../../../botpress-agent/src/lib/conversation/recovery-feedback'
import { randomUUID } from 'node:crypto'
import { DecisionSchema, type ClaimedTurn, type CommitDecisionResponse, type Decision, type TurnDiagnosticsV1 } from '../../../../botpress-agent/src/schemas/contracts'
import { AGENT_A_PROMPT_VERSION, buildAgentASalesBridgeCompactInstructions, buildAgentASalesBridgeInstructions } from '../../../../botpress-agent/src/prompts/agent-a-sales-bridge'
import { StudyxHttpError } from '../../../../botpress-agent/src/utils/http-portable'
import { applyDecisionPolicy, classifyBrainFailureReason, constrainModelToAdvisory, suppress, technicalFallback, technicalContinuityFallback, paymentRequirementsQuestionDecision, paymentContactConfirmationQuestionDecision, modelUnavailableFallback, type ContinuityReasonCodeV1 } from '../../../../botpress-agent/src/utils/decision-policy'
import { routeCommercialTurn, withoutPrefabCommercialCopy } from '../../../../botpress-agent/src/utils/commercial-router'
import { generateGeminiDecision as generateGeminiUnobserved, MAX_GEMINI_DECISION_TIMEOUT_MS } from '../../../../botpress-agent/src/lib/decision/gemini-direct'
import { generateGroqDecision as generateGroqUnobserved } from '../../../../botpress-agent/src/lib/decision/groq-direct'
import { generateGroqConversationMoveV1, type ConversationInterpreterInputV1 } from '../../../../botpress-agent/src/lib/conversation/conversation-interpreter'
import { composeConversationNarrativeWithFallbackV1, lastAgentReplyV1 } from '../../../../botpress-agent/src/lib/conversation/conversation-composer'
import { bindCurrentCatalogResolutionToMoveV1, bindCurrentConversationalIntentToMoveV1, buildAgentAContextV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-context'
import { isLegacyConversationPipelineEligibleV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-routing'
import { DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL, claimsImmediateCallDispatchV1, generateDeepSeekAgentATurnProposalV1 as defaultGenerateDeepSeek, type GeneratedAgentATurnProposalV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-brain'
import { claimsImmediatePaymentLinkDeliveryV1 } from '../../../shared/conversation/payment-link-claim'
import { claimsProgramSendNowV1 } from '../../../shared/conversation/program-send-claim'
import { excludeCallDestinationFromProfileV1 } from '../../../shared/conversation/call-destination'
import { classifyAgentAAttemptFailure, isAgentAProviderFailure, runAgentADeepSeekAttemptV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-attempt'
import { resolveAgentAProposalV1 } from '../../../../botpress-agent/src/lib/conversation/resolve-agent-a-proposal'
import { diagnosticRejectionCodesV1, resolveAgentAPlannerlessProposalV2 } from '../../../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless'
import { preserveRuleTriggerEvidenceV1 } from '../../../../botpress-agent/src/lib/conversation/preserve-bonus-evidence'
import { bindCustomerCallInterpretationV1, captureCallRecoveryInterpretationV1, type CallRecoveryInterpretationV1, type CustomerCallInterpretationV1 } from '../../../../botpress-agent/src/lib/conversation/customer-call-interpretation'
import { authorizedPromotionActionsV1, continueAgentAAfterActionFeedbackV1, fencedAgentARequestV1, paymentReservationRejectionSubjectsV1, plannerlessActionFeedbackV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-action-feedback'
import { evaluateCallOfferTurnPolicyV1 } from '../../../../botpress-agent/src/lib/conversation/call-offer-turn-policy'
import { sendableProgramCodesV1 } from '../../../../botpress-agent/src/lib/conversation/agent-a-brain'
import { AgentATurnProposalV1Schema, type AgentATurnProposalV1 } from '../../../../botpress-agent/src/schemas/agent-a-brain'
import type { AgentATurnCommitV2 } from '../../../../botpress-agent/src/schemas/agent-turn-v2'
import type { TurnRejectionV1 } from '../../../../botpress-agent/src/schemas/turn-rejection'
import { type ConversationPipelineCommitV1 } from '../../../../botpress-agent/src/schemas/conversation-pipeline'
import { CONVERSATION_INTERPRETER_PROMPT_VERSION, buildConversationInterpreterInstructionsV1 } from '../../../../botpress-agent/src/prompts/conversation-interpreter-v1'
import { CONVERSATION_COMPOSER_PROMPT_VERSION } from '../../../../botpress-agent/src/prompts/conversation-composer-v2'
import { STUDYX_SALES_BEHAVIOR_VERSION } from '../../../../botpress-agent/src/prompts/studyx-sales-behavior-v1'
import { AGENT_A_BRAIN_PROMPT_VERSION } from '../../../../botpress-agent/src/prompts/agent-a-brain-v1'

const DECISION_MODELS = [
  'google-ai:gemini-3.6-flash',
  'google-ai:gemini-3.5-flash',
  'anthropic:claude-haiku-4-5-20251001',
] as const

/**
 * A second iteration is available only when the first generated value fails
 * the structured exit. Live eval evidence showed Gemini confusing the
 * `offer_call` permission token with the `call_offer` response type; the
 * correction iteration lets it repair that shape without exposing fallback.
 */
const DECISION_ITERATIONS = 2

const CALL_PROFILE_FIELDS_V1 = ['nombre', 'apellido', 'correo', 'telefono'] as const
type CallProfileFieldV1 = typeof CALL_PROFILE_FIELDS_V1[number]

function isCallProfileFieldV1(value: string): value is CallProfileFieldV1 {
  return (CALL_PROFILE_FIELDS_V1 as readonly string[]).includes(value)
}

/**
 * A call-specific operational fallback must keep the requested call durable
 * without materializing the rejected call effect. The next customer message
 * (contact data or availability) can then continue the same workflow.
 */
function callContinuityAgentTurnV2(decision: Decision): AgentATurnCommitV2 | null {
  if (decision.reason_code !== 'CALL_CONTACT_REQUIRED'
    && decision.reason_code !== 'CALL_PHONE_REQUIRED'
    && decision.reason_code !== 'CALL_AVAILABILITY_REQUIRED'
    && decision.reason_code !== 'CALL_ALREADY_ACTIVE') return null
  if (typeof decision.response !== 'string' || decision.response.trim() === '') return null

  const requestedFields = decision.missing_information.filter(isCallProfileFieldV1)
  return {
    schema_version: 2,
    conversation_only: true,
    proposal: {
      schema_version: 1,
      move: {
        schema_version: 1,
        move: 'request_call',
        secondary_moves: [],
        vetoes: [],
        confidence: 1,
      },
      response: { messages: [decision.response], call_offer: null },
      proposed_action: { type: 'none' },
      course_mentions: [],
      used_fact_ids: [],
      used_memory_ids: [],
      memory_candidates: [],
      profile_updates: [],
      profile_requests: requestedFields.length > 0
        ? [{ message_index: 0, fields: requestedFields, purpose: 'call', mode: 'collect' }]
        : [],
      repair_of: null,
    },
  }
}

function areaCode(value: string | null): string | null {
  if (!value) return null
  let output = ''
  let pendingSeparator = false
  for (const character of value.trim().toLocaleLowerCase('es').normalize('NFD')) {
    const code = character.codePointAt(0) ?? 0
    if (code >= 0x0300 && code <= 0x036f) continue
    const separator = character === ' ' || character === '\t' || character === '\n' || character === '\r'
    if (separator) {
      pendingSeparator = output.length > 0
      continue
    }
    if (pendingSeparator) output += '-'
    output += character
    pendingSeparator = false
  }
  return output || null
}

function normalizedVisibleText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLocaleLowerCase('es')
}

function mentionsProposedBonusOfferingV1(input: {
  readonly proposal: AgentATurnProposalV1
  readonly messages: readonly string[]
  readonly context: NonNullable<ReturnType<typeof buildAgentAContextV1>>
}): boolean {
  const action = input.proposal.proposed_action
  if (action.type !== 'offer_course_bonus') return false
  const bonusOffering = input.context.catalog.available_offerings.find((offering) => (
    offering.code === action.bonus_offering_code
  ))
  if (!bonusOffering) return false
  const identity = normalizedVisibleText(bonusOffering.display_name)
  return input.messages.some((message) => normalizedVisibleText(message).includes(identity))
}

function buildInterpreterInput(owned: ClaimedTurn): ConversationInterpreterInputV1 | null {
  const state = owned.conversation_state_v1
  if (!state) return null
  let lastAgentQuestion: string | null = null
  for (let index = owned.context.recent_turns.length - 1; index >= 0; index -= 1) {
    const turn = owned.context.recent_turns[index]
    if (turn.direction === 'outbound') {
      lastAgentQuestion = turn.content
      break
    }
  }
  const areas = new Map<string, string>()
  const offerings = (owned.catalog_index?.offerings ?? []).map((offering) => {
    const code = areaCode(offering.academy)
    if (code && offering.academy) areas.set(code, offering.academy)
    return {
      code: offering.code,
      display_name: offering.display_name,
      area_code: code,
      aliases: offering.aliases,
    }
  })
  return {
    batch_messages: owned.context.batch_messages.map((message) => ({
      id: message.id,
      text: message.content,
    })),
    last_agent_question: lastAgentQuestion,
    sales_context: state,
    catalog: {
      areas: [...areas].map(([code, display_name]) => ({ code, display_name })),
      offerings,
      payment_plans: (owned.business_context?.workspace.payment_options ?? []).map((option, index) => ({
        code: option.code,
        position: index + 1,
      })),
    },
  }
}

function pipelinePlaceholder(memoryCandidates: Decision['memory_candidates'] = []): Decision {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: 'El backend preparará la respuesta autorizada.',
    response_type: 'commercial_reply',
    confidence: 1,
    reason_code: 'CONVERSATION_PIPELINE_V1_PENDING_BACKEND',
    business_action: null,
    memory_candidates: memoryCandidates,
    missing_information: [],
    next_state: 'waiting_user',
    retrieval_used: null,
  }
}

function customerVisibleModelFallback(
  claimed: ClaimedTurn,
  reason?: Parameters<typeof modelUnavailableFallback>[1],
  reasonCode?: ContinuityReasonCodeV1,
): Decision {
  return modelUnavailableFallback(claimed, reason, reasonCode)
}

/**
 * The persisted reason of a continuity reply names its real cause. Only a
 * provider boundary failure is MODEL_UNAVAILABLE; a missing key/exit is a
 * configuration problem; everything else is a draft that exhausted validation.
 * The specific rejection stays in the turn diagnostics.
 */
/** The draft failed only on how it worded facts and at least one of them is the price: the authorized backend
 * price answer may replace it. Mismatches without a price one (logistics, bonus, prerequisites...) keep the
 * fact-free technical continuity. */
export function factWordingRejectedOnlyV1(failureCodes: readonly string[]): boolean {
  const mismatch = `${PLANNERLESS_REJECTION_PREFIX}FACT_VALUE_MISMATCH:`
  return failureCodes.length > 0
    && failureCodes.every((code) => code.startsWith(mismatch))
    && failureCodes.some((code) => code === `${mismatch}price`)
}

export interface AttemptDiagnosticsV1 { rejection_codes: Set<string>; rejection_subjects: Set<string>; failure_codes: Set<string> }
const DIAGNOSTIC_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u
/** Only machine codes and normalized subjects are collected; anything shaped like free text is dropped. */
export function collectAttemptDiagnosticsV1(target: AttemptDiagnosticsV1 | undefined, fields: Record<string, unknown>): void {
  if (!target) return
  const take = (value: unknown, into: Set<string>) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && DIAGNOSTIC_CODE.test(item) && into.size < 20) into.add(item)
    }
  }
  take(fields.rejection_codes, target.rejection_codes)
  take(fields.rejection_subjects, target.rejection_subjects)
  take(fields.failure_codes, target.failure_codes)
  take(fields.error_code, target.failure_codes)
}

/**
 * Fingerprint of a policy rejection: its codes and normalized subjects only (never model text), so two attempts that
 * hit the same deterministic refusal compare equal. A retry that cannot change the outcome is not scheduled.
 */
export function rejectionFingerprintV1(rejection: { rejections: ReadonlyArray<{ code: string; subject: string }> } | null | undefined): string | null {
  if (!rejection || rejection.rejections.length === 0) return null
  return [...new Set(rejection.rejections.map(item => `${item.code}:${item.subject.trim().toLowerCase()}`))].sort().join('|')
}

/** Everything the claim says is still missing for any action, so a retry or a reply asks only for that. */
function unmetRequirementsV1(owned: ClaimedTurn): string[] {
  return [...new Set((owned.action_requirements ?? []).filter(entry => !entry.ready).flatMap(entry => entry.missing))]
}

export function continuityReasonCodeV1(failureCodes: readonly string[]): ContinuityReasonCodeV1 {
  if (failureCodes.some((code) => /API_KEY_MISSING/u.test(code) || code === 'DECISION_EXIT_NOT_REACHED')) {
    return 'AGENT_A_CONFIGURATION_MISSING'
  }
  if (failureCodes.some((code) => isAgentAProviderFailure(classifyAgentAAttemptFailure(new Error(code))))) {
    return 'MODEL_UNAVAILABLE'
  }
  return 'AGENT_A_VALIDATION_EXHAUSTED'
}

/** P:17/236 and B:71: only a complete model-authored response may be reused.
 * Repairs happen before this recovery path. A rejected sentence or bubble
 * never authorizes the backend to choose a different part of the response.
 */
function completeConversationProposals(proposal: AgentATurnProposalV1): AgentATurnProposalV1[] {
  return [proposal]
}

function errorCode(error: unknown): string {
  if (error instanceof StudyxHttpError) return error.code
  if (
    error !== null
    && typeof error === 'object'
    && 'code' in error
    && typeof error.code === 'string'
    && error.code.startsWith('BRAIN_')
  ) return error.code.slice(0, 128)
  if (
    error instanceof Error
    && error.message.startsWith('PLANNERLESS_PROPOSAL_REJECTED:')
  ) return error.message.slice(0, 256)
  if (error instanceof Error && error.name) return error.name.slice(0, 128)
  return 'UNKNOWN_ERROR'
}

export function isConfirmedPreSubmissionBlock(code: string): boolean {
  return ['AUTOMATION_DISABLED', 'WHATSAPP_ROLLOUT_MODE_INVALID', 'WHATSAPP_CANARY_DISABLED',
    'WHATSAPP_CANARY_ALLOWLIST_INVALID', 'WHATSAPP_CANARY_PHONE_NOT_ALLOWED',
    'WHATSAPP_BOT_PHONE_ALLOWLIST_INVALID', 'WHATSAPP_BOT_PHONE_NOT_ALLOWED', 'COURSE_PROGRAM_CHANNEL_UNSUPPORTED'].includes(code)
}

const PLANNERLESS_REJECTION_PREFIX = 'PLANNERLESS_PROPOSAL_REJECTED:'

function attemptFailureDiagnosticCodes(input: {
  readonly stage: string
  readonly code: string
}): string[] {
  if (input.stage === 'policy' && input.code.startsWith(PLANNERLESS_REJECTION_PREFIX)) {
    const policyCodes = input.code
      .slice(PLANNERLESS_REJECTION_PREFIX.length)
      .split(',')
      .map((code) => code.trim())
      .filter((code) => /^[A-Z0-9_:.-]+$/iu.test(code))
      .map((code) => `${PLANNERLESS_REJECTION_PREFIX}${code}`.slice(0, 128))
      .slice(0, 8)
    if (policyCodes.length > 0) return policyCodes
  }

  const diagnosticCode = input.code.split(':', 1)[0]!.slice(0, 128)
  return /^[A-Z0-9_.-]+$/u.test(diagnosticCode)
    ? [diagnosticCode]
    : ['UNKNOWN_ERROR']
}

/**
 * Live 2026-11-10: a rejected payment-link request (the link action or a
 * course/plan resolution failure on a link request) is never an unreadable
 * turn. The caller retries the whole turn instead of the generic fallback.
 */
function rejectionConcernsPaymentLinkV1(
  rejection: TurnRejectionV1 | null,
  proposals: ReadonlyArray<AgentATurnProposalV1>,
): boolean {
  if (rejection === null) return false
  const linkProposal = proposals.some((proposal) => (proposal.proposed_action.type === 'send_payment_link' || proposal.proposed_action.type === 'send_zelle_instructions')
    || proposal.move.move === 'request_payment_link'
    || proposal.move.secondary_moves.includes('request_payment_link'))
  return rejection.rejections.some((reason) => reason.subject === 'send_payment_link'
    || (linkProposal && (reason.code === 'PLAN_NOT_SELECTED' || reason.code === 'COURSE_NOT_RESOLVED')))
}

function backendCommitTurnRejectionV1(input: {
  readonly error: unknown
  readonly proposal: AgentATurnProposalV1
  readonly context: NonNullable<ReturnType<typeof buildAgentAContextV1>>
  readonly rejectionId: string
}): TurnRejectionV1 | null {
  const reason = backendDecisionRejectionReason(input.error)
  if (reason === null) return null

  const actionSubject = input.proposal.proposed_action.type === 'none'
    ? 'backend_action'
    : input.proposal.proposed_action.type
  const factSubject = input.proposal.used_fact_ids[0] ?? 'backend_fact'
  const requirements = input.context.capabilities.required_contact_fields
  const callRequest = input.proposal.proposed_action.type === 'request_call_now'
    || input.proposal.move.move === 'request_call'
  const paymentRequest = (input.proposal.proposed_action.type === 'send_payment_link' || input.proposal.proposed_action.type === 'send_zelle_instructions')
    || input.proposal.proposed_action.type === 'send_test_payment_link'
    || input.proposal.move.move === 'request_payment_link'
  const relevantMissing = callRequest
    ? requirements?.call
    : paymentRequest
      ? requirements?.payment
      : requirements?.identity
  const missingInformation = relevantMissing ?? input.context.capabilities.intake_missing ?? []
  const missingSubject = missingInformation[0] ?? 'contact_details'
  const detailedSubjects = backendDecisionRejectionSubjects(input.error)
  const mapped: Array<TurnRejectionV1['rejections'][number]> = []
  const push = (code: TurnRejectionV1['rejections'][number]['code'], subject: string) => {
    if (!mapped.some((entry) => entry.code === code && entry.subject === subject)) {
      mapped.push({ code, subject })
    }
  }

  if (reason.startsWith('AGENT_TURN_V2_REJECTED:')) {
    for (const backendCode of reason.slice('AGENT_TURN_V2_REJECTED:'.length).split(',')) {
      switch (backendCode.trim()) {
        case 'FACT_NOT_AUTHORIZED': push('FACT_NOT_AUTHORIZED', factSubject); break
        case 'COMMERCIAL_TRUTH_VIOLATION': {
          if (detailedSubjects.length === 0) push('FACT_VALUE_MISMATCH', 'backend_commercial_fact')
          else detailedSubjects.forEach(subject => push('FACT_VALUE_MISMATCH', subject))
          break
        }
        case 'UNSUPPORTED_STATE_ASSERTION': {
          if (detailedSubjects.length === 0) push('UNSUPPORTED_OPERATIONAL_CLAIM', 'backend_state')
          else detailedSubjects.forEach((subject) => push('UNSUPPORTED_OPERATIONAL_CLAIM', subject))
          break
        }
        case 'ACTION_NOT_AUTHORIZED': {
          if (detailedSubjects.includes('call_consent_revoked')) {
            push('ACTION_NOT_AUTHORIZED', 'request_call_now')
            push('ACTION_NOT_AUTHORIZED', 'call_consent_revoked')
          } else if (detailedSubjects.includes('chat_followup_not_confirmed')) {
            push('ACTION_NOT_AUTHORIZED', 'chat_followup_not_confirmed')
          } else if (detailedSubjects.some(subject => subject.startsWith('program_send_not_executed'))) {
            // not_proposed: the material exists and was not sent; the repair may propose it.
            if (detailedSubjects.includes('send_course_program')) push('ACTION_NOT_AUTHORIZED', 'send_course_program')
            detailedSubjects.filter(subject => subject.startsWith('program_send_not_executed'))
              .forEach(subject => push('ACTION_NOT_AUTHORIZED', subject))
          } else push('ACTION_NOT_AUTHORIZED', actionSubject)
          break
        }
        case 'MISSING_INTAKE': push('MISSING_INTAKE', missingSubject); break
        case 'CALL_OFFER_NOT_AUTHORIZED': push('CALL_BUDGET_EXHAUSTED', 'call_offer'); break
        case 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID': push('CALL_OFFER_MESSAGE_BOUNDARY_INVALID', 'call_offer'); break
        case 'COURSE_NOT_RESOLVED': push('COURSE_NOT_RESOLVED', 'course_reference'); break
        case 'COURSE_ROLE_UNDECLARED': {
          if (detailedSubjects.length === 0) push('COURSE_ROLE_UNDECLARED', 'course_mentions')
          else detailedSubjects.forEach(subject => push('COURSE_ROLE_UNDECLARED', subject))
          break
        }
        case 'CHANNEL_PREFERENCE_NOT_SUPPORTED': push('CHANNEL_PREFERENCE_NOT_SUPPORTED', 'channel_preference'); break
      }
    }
  } else if (['PAYMENT_PLAN_MISMATCH', 'PAYMENT_OFFERING_REQUIRED', 'OFFERING_MISMATCH', 'OFFERING_NOT_FOUND'].includes(reason)) {
    push('ACTION_NOT_AUTHORIZED', 'send_payment_link')
    if (reason !== 'PAYMENT_PLAN_MISMATCH') push('COURSE_NOT_RESOLVED', 'course_reference')
  } else if (paymentReservationRejectionSubjectsV1(reason) !== null) {
    // Incident B (2026-11-10): a reservation failure is a rejected effect, not
    // an unreadable turn. The receipt carries the real code, removes the
    // payment link from the authorized actions (no identical retry) and lets
    // Agent A keep the understood plan through the fenced repair or the floor.
    paymentReservationRejectionSubjectsV1(reason)!.forEach(subject => push('ACTION_NOT_AUTHORIZED', subject))
  } else if (reason === 'CALL_PHONE_CONFIRMATION_PENDING') {
    // The last reply proposed another number: confirm it before any call.
    push('ACTION_NOT_AUTHORIZED', 'request_call_now')
    push('ACTION_NOT_AUTHORIZED', 'phone_confirmation_pending')
  } else if (reason === 'CALL_PHONE_INVALID') {
    push('MISSING_INTAKE', 'telefono')
  } else if (reason.startsWith('ZELLE_')) {
    push('ACTION_NOT_AUTHORIZED', 'send_zelle_instructions')
    push('ACTION_NOT_AUTHORIZED', reason.toLowerCase())
  } else if (reason === 'PAYMENT_CONTACT_CONFIRMATION_REQUIRED') {
    // Contact data written in this very turn needs its own later confirmation: the link is not authorized yet.
    push('ACTION_NOT_AUTHORIZED', 'send_payment_link')
    push('ACTION_NOT_AUTHORIZED', 'payment_contact_confirmation_required')
  } else if (reason === 'PAYMENT_CONTACT_REQUIRED') {
    // Link without a customer-written email (owner 2026-12-15): ask for it in this chat.
    push('MISSING_INTAKE', missingSubject)
  } else if (reason.startsWith('CALL_') || reason === 'ACTIVE_CALL_IN_PROGRESS') {
    push('ACTION_NOT_AUTHORIZED', 'request_call_now')
  }
  if (mapped.length === 0) return null

  const factIds = [
    ...(input.context.catalog.selected_offering?.facts.map((fact) => fact.id) ?? []),
    ...input.context.catalog.available_offerings.map((offering) => offering.fact_id),
    ...input.context.catalog.areas.map((area) => area.fact_id),
    ...input.context.catalog.candidate_offerings.flatMap(offering => [offering.fact_id,
      ...(offering.facts?.map(fact => fact.id) ?? [])]),
    ...input.context.catalog.payment_plans.map((plan) => plan.fact_id),
    ...(input.context.catalog.test_payment_options?.map((option) => option.fact_id) ?? []),
  ]
  const actions = authorizedPromotionActionsV1(input.context)
  const promotionAcceptancePending = input.context.capabilities.course_bonus?.may_accept_offer === true
  if (input.context.capabilities.may_send_payment_link && !promotionAcceptancePending) {
    actions.push('send_payment_link')
  }
  if (input.context.capabilities.may_send_zelle_instructions && !reason.startsWith('ZELLE_')) actions.push('send_zelle_instructions')
  if (reason.startsWith('ZELLE_')) {
    const stripe = actions.indexOf('send_payment_link'); if (stripe >= 0) actions.splice(stripe, 1)
  }
  if ((input.context.catalog.test_payment_options?.length ?? 0) > 0) actions.push('send_test_payment_link')
  if (sendableProgramCodesV1(input.context).length > 0) actions.push('send_course_program')
  if (input.context.capabilities.may_request_call_now || interpretsCall(input.context.capabilities.call_execution?.next_step)) actions.push('request_call_now')
  const ladderPending = detailedSubjects.includes('direct_bonus:ladder_step_pending')
  const rejectedActions = new Set(mapped.flatMap((reason) => (
    reason.code === 'ACTION_NOT_AUTHORIZED' ? [reason.subject] : []
  )))

  return {
    schema_version: 1,
    rejection_id: input.rejectionId,
    attempt: 1,
    rejections: mapped,
    authorized_alternatives: {
      fact_ids: [...new Set(factIds)],
      // The durable backend receipt outranks the claim snapshot. Never feed
      // the exact rejected effect back as authorized merely because an older
      // local capability still allowed it.
      actions: actions.filter((action) => !rejectedActions.has(action)
        && !(ladderPending && action === 'offer_course_bonus')),
      missing_information: [...new Set([...missingInformation,
        ...detailedSubjects.filter(subject => subject.startsWith('bonus_ladder:'))])],
    },
  }
}

import { ContactProfileReceiptSchema } from './turn-profile-receipt'
import type { RecoveryFeedbackV1 } from '../../../../botpress-agent/src/lib/conversation/recovery-feedback'
import type { ConversationPlanResponseV1, ConversationMoveV1 } from '../../../../botpress-agent/src/schemas/conversation-pipeline'
import type { ContactProfileUpdateV1 } from '@/shared/conversation/contact-profile-contract'
import type { z } from '@bpinternal/zui'
import type { CommitDecisionInputSchema } from '../../../../botpress-agent/src/schemas/contracts'

type TurnCommitRequest = z.infer<typeof CommitDecisionInputSchema> & { batch_id: string; claim_token: string }
type ActionPort<Input, Output> = { execute(args: { client: unknown; input: Input }): Promise<Output> }
type ManagedExit = unknown
type ManagedResult = { is(exit: ManagedExit): boolean; output: unknown; iterations?: readonly unknown[] }


/** Durable steps and channel effects stay with the adapter; this is the existing turn motor. */
export interface AgentATurnPorts {
  owned: ClaimedTurn
  input: { trace_id: string; recovery_feedback?: RecoveryFeedbackV1 | null; botpress_conversation_id?: string }
  state: { phase: string; errorCode: string | null }
  configuration: { automationEnabled: boolean; agentAAdvisorName?: string; agentAPlannerlessV2Enabled?: boolean;
    agentAAgentLoopV3KillSwitch?: boolean; agentABrainDeepSeekModel?: string; agentACommercialPlanningEnabled?: boolean;
    decisionProvider?: string; geminiDecisionModel?: string; groqDecisionModel?: string; requestTimeoutMs: number }
  secrets: { DEEPSEEK_API_KEY?: string; GEMINI_API_KEY?: string; GROQ_API_KEY?: string }
  step: { <T>(name: string, run: () => Promise<T>, options?: { maxAttempts?: number }): Promise<T>; sleep(name: string, ms: number): Promise<void> }
  journal: ReturnType<typeof createTurnEvidenceJournal>
  timings: Record<string, number>
  occurredAtMs: number
  signal: AbortSignal
  client: unknown
  workflow: { id: string }
  execute: (input: { instructions: string; exits: ManagedExit[]; temperature: number; model: string | string[];
    reasoningEffort: 'none'; iterations: number; signal: AbortSignal }) => Promise<ManagedResult>
  DecisionExit: ManagedExit
  ComposerExit: ManagedExit
  commitDecisionUnobserved: ActionPort<TurnCommitRequest, CommitDecisionResponse>
  captureContactProfile: ActionPort<{ trace_id: string; turn_id: string; batch_id: string; claim_token: string;
    expected_version: number; updates: ContactProfileUpdateV1[]; confirmed_phone?: string }, unknown>
  planConversation: ActionPort<{ turn_id: string; trace_id: string; move: ConversationMoveV1 }, ConversationPlanResponseV1>
  scheduleTurnRecovery: ActionPort<{ batch_id: string; claim_token: string; trace_id: string; reason_code: string }, {
    outcome: 'scheduled' | 'exhausted' | 'superseded' | 'not_owner' | 'already_decided'; attempt: number; delay_ms: number }>
  getOrCreateEvidenceWorkflow: (client: unknown, input: Record<string, unknown>) => Promise<unknown>
  persistRecoveryFeedback?: (feedback: RecoveryFeedbackV1) => Promise<void>
  /** Optional collector of the codes this attempt rejected or failed with; persisted best-effort by the transport. */
  attemptDiagnostics?: AttemptDiagnosticsV1
  /** Direct transport: a scheduled recovery is resumed by the durable job's next drain, so the function never sleeps for it. */
  deferRecoveryToQueue?: boolean
  generateDeepSeek?: typeof defaultGenerateDeepSeek
  emitTimings: () => void
  log?: (event: string, fields: Record<string, unknown>) => void
}
/** Transport freshness failures terminate this draft; they never authorize a conversational repair. */
function supersededTurn(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const stale = new Set(['WHATSAPP_NEWER_INBOUND', 'WHATSAPP_ROUTE_NOT_OWNER'])
  return stale.has(error.message) || ('code' in error && stale.has(String(error.code)))
    || stale.has(backendDecisionRejectionReason(error) ?? '')
}
export async function runAgentATurn(ports: AgentATurnPorts) {
  const { owned: claimed, input, state, configuration, secrets, step, journal, timings, occurredAtMs,
    signal, client, workflow, execute, DecisionExit, ComposerExit, commitDecisionUnobserved,
    captureContactProfile, planConversation, scheduleTurnRecovery, getOrCreateEvidenceWorkflow, emitTimings } = ports
  const owned: ClaimedTurn = configuration.agentAAgentLoopV3KillSwitch === true
    ? { ...claimed, features: { conversation_pipeline_v1_enabled:
        claimed.features?.conversation_pipeline_v1_enabled ?? false, ...claimed.features, agent_loop_v3_mode: 'off' } }
    : claimed
  const emitLog = ports.log ?? ((event: string, fields: Record<string, unknown>) => console.info(JSON.stringify({ event, ...fields })))
  // Every structured event of this attempt also feeds the attempt-diagnostics collector (codes only, never text).
  const safeLog = (event: string, fields: Record<string, unknown>) => {
    collectAttemptDiagnosticsV1(ports.attemptDiagnostics, fields)
    emitLog(event, fields)
  }
  const generateDeepSeekUnobserved = ports.generateDeepSeek ?? defaultGenerateDeepSeek
    const generateDeepSeekAgentATurnProposalV1: typeof generateDeepSeekUnobserved = args => journal.generate(
      observe => generateDeepSeekUnobserved({ ...args, observe }),
      { rejection: args.context.turn_rejection ?? null, conversation_only: args.conversation_only === true },
    )
    const generateGeminiDecision: typeof generateGeminiUnobserved = args => journal.generate(
      observe => generateGeminiUnobserved({ ...args, observe }), { route: 'legacy_gemini' },
    )
    const generateGroqDecision: typeof generateGroqUnobserved = args => journal.generate(
      observe => generateGroqUnobserved({ ...args, observe }), { route: 'legacy_groq' },
    )
    let supportIssueEvidence: AgentATurnProposalV1['support_issue'] = null
    const commitDecision = { execute: async (args: Parameters<typeof commitDecisionUnobserved.execute>[0]) => {
      // Every plannerless proposal crosses this same final boundary, including
      // backend repairs, final continuations and recovered conversation floors.
      // An already consumed rewrite permits fixed copy only, not a generation.
      const request = args as Parameters<typeof commitDecisionUnobserved.execute>[0] & { input: { agent_turn_v2?: AgentATurnCommitV2 | null;
        model: { provider: GeneratedAgentATurnProposalV1['provider'] | 'botpress'; model: string }; [key: string]: unknown };
        [key: string]: unknown }
      let candidate = request.input.agent_turn_v2
      // Rewrites repair the reply/effect, not the customer's quoted problem. Carry the
      // original declaration through this turn; the backend revalidates it each time.
      if (candidate?.proposal.support_issue && supportIssueEvidence == null) supportIssueEvidence = candidate.proposal.support_issue
      if (candidate && supportIssueEvidence && !candidate.proposal.support_issue) {
        candidate = { ...candidate, proposal: { ...candidate.proposal, support_issue: supportIssueEvidence } }
        args = { ...request, input: { ...request.input, agent_turn_v2: candidate } }
      }
      if (plannerlessV2Enabled && agentABrainContext && candidate && request.input.model.provider !== 'botpress') {
        const receiptForbidsBonus = latestRejection != null
          && !latestRejection.authorized_alternatives.actions.includes('offer_course_bonus')
        const finalContext = { ...agentABrainContext,
          ...(latestRejection ? { turn_rejection: latestRejection } : {}),
          capabilities: { ...agentABrainContext.capabilities,
            ...(candidate.operational_continuity === 'call_consent_revoked'
              || latestRejection?.rejections.some(reason => reason.code === 'CALL_BUDGET_EXHAUSTED' || reason.subject === 'call_consent_revoked')
              ? { may_offer_call: false } : {}),
            ...(agentABrainContext.capabilities.course_bonus ? { course_bonus: {
              ...agentABrainContext.capabilities.course_bonus,
              ...(candidate.conversation_only || receiptForbidsBonus ? { enabled: false, may_offer_bonus: false, rule_bonus: null } : {}),
            } } : {}),
          },
        }
        const boundProposal = customerCallInterpretation && candidate.operational_continuity !== 'call_consent_revoked'
          ? bindCustomerCallInterpretationV1(customerCallInterpretation, candidate.proposal, finalContext) : candidate.proposal
        if (boundProposal !== candidate.proposal) {
          candidate = { ...candidate, proposal: boundProposal }
          agentTurnV2Commit = candidate
          pipelineMemoryCandidates = boundProposal.memory_candidates
          args = { ...request, input: { ...request.input, agent_turn_v2: candidate } }
        }
      }
      const wire = (args as { input: Record<string, unknown> }).input
      // Internal reasoning is evidence only: it is recorded here and never
      // reaches the customer, the backend decision or any rule.
      const committedReasoning = (wire.agent_turn_v2 as { proposal?: { turn_reasoning?: unknown } } | null | undefined)
        ?.proposal?.turn_reasoning
      if (committedReasoning !== undefined) journal.capture({ kind: 'turn_reasoning', turn_reasoning: committedReasoning })
      journal.capture({ kind: 'commit_proposed', proposal: wire.agent_turn_v2 ?? null,
        fallback_decision: wire.decision, model: wire.model })
      await journal.flush()
      try {
        const receipt = await commitDecisionUnobserved.execute(args)
        journal.capture({ kind: 'commit_receipt', receipt })
        await journal.flush()
        return receipt
      } catch (error) {
        if (supersededTurn(error)) throw error
        if (isTurnEvidencePersistenceError(error)) throw error
        journal.capture({ kind: 'backend_rejection', code: errorCode(error),
          reason: backendDecisionRejectionReason(error), subjects: backendDecisionRejectionSubjects(error) })
        await journal.flush()
        throw error
      }
    } }
    const agentABrainContext = buildAgentAContextV1(
      owned,
      typeof configuration.agentAAdvisorName === 'string' ? configuration.agentAAdvisorName : null,
    )
    const resumedRejection = agentABrainContext ? bindRecoveryFeedbackV1({
      feedback: input.recovery_feedback, batch_id: owned.batch.id,
      conversation_id: owned.batch.conversation_id, turn_id: owned.turn_id, context: agentABrainContext,
    }) : null
    const resumedEffectsAllowed = resumedRejection?.authorized_alternatives.actions
      .some((action) => action !== 'none') === true
    let latestRejection: TurnRejectionV1 | null = resumedRejection
    if (agentABrainContext && resumedRejection) agentABrainContext.turn_rejection = resumedRejection
    if (agentABrainContext) {
      safeLog('studyx.turn.agent_a_context_built', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        context_recent_turn_count: agentABrainContext.turn.recent_turns.length,
        context_memory_count: agentABrainContext.customer.memories.length,
        // Sin identidad resuelta el prompt canónico viaja con
        // `{{NOMBRE_ASESOR}}` sin sustituir, y la regla de no imprimir un
        // placeholder hace que el modelo se saltee la apertura entera. El
        // agujero es de configuración (`agentAAdvisorName`), así que tiene que
        // verse en el log en vez de manifestarse como un saludo ausente.
        identity_resolved: agentABrainContext.identity !== null,
        obligations_owed: agentABrainContext.obligations?.owes ?? [],
      })
    }

    // One pure router owns capability precedence for both this workflow and
    // the local evaluator. It chooses a deterministic decision, suppression,
    // or one model request; it never applies the final policy itself.
    const commercialRoute = withoutPrefabCommercialCopy(routeCommercialTurn({
      automationEnabled: configuration.automationEnabled,
      claimed: owned,
    }))
    const authorizedOfferingCode = commercialRoute.kind === 'deterministic'
      ? commercialRoute.authorizedOfferingCode ?? owned.sales_context.offering_code
      : owned.sales_context.offering_code
    const authorizedPaymentPlan = commercialRoute.kind === 'deterministic'
      ? commercialRoute.authorizedPaymentPlan ?? null
      : null
    safeLog('studyx.turn.commercial_route', {
      trace_id: input.trace_id,
      turn_id: owned.turn_id,
      route_kind: commercialRoute.kind,
      route_origin: commercialRoute.origin,
      route_reason: commercialRoute.reason,
    })

    let pipelineCommit: ConversationPipelineCommitV1 | null = null
    let agentTurnV2Commit: AgentATurnCommitV2 | null = null
    let pipelineFailureDecision: Decision | null = null
    let pipelineDecisionProvider: 'botpress' | 'google-ai-direct' | 'groq-direct' | 'openai-direct' | 'deepseek-direct' = 'botpress'
    let pipelineDecisionModel = 'conversation-pipeline-v1'
    let pipelinePromptVersion = `${CONVERSATION_INTERPRETER_PROMPT_VERSION}+${CONVERSATION_COMPOSER_PROMPT_VERSION}+${STUDYX_SALES_BEHAVIOR_VERSION}`
    let pipelineMemoryCandidates: Decision['memory_candidates'] = []
    let callRecoveryInterpretation: CallRecoveryInterpretationV1 | undefined
    let customerCallInterpretation: CustomerCallInterpretationV1 | undefined
    // Operational signal (alert on this event): the LLM provider is down or refusing (e.g. HTTP 402 billing).
    const signalProviderUnavailable = (failureCodes: readonly string[]) => safeLog('studyx.turn.llm_provider_unavailable', {
      level: 'error', ops_alert: true, trace_id: input.trace_id, turn_id: owned.turn_id,
      provider_billing: failureCodes.some(code => /HTTP_402/u.test(code)),
      failure_codes: failureCodes.slice(0, 5).map(code => code.slice(0, 80)),
    })
    const turnContinuityFallback = (failureCodes: readonly string[]) => {
      const continuityReason = continuityReasonCodeV1(failureCodes)
      if (continuityReason === 'MODEL_UNAVAILABLE') signalProviderUnavailable(failureCodes)
      return technicalContinuityFallback(owned,
        latestRejection?.rejections.some(reason => reason.subject === 'call_consent_revoked')
          ? undefined : callRecoveryInterpretation,
        continuityReason,
        factWordingRejectedOnlyV1(failureCodes))
    }
    const precommitModelAuthoredCandidates: GeneratedAgentATurnProposalV1[] = []
    let turnDiagnostics: TurnDiagnosticsV1 | null = null
    let agentAGenerationAttempts: 0 | 1 | 2 | 3 = 0
    let physicalAgentARequests = 0
    let agentAConversationOnly = resumedRejection !== null && !resumedEffectsAllowed
    const accountAgentAProviderRequest = () => {
      if (physicalAgentARequests >= 3) {
        throw new Error('PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:generation_budget')
      }
      physicalAgentARequests += 1
      agentAGenerationAttempts = Math.max(agentAGenerationAttempts, physicalAgentARequests) as 1 | 2 | 3
    }
    const accountAgentAPrecommitRepairRequest = () => {
      // Keep the third and final physical request available for the
      // authoritative backend receipt. An internal JSON/schema retry must not
      // consume the only request that can correct a durable business-rule
      // rejection and leave the customer without a reply.
      if (physicalAgentARequests >= 2) {
        safeLog('studyx.turn.agent_a_precommit_repair_budget_reserved', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          physical_agent_a_requests: physicalAgentARequests,
          repair_budget_version: 'backend-reserve-v1',
        })
        throw new Error('PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:backend_repair_reserved')
      }
      accountAgentAProviderRequest()
    }
    let agentAContinuationFailure: unknown = null
    let callOfferAudit: {
      readonly call_offer_count_before: 0 | 1 | 2
      readonly call_offer_count_after: 0 | 1 | 2
      readonly offered_call: boolean
      readonly reason: string
      readonly call_accepted: boolean
      readonly call_rejected: boolean
      readonly chat_preference: boolean
    } | null = null
    const brainAuthoritative = owned.features?.agent_a_brain_v1_enabled === true
    const brainShadow = owned.features?.agent_a_brain_v1_shadow === true
    const plannerlessV2Enabled = configuration.agentAPlannerlessV2Enabled === true
    // Plannerless always returns a structured rejection to Agent A once and
    // lets Agent A rewrite its own response. Keeping this behind the legacy
    // rollout flag made a valid DeepSeek turn become MODEL_UNAVAILABLE when
    // the flag was omitted in production. The backend still authorizes facts
    // and effects; it never rewrites the customer's reply.
    const repairEnabled = plannerlessV2Enabled
      || owned.features?.agent_a_repair_enabled === true
    const conversationalBaseEligible = configuration.automationEnabled
      && owned.policy.may_respond
      && commercialRoute.origin !== 'inbound_auto_reply'
      && (owned.policy.allowed_response_types.includes('commercial_reply')
        || (brainAuthoritative && owned.policy.allowed_response_types.includes('social_reply')))
    const legacyPipelineEligible = isLegacyConversationPipelineEligibleV1({
      conversationalBaseEligible,
      conversationPipelineEnabled: owned.features?.conversation_pipeline_v1_enabled === true,
      singleRoute: owned.features?.agent_a_single_route === true,
    })
    const deterministicCallHandoff = commercialRoute.kind === 'deterministic'
      && commercialRoute.origin === 'call_handoff'
    const brainEligible = conversationalBaseEligible
      && (brainAuthoritative || brainShadow)
      && (owned.deterministic_route === null || brainAuthoritative)
      && !(deterministicCallHandoff && !brainAuthoritative)
      && agentABrainContext !== null

    if (agentABrainContext !== null) {
      const policy = evaluateCallOfferTurnPolicyV1({ context: agentABrainContext })
      const count = agentABrainContext.commercial_state.call_offer_count
      callOfferAudit = {
        call_offer_count_before: count,
        call_offer_count_after: count,
        offered_call: false,
        reason: policy.reason,
        call_accepted: policy.customer_signal === 'acceptance',
        call_rejected: policy.customer_signal === 'rejection',
        chat_preference: policy.customer_signal === 'chat_preference',
      }
    }

    let generatedCallEvidence = false
    const assertCallNarrative = (proposal: AgentATurnProposalV1) => {
      if (claimsUnverifiedCallProgressV1([
        ...proposal.response.messages, proposal.response.call_offer ?? '',
      ].join('\n'), agentABrainContext?.commercial_state.active_call?.status)) {
        throw new Error('PLANNERLESS_PROPOSAL_REJECTED:UNSUPPORTED_OPERATIONAL_CLAIM:call_in_progress')
      }
    }

    let profileCapturePhase = 0
    // Data commits independently of prose and business effects. Every parsed
    // generation, including a repair, must pass here before it can be used.
    const persistProfileProposal = async (proposal: AgentATurnProposalV1, rejection?: TurnRejectionV1) => {
      if (!plannerlessV2Enabled || brainShadow || !owned.contact_profile || !agentABrainContext) return
      const callDestination = proposal.call_destination
      // A one-call destination is not a profile correction. Even if the
      // model redundantly emits both shapes, only the call effect keeps it.
      const { updates, confirmedPhone } = excludeCallDestinationFromProfileV1({
        destination: callDestination ?? undefined,
        updates: proposal.profile_updates ?? [],
        confirmedPhone: proposal.confirmed_phone,
      })
      if (updates.length > 0 || confirmedPhone
        || owned.call_intake_readiness?.payment_requirements?.some(item => item.reason === 'reconfirmation_required')) {
        const expectedVersion = owned.contact_profile.version
        const phase = profileCapturePhase++
        const receipt = ContactProfileReceiptSchema.parse(await step(
          `capture-agent-a-contact-profile-${phase}`,
          () => captureContactProfile.execute({ client, input: {
            trace_id: input.trace_id, turn_id: owned.turn_id, batch_id: owned.batch.id,
            claim_token: owned.batch.claim_token, expected_version: expectedVersion, updates,
            ...(confirmedPhone ? { confirmed_phone: confirmedPhone } : {}),
          } }), { maxAttempts: 1 },
        ))
        const currentProfile = receipt.contact_profile_snapshot
        const currentValues = currentProfile?.values ?? receipt.values
        const currentVersion = currentProfile?.version ?? receipt.version
        owned.contact_intake = currentValues
        const paymentRequirements = currentProfile?.call_intake_readiness?.payment_requirements
        owned.contact_intake_missing = (['nombre', 'apellido', 'correo', 'telefono'] as const)
          .filter(field => currentValues[field] === null
            || (paymentRequirements ?? []).some(item => item.field === field))
        owned.call_intake_readiness = currentProfile?.call_intake_readiness
          ? {
              status: currentProfile.call_intake_readiness.status,
              requirements: currentProfile.call_intake_readiness.requirements,
              ...(paymentRequirements ? { payment_requirements: paymentRequirements } : {}),
            }
          : { status: 'unknown', requirements: [] }
        owned.contact.name = currentValues.nombre
          ? [currentValues.nombre, currentValues.apellido].filter(Boolean).join(' ') : null
        // Refused values stay visible to the validator for the rest of this
        // turn (repairs, continuation, floor): a reply cannot present them as
        // recorded. Accumulated per turn, never persisted.
        const refused = receipt.rejections.flatMap(rejection => {
          const proposed = rejection.field === 'telefono' && rejection.code === 'PHONE_CONFIRMATION_NOT_AUTHORIZED'
            ? confirmedPhone
            : updates.find(update => update.field === rejection.field)?.value
          return typeof proposed === 'string' && proposed.trim()
            ? [{ field: rejection.field, value: proposed.trim().slice(0, 320), code: rejection.code.slice(0, 64) }] : []
        })
        // A field accepted later in the turn (e.g. the repair's E.164 form)
        // retires its refused entries: the canonical value now speaks.
        const rejectedUpdates = [...(owned.contact_profile.rejected_updates ?? []), ...refused]
          .filter(item => !receipt.accepted_fields.includes(item.field))
          .filter((item, index, all) => all.findIndex(other => other.field === item.field && other.value === item.value) === index)
          .slice(-8)
        owned.contact_profile = { ...owned.contact_profile, version: currentVersion,
          ...(rejectedUpdates.length ? { rejected_updates: rejectedUpdates } : {}),
          pending_requests: owned.contact_profile.pending_requests.flatMap(request => {
            const fields = request.mode === 'clarify' ? request.fields.filter(field => !receipt.accepted_fields.includes(field))
              : request.fields.filter(field => currentValues[field] === null)
            return fields.length ? [{ ...request, fields }] : []
          }) }
        const refreshed = buildAgentAContextV1(owned,
          typeof configuration.agentAAdvisorName === 'string' ? configuration.agentAAdvisorName : null)
        if (refreshed) Object.assign(agentABrainContext, refreshed)
        safeLog('studyx.turn.contact_profile_persisted', { trace_id: input.trace_id,
          turn_id: owned.turn_id, version: currentVersion, accepted_fields: receipt.accepted_fields,
          rejection_codes: receipt.rejections.map(item => item.code) })
        // A profile receipt is deliberately field-granular. Accepted
        // observations are already durable and rejected observations remain
        // unconfirmed facts in the refreshed context. They must not invalidate
        // Agent A's safe prose or an independently authorized effect. The
        // action resolver below still gates calls and payments against the
        // refreshed canonical intake, so an invalid missing field cannot open
        // an effect by being ignored here.
      }
      const repeated = (proposal.profile_requests ?? []).flatMap(request => {
        const eligible = eligibleContactRequestFieldsV1({ values: owned.contact_intake,
          mode: request.mode, rejection,
          collectable_confirmed_fields: request.purpose === 'call'
            ? (agentABrainContext.capabilities.call_contact_requirements ?? [])
              .filter(({ reason }) => reason === 'written_whatsapp_confirmation_required')
              .map(({ field }) => field)
            : [] })
        return request.fields.filter(field => !eligible.includes(field))
      })
      if (repeated.length) {
        // La ficha canónica ya impide que esta pregunta altere datos o abra
        // efectos. Bloquear además la prosa dejaba al cliente en silencio por
        // una imperfección conversacional que Agent A debe poder corregir en
        // el turno siguiente.
        safeLog('studyx.turn.contact_profile_request_redundant', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          fields: [...new Set(repeated)],
        })
      }
    }

    if (brainEligible) {
      try {
        const deepSeekApiKey = secrets.DEEPSEEK_API_KEY
        if (typeof deepSeekApiKey !== 'string' || deepSeekApiKey.length === 0) {
          throw new StudyxHttpError('DEEPSEEK_API_KEY_MISSING', false)
        }
        const generateDeepSeekProposal = () => generateDeepSeekAgentATurnProposalV1({
            context: agentABrainContext,
            ...(resumedRejection ? { conversation_only: agentAConversationOnly } : {}),
            on_provider_request: accountAgentAProviderRequest,
            // Owner decision 2026-11-06: one model-owned planning request per
            // turn, never retried, accounted apart from the generation budget.
            // Only the first writer attempt plans: a provider retry never asks again.
            commercial_planning: configuration.agentACommercialPlanningEnabled === true && generationAttempt === 1,
            apiKey: deepSeekApiKey,
            signal,
            model: typeof configuration.agentABrainDeepSeekModel === 'string'
              ? configuration.agentABrainDeepSeekModel
              : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
          })
        const brainStartedAt = Date.now()
        let generationAttempt = 0
        let firstRetryCode: string | null = null
        const generatedAttempt = await runAgentADeepSeekAttemptV1({
          generate: async () => {
            generationAttempt += 1
            agentAGenerationAttempts = generationAttempt as 1 | 2
            return step(
              generationAttempt === 1
                ? 'generate-agent-a-turn-proposal-v1-deepseek'
                : 'retry-agent-a-turn-proposal-v1-deepseek',
              generateDeepSeekProposal,
              { maxAttempts: 1 },
            )
          },
          // Durable backoff: survives a workflow restart like the other waits.
          wait: (ms) => step.sleep('agent-a-provider-backoff', ms),
          onRetry: (failure) => {
            firstRetryCode = failure.code
            safeLog('studyx.turn.agent_a_brain_retry', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              failure_code: failure.code,
              attempt: 2,
            })
          },
        })
        // A durable step may replay without invoking today's callback. Its
        // envelope still accounts for provider requests made before the crash.
        physicalAgentARequests = Math.max(physicalAgentARequests,
          generatedAttempt.attempts, generatedAttempt.value.attempt_count ?? 1)
        agentAGenerationAttempts = physicalAgentARequests as 1 | 2 | 3
        turnDiagnostics = {
          schema_version: 1,
          generation_attempts: agentAGenerationAttempts,
          failure_stage: firstRetryCode === null ? 'none' : 'provider_generation',
          failure_codes: firstRetryCode === null ? [] : [firstRetryCode],
          action_status: 'none',
        }
        let generated = generatedAttempt.value
        // The plan travels in the durable step result, so a replayed step and
        // every repair or continuation of this turn reuse the same reading.
        if (generated.commercial_plan && agentABrainContext && !agentABrainContext.commercial_plan) {
          agentABrainContext.commercial_plan = generated.commercial_plan
        }
        safeLog('studyx.turn.agent_a_commercial_plan', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          physical_planner_requests: generated.planner_requests ?? 0,
          planned: generated.commercial_plan !== undefined,
          planner_status: generated.planner_status ?? 'not_requested',
          planner_failure_code: generated.planner_failure_code ?? null,
          planner_latency_ms: generated.planner_latency_ms ?? null,
        })
        if (plannerlessV2Enabled) {
          const evidence = captureCallRecoveryInterpretationV1(owned, generated.proposal)
          callRecoveryInterpretation ??= evidence
          // Only a complete schema-valid candidate can anchor a repair.
          if (AgentATurnProposalV1Schema.safeParse(generated.proposal).success) customerCallInterpretation ??= generated.proposal.move
        }
        precommitModelAuthoredCandidates.push(generated)
        await persistProfileProposal(generated.proposal)
        generatedCallEvidence = generated.proposal.proposed_action.type === 'request_call_now'
          && !!generated.proposal.proposed_action.availability
        assertCallNarrative(generated.proposal)
        timings.agent_a_brain_ms = Date.now() - brainStartedAt
        safeLog('studyx.turn.agent_a_brain_generation', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          agent_a_generation_attempts: generatedAttempt.attempts,
          first_retry_code: firstRetryCode,
        })

        if (brainShadow) {
          const currentCount = agentABrainContext.commercial_state.call_offer_count
          safeLog('studyx.turn.agent_a_brain_v1', {
            trace_id: input.trace_id,
            turn_id: owned.turn_id,
            rollout_mode: 'shadow',
            brain_prompt_version: AGENT_A_BRAIN_PROMPT_VERSION,
            brain_model: generated.model,
            brain_source: 'model',
            brain_failure_reason: null,
            context_recent_turn_count: agentABrainContext.turn.recent_turns.length,
            context_memory_count: agentABrainContext.customer.memories.length,
            used_memory_count: generated.proposal.used_memory_ids.length,
            call_offer_transition: `${currentCount}->${currentCount}`,
            proposed_action_type: generated.proposal.proposed_action.type,
            authorized_action_type: 'none',
          })
        } else {
          pipelineDecisionProvider = generated.provider
          pipelineDecisionModel = generated.model
          pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
          const authoritativeMove = plannerlessV2Enabled
            ? generated.proposal.move
            : bindCurrentConversationalIntentToMoveV1(
                bindCurrentCatalogResolutionToMoveV1(generated.proposal.move, owned),
                owned,
              )
          if (plannerlessV2Enabled) {
            timings.planner_ms = 0
            const authoritativeGenerated = {
              ...generated,
              proposal: { ...generated.proposal, move: authoritativeMove },
            }
            const plannerlessRepair = async (rejection: TurnRejectionV1) => {
                if (agentAGenerationAttempts >= 3) {
                  throw new Error('PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:generation_budget')
                }
                const repairEffectsAllowed = rejection.authorized_alternatives.actions
                  .some((action) => action !== 'none')
                agentAConversationOnly = !repairEffectsAllowed
                agentAGenerationAttempts = Math.max(agentAGenerationAttempts, 2) as 2 | 3
                if (typeof secrets.DEEPSEEK_API_KEY !== 'string'
                  || secrets.DEEPSEEK_API_KEY.length === 0) {
                  throw new Error('DEEPSEEK_API_KEY_MISSING')
                }
                try {
                const repaired = await step(
                  'repair-agent-a-turn-proposal-v2',
                  () => continueAgentAAfterActionFeedbackV1({
                    customer_call_interpretation: customerCallInterpretation,
                    context: agentABrainContext,
                    on_provider_request: accountAgentAPrecommitRepairRequest,
                    rejection,
                    effects_allowed: repairEffectsAllowed,
                    apiKey: secrets.DEEPSEEK_API_KEY as string,
                    signal,
                    generate: generateDeepSeekAgentATurnProposalV1,
                    model: typeof configuration.agentABrainDeepSeekModel === 'string'
                      ? configuration.agentABrainDeepSeekModel
                      : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
                  }),
                  { maxAttempts: 1 },
                )
                // The rewrite may change prose, never erase the quoted memory that backs an effect.
                const preserved = { ...repaired, proposal: preserveRuleTriggerEvidenceV1(authoritativeGenerated.proposal,
                  repaired.proposal, agentABrainContext.turn.batch_messages.map(message => message.text)) }
                precommitModelAuthoredCandidates.push(preserved)
                await persistProfileProposal(preserved.proposal, rejection)
                return preserved
                } catch (continuationError) {
                  if (supersededTurn(continuationError)) throw continuationError
      if (isTurnEvidencePersistenceError(continuationError)) throw continuationError
                  agentAContinuationFailure = continuationError
                  throw continuationError
                }
            }
            const resolvePlannerless = (candidate: typeof authoritativeGenerated, repairNow: boolean, rejectionId: string = randomUUID()) =>
              resolveAgentAPlannerlessProposalV2({
                observe: journal.capture,
                initial: candidate,
                context: agentABrainContext,
                repair_enabled: repairNow,
                semantic_rejections: 'advisory',
                rejection_id: rejectionId,
                repair: plannerlessRepair,
              })
            // The model owns the commercial reading of the turn. Botpress only binds
            // the customer's call consent (never the model's) and runs the one
            // bounded technical repair for facts and effects.
            const callInterpretation = customerCallInterpretation ?? authoritativeGenerated.proposal.move
            const bindCall = (candidate: typeof authoritativeGenerated) => ({ ...candidate,
              proposal: bindCustomerCallInterpretationV1(callInterpretation, candidate.proposal, agentABrainContext) })
            const firstResolved = await resolvePlannerless(bindCall(authoritativeGenerated), repairEnabled)
            const rulesTurn = { resolved: { ...firstResolved, effective: bindCall(firstResolved.effective) } }
            const resolved = rulesTurn.resolved
            journal.capture({ kind: 'proposal_resolution', rejection: resolved.rejection, action_rejection: resolved.action_rejection, evidence: resolved.evidence })
            await journal.flush()
            let effectiveGenerated = resolved.effective
            if (resolved.action_rejection !== null) agentAConversationOnly = true
            if (resolved.action_rejection !== null && resolved.rejection !== null
              && !resolved.evidence.repair_attempted && agentAGenerationAttempts < 3) {
              agentAConversationOnly = true
              agentAGenerationAttempts = Math.max(agentAGenerationAttempts, 2) as 2 | 3
              try {
              effectiveGenerated = await step('continue-agent-a-after-authorization-result-v2',
                () => continueAgentAAfterActionFeedbackV1({
                    customer_call_interpretation: customerCallInterpretation,
                  context: agentABrainContext, rejection: resolved.rejection!,
                  on_provider_request: accountAgentAPrecommitRepairRequest,
                  apiKey: secrets.DEEPSEEK_API_KEY as string, signal,
                  generate: generateDeepSeekAgentATurnProposalV1,
                  model: typeof configuration.agentABrainDeepSeekModel === 'string'
                    ? configuration.agentABrainDeepSeekModel : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
                }), { maxAttempts: 1 })
              precommitModelAuthoredCandidates.push(effectiveGenerated)
              await persistProfileProposal(effectiveGenerated.proposal, resolved.rejection!)
              // The continuation skips the resolver: it may not repeat a value
              // the receipt refused. Fall back to the validated first draft.
              if (rejectedProfileValuesInReplyV1({ proposal: effectiveGenerated.proposal, context: agentABrainContext }).length > 0) {
                throw new Error('PLANNERLESS_PROPOSAL_REJECTED:UNSUPPORTED_OPERATIONAL_CLAIM:contact_profile_rejected')
              }
              turnDiagnostics = {
                schema_version: 1, generation_attempts: agentAGenerationAttempts,
                failure_stage: 'action_authorization',
                failure_codes: diagnosticRejectionCodesV1(resolved.rejection!.rejections), action_status: 'needs_input',
              }
              } catch (continuationError) {
                if (supersededTurn(continuationError)) throw continuationError
      if (isTurnEvidencePersistenceError(continuationError)) throw continuationError
                if (!(continuationError instanceof Error)) throw continuationError
                // The first draft has already passed the resolver. Preserve
                // that safe Agent A reply if a better continuation fails.
                // The wrapper below fences every effect while preserving its
                // semantic state at the authoritative backend boundary.
                effectiveGenerated = resolved.effective
                safeLog('studyx.turn.agent_a_safe_reply_retained', {
                  trace_id: input.trace_id, turn_id: owned.turn_id,
                  error_code: errorCode(continuationError),
                })
              }
            }
            if (agentAConversationOnly) effectiveGenerated = {
              ...effectiveGenerated,
              proposal: { ...effectiveGenerated.proposal, proposed_action: { type: 'none' } },
            }
            generated = effectiveGenerated
            if (resolved.evidence.repair_attempted) {
              turnDiagnostics = {
                schema_version: 1,
                generation_attempts: agentAGenerationAttempts,
                failure_stage: 'proposal_validation',
                failure_codes: [...new Set([
                  ...resolved.evidence.rejection_codes,
                  ...(turnDiagnostics?.failure_codes ?? []),
                ])].filter((code) => /^[A-Z0-9_:.-]+$/iu.test(code)).slice(0, 8),
                action_status: effectiveGenerated.proposal.proposed_action.type === 'none'
                  ? 'none' : 'authorized',
              }
            }
            turnDiagnostics = resolved.action_rejection === null
              ? {
                  ...(turnDiagnostics ?? {
                    schema_version: 1 as const,
                    generation_attempts: agentAGenerationAttempts,
                    failure_stage: 'none' as const,
                    failure_codes: [],
                  }),
                  action_status: effectiveGenerated.proposal.proposed_action.type === 'none'
                    ? 'none'
                    : 'authorized',
                }
              : {
                  schema_version: 1,
                  generation_attempts: agentAGenerationAttempts,
                  failure_stage: 'action_authorization',
                  failure_codes: resolved.rejection
                    ? diagnosticRejectionCodesV1(resolved.rejection.rejections)
                    : resolved.action_rejection.codes.slice(0, 8),
                  action_status: 'needs_input',
                }
            const policy = evaluateCallOfferTurnPolicyV1({
              context: agentABrainContext,
              response_messages: effectiveGenerated.proposal.response.messages,
              proposed_course_reference: effectiveGenerated.proposal.move.course_reference,
            })
            const offeredCall = typeof effectiveGenerated.proposal.response.call_offer === 'string'
              && effectiveGenerated.proposal.response.call_offer.trim().length > 0
            const beforeCount = agentABrainContext.commercial_state.call_offer_count
            callOfferAudit = {
              call_offer_count_before: beforeCount,
              call_offer_count_after: offeredCall
                ? Math.min(2, beforeCount + 1) as 1 | 2
                : beforeCount,
              offered_call: offeredCall,
              reason: policy.reason,
              call_accepted: policy.customer_signal === 'acceptance'
                || effectiveGenerated.proposal.proposed_action.type === 'request_call_now',
              call_rejected: policy.customer_signal === 'rejection',
              chat_preference: policy.customer_signal === 'chat_preference',
            }
            agentTurnV2Commit = {
              schema_version: 2,
              proposal: effectiveGenerated.proposal,
              ...(agentAConversationOnly ? fencedAgentARequestV1() : {}),
            }
            pipelineMemoryCandidates = effectiveGenerated.proposal.memory_candidates
            safeLog('studyx.turn.agent_a_plannerless_v2', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rollout_mode: 'authoritative',
              brain_prompt_version: AGENT_A_BRAIN_PROMPT_VERSION,
              brain_model: effectiveGenerated.model,
              used_memory_count: effectiveGenerated.proposal.used_memory_ids.length,
              proposed_action_type: effectiveGenerated.proposal.proposed_action.type,
              repair_attempted: resolved.evidence.repair_attempted,
              repaired: resolved.evidence.repaired,
              rejection_codes: resolved.evidence.rejection_codes,
            })
          } else {
            const plannerStartedAt = Date.now()
            let planned: Awaited<ReturnType<typeof planConversation.execute>> | null = null
            try {
              planned = await step(
                'plan-agent-a-turn-v1',
                () => planConversation.execute({
                  client,
                  input: {
                    turn_id: owned.turn_id,
                    trace_id: input.trace_id,
                    move: authoritativeMove,
                  },
                }),
                { maxAttempts: 1 },
              )
            } catch (plannerError) {
              if (supersededTurn(plannerError)) throw plannerError
      if (isTurnEvidencePersistenceError(plannerError)) throw plannerError
              if (!(plannerError instanceof Error)) throw plannerError
              timings.planner_ms = Date.now() - plannerStartedAt
              const plannerFailureCode = errorCode(plannerError).split(':', 1)[0]!
              turnDiagnostics = {
                schema_version: 1,
                generation_attempts: agentAGenerationAttempts,
                failure_stage: 'proposal_validation',
                failure_codes: /^[A-Z0-9_.-]+$/u.test(plannerFailureCode)
                  ? [plannerFailureCode]
                  : ['UNKNOWN_ERROR'],
                action_status: 'rejected',
              }
            pipelineFailureDecision = suppress('AGENT_A_CONTINUATION_REJECTED')
              safeLog('studyx.turn.agent_a_brain_v1', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                rollout_mode: 'authoritative',
                brain_prompt_version: AGENT_A_BRAIN_PROMPT_VERSION,
                brain_model: generated.model,
                brain_source: 'model',
                brain_failure_reason: classifyBrainFailureReason(
                  errorCode(plannerError),
                  owned.business_context_available && owned.catalog_index !== null,
                ),
                context_recent_turn_count: agentABrainContext.turn.recent_turns.length,
                context_memory_count: agentABrainContext.customer.memories.length,
                used_memory_count: 0,
                call_offer_transition: `${agentABrainContext.commercial_state.call_offer_count}->${agentABrainContext.commercial_state.call_offer_count}`,
                proposed_action_type: generated.proposal.proposed_action.type,
                authorized_action_type: 'none',
              })
            }
            if (planned !== null) {
            timings.planner_ms = Date.now() - plannerStartedAt
            const plannedFactIds = planned.fact_refs.map((fact: { id: string }) => fact.id)
            const resolved = await resolveAgentAProposalV1({
              initial: generated,
              context: agentABrainContext,
              response_goal: planned.plan.response_goal,
              planned_fact_ids: plannedFactIds,
              repair_enabled: repairEnabled,
              rejection_id: randomUUID(),
              repair: async (rejection) => {
                try {
                  return await step(
                    'repair-agent-a-turn-proposal-v1',
                    () => generateDeepSeekAgentATurnProposalV1({
                      context: { ...agentABrainContext, turn_rejection: rejection },
                      on_provider_request: accountAgentAProviderRequest,
                      apiKey: secrets.DEEPSEEK_API_KEY as string,
                      signal,
                      model: typeof configuration.agentABrainDeepSeekModel === 'string'
                        ? configuration.agentABrainDeepSeekModel
                        : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
                    }),
                    { maxAttempts: 1 },
                  )
                } catch (repairError) {
                  if (supersededTurn(repairError)) throw repairError
      if (isTurnEvidencePersistenceError(repairError)) throw repairError
                  if (!(repairError instanceof Error)) throw repairError
                  safeLog('studyx.turn.agent_a_repair_failed', {
                    trace_id: input.trace_id,
                    turn_id: owned.turn_id,
                    rejection_id: rejection.rejection_id,
                    error_code: errorCode(repairError),
                  })
                  throw repairError
                }
              },
            })
            if (resolved.rejection !== null) {
              safeLog('studyx.turn.agent_a_repair', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                rejection_id: resolved.rejection.rejection_id,
                level: resolved.resolution_level,
                codes: resolved.rejection.rejections.map((reason) => reason.code),
                subjects: resolved.rejection.rejections.map((reason) => reason.subject),
              })
            }
            const effective = resolved.effective
            pipelineCommit = {
              move: authoritativeMove,
              plan_hash: planned.plan_hash,
              composition: resolved.composition,
            }
            pipelineMemoryCandidates = effective.proposal.memory_candidates
            safeLog('studyx.turn.agent_a_brain_v1', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rollout_mode: 'authoritative',
              brain_prompt_version: AGENT_A_BRAIN_PROMPT_VERSION,
              brain_model: effective.model,
              brain_source: 'model',
              brain_failure_reason: null,
              context_recent_turn_count: agentABrainContext.turn.recent_turns.length,
              context_memory_count: agentABrainContext.customer.memories.length,
              used_memory_count: effective.proposal.used_memory_ids.length,
              call_offer_transition: `${agentABrainContext.commercial_state.call_offer_count}->${planned.plan.next_call_offer_count}`,
              proposed_action_type: effective.proposal.proposed_action.type,
              authorized_action_type: planned.plan.allowed_business_action.type,
            })
            }
          }
        }
      } catch (error) {
        if (supersededTurn(error)) throw error
      if (!(error instanceof Error)) throw error
        if (isTurnEvidencePersistenceError(error)) {
          state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return { outcome: 'finished' as const }
        }
        const effectiveFailure = agentAContinuationFailure ?? error
        const failureCode = errorCode(effectiveFailure)
        const attemptFailure = classifyAgentAAttemptFailure(effectiveFailure)
        turnDiagnostics = {
          schema_version: 1,
          generation_attempts: agentAGenerationAttempts,
          failure_stage: attemptFailure.stage === 'provider_transport'
            || attemptFailure.stage === 'provider_rejected'
            || attemptFailure.stage === 'schema'
            ? 'provider_generation'
            : 'proposal_validation',
          failure_codes: attemptFailureDiagnosticCodes(attemptFailure),
          action_status: attemptFailure.stage === 'policy' ? 'rejected' : 'none',
        }
        const brainFailureReason = classifyBrainFailureReason(
          failureCode,
          owned.business_context_available && owned.catalog_index !== null,
        )
        safeLog('studyx.turn.agent_a_brain_v1', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          rollout_mode: brainShadow ? 'shadow' : 'authoritative',
          brain_prompt_version: AGENT_A_BRAIN_PROMPT_VERSION,
          brain_model: typeof configuration.agentABrainDeepSeekModel === 'string'
            ? configuration.agentABrainDeepSeekModel
            : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
          brain_source: 'fallback',
          brain_failure_reason: brainFailureReason,
          failure_code: failureCode,
          context_recent_turn_count: agentABrainContext.turn.recent_turns.length,
          context_memory_count: agentABrainContext.customer.memories.length,
          used_memory_count: 0,
          call_offer_transition: `${agentABrainContext.commercial_state.call_offer_count}->${agentABrainContext.commercial_state.call_offer_count}`,
          proposed_action_type: 'none',
          authorized_action_type: 'none',
        })
        // A rejected operation is structured input for A, not a channel outage.
        // The remaining bounded generation is conversation-only: Agent A keeps
        // the semantic move, while the physical effect stays explicitly fenced.
        if (brainAuthoritative) {
          if (!isAgentAProviderFailure(attemptFailure)) {
            // A policy/schema rejection is not a provider outage. If Agent A's
            // bounded corrections are also invalid, persist the exact
            // diagnostic without inventing a customer-facing backend reply.
            pipelineFailureDecision = suppress('AGENT_A_CONTINUATION_REJECTED')
            if (agentAGenerationAttempts < 3 && typeof secrets.DEEPSEEK_API_KEY === 'string') {
              agentAGenerationAttempts = 3
              try {
                const profileRejection = plannerlessActionFeedbackV1({ failure_code: failureCode,
                  context: agentABrainContext, rejection_id: randomUUID() })
                // A wording repair can retain Emma's original action. Never create a call on repair.
                if (generatedCallEvidence && profileRejection.rejections.every(r =>
                  r.code === 'UNSUPPORTED_OPERATIONAL_CLAIM' && r.subject === 'call_in_progress')) {
                  profileRejection.authorized_alternatives.actions.push('request_call_now')
                }
                latestRejection = profileRejection
                const profileEffectsAllowed = profileRejection.authorized_alternatives.actions
                  .some((action) => action !== 'none')
                const continuation = await step('continue-agent-a-after-action-feedback-v1',
                  () => continueAgentAAfterActionFeedbackV1({
                    customer_call_interpretation: customerCallInterpretation,
                    context: agentABrainContext,
                    on_provider_request: accountAgentAProviderRequest,
                    rejection: profileRejection,
                    effects_allowed: profileEffectsAllowed,
                    apiKey: secrets.DEEPSEEK_API_KEY as string, signal,
                    generate: generateDeepSeekAgentATurnProposalV1,
                    model: typeof configuration.agentABrainDeepSeekModel === 'string'
                      ? configuration.agentABrainDeepSeekModel : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
                  }), { maxAttempts: 1 })
                precommitModelAuthoredCandidates.push(continuation)
                await persistProfileProposal(continuation.proposal, profileRejection)
                assertCallNarrative(continuation.proposal)
                agentTurnV2Commit = {
                  schema_version: 2,
                  proposal: continuation.proposal,
                  ...(!profileEffectsAllowed ? fencedAgentARequestV1() : {}),
                }
                pipelineMemoryCandidates = continuation.proposal.memory_candidates
                pipelineDecisionProvider = continuation.provider
                pipelineDecisionModel = continuation.model
                pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
                pipelineFailureDecision = null
                turnDiagnostics = { ...turnDiagnostics,
                  generation_attempts: agentAGenerationAttempts,
                  action_status: continuation.proposal.proposed_action.type === 'none'
                    ? 'none'
                    : 'authorized',
                }
              } catch (continuationError) {
                if (supersededTurn(continuationError)) throw continuationError
      if (isTurnEvidencePersistenceError(continuationError)) throw continuationError
                if (!(continuationError instanceof Error)) throw continuationError
                const continuationFailure = classifyAgentAAttemptFailure(continuationError)
                turnDiagnostics = { ...turnDiagnostics,
                  generation_attempts: agentAGenerationAttempts,
                  failure_codes: [...new Set([...turnDiagnostics.failure_codes,
                    ...attemptFailureDiagnosticCodes(continuationFailure)])].slice(0, 8) }
                if (isAgentAProviderFailure(continuationFailure)) {
                  pipelineFailureDecision = suppress('AGENT_A_CONTINUATION_REJECTED')
                }
              }
            }
            if (pipelineFailureDecision?.reason_code === 'AGENT_A_CONTINUATION_REJECTED') {
              candidateLoop: for (const candidate of [...precommitModelAuthoredCandidates].reverse()) {
                for (const originalCandidateProposal of completeConversationProposals(candidate.proposal)) {
                  // Only the bubbles that name the unauthorized gift are removed.
                  const candidateProposal = removeEffectClaimBubblesV1({
                    proposal: originalCandidateProposal,
                    context: agentABrainContext,
                    bonus_offering_code: originalCandidateProposal.proposed_action.type === 'offer_course_bonus'
                      ? originalCandidateProposal.proposed_action.bonus_offering_code : null,
                  }) ?? originalCandidateProposal
                  const candidateCopy = [
                    ...candidateProposal.response.messages,
                    candidateProposal.response.call_offer ?? '',
                  ]
                  if (claimsUnverifiedCallProgressV1(candidateCopy.join('\n'), agentABrainContext.commercial_state.active_call?.status)
                    || candidateCopy.some(message => claimsImmediateCallDispatchV1(message, agentABrainContext.commercial_state.active_call?.status))) continue
                  if (mentionsProposedBonusOfferingV1({
                    proposal: candidateProposal,
                    messages: candidateCopy,
                    context: agentABrainContext,
                  })) continue
                  try {
                    const conversationCandidate = {
                      ...candidate,
                      proposal: {
                        ...candidateProposal,
                        proposed_action: { type: 'none' as const },
                      },
                    }
                    const revalidated = await resolveAgentAPlannerlessProposalV2({
              observe: journal.capture,
                      initial: conversationCandidate,
                      context: agentABrainContext,
                      repair_enabled: false,
                      semantic_rejections: 'blocking',
                      rejection_id: randomUUID(),
                      repair: async () => {
                        throw new Error('AGENT_A_PRECOMMIT_FLOOR_REPAIR_NOT_ALLOWED')
                      },
                    })
                    agentTurnV2Commit = {
                      schema_version: 2,
                      proposal: revalidated.effective.proposal,
                      ...fencedAgentARequestV1(),
                    }
                    pipelineCommit = null
                    pipelineMemoryCandidates = revalidated.effective.proposal.memory_candidates
                    pipelineDecisionProvider = revalidated.effective.provider
                    pipelineDecisionModel = revalidated.effective.model
                    pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
                    pipelineFailureDecision = null
                    turnDiagnostics = { ...turnDiagnostics, action_status: 'none' }
                    safeLog('studyx.turn.agent_a_precommit_conversational_floor', {
                      trace_id: input.trace_id,
                      turn_id: owned.turn_id,
                    })
                    break candidateLoop
                  } catch (floorError) {
                    if (supersededTurn(floorError)) throw floorError
      if (isTurnEvidencePersistenceError(floorError)) throw floorError
                    if (!(floorError instanceof Error)) throw floorError
                    safeLog('studyx.turn.agent_a_precommit_conversational_floor_invalid', {
                      trace_id: input.trace_id,
                      turn_id: owned.turn_id,
                      failure_code: errorCode(floorError),
                    })
                  }
                }
              }
            }
            // A rejected link request keeps the suppress decision: the whole-turn
            // recovery retries it. No generic «no te entendí».
            if (pipelineFailureDecision?.reason_code === 'AGENT_A_CONTINUATION_REJECTED'
              && !rejectionConcernsPaymentLinkV1(latestRejection, precommitModelAuthoredCandidates.map(({ proposal }) => proposal))) {
              pipelineFailureDecision = turnContinuityFallback(turnDiagnostics.failure_codes)
              safeLog('studyx.turn.agent_a_precommit_technical_continuity', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                failure_codes: turnDiagnostics.failure_codes,
              })
            }
          } else {
            // Owner P0 (2026-11-03): a provider outage answers from canonical
            // facts (price, plans, catalog), never with the generic clarification.
            // Owner D2 (2026-11-18): when the turn was a payment-link request that still lacks level
            // or plan, the question with the canonical options replaces the generic clarification.
            const linkIntent = precommitModelAuthoredCandidates.some(({ proposal }) => (
              (proposal.proposed_action.type === 'send_payment_link' || proposal.proposed_action.type === 'send_zelle_instructions')
              || proposal.move.move === 'request_payment_link'
              || proposal.move.secondary_moves.includes('request_payment_link')))
            { const codes = turnDiagnostics?.failure_codes ?? []; if (continuityReasonCodeV1(codes) === 'MODEL_UNAVAILABLE') signalProviderUnavailable(codes) }
            pipelineFailureDecision = (linkIntent ? paymentRequirementsQuestionDecision(owned) : null)
              ?? customerVisibleModelFallback(owned, brainFailureReason)
          }
        }
      }
    }

    const deterministicPipelineMove = conversationalBaseEligible
      && legacyPipelineEligible && !brainAuthoritative
      && !deterministicCallHandoff
      && (owned.deterministic_route === 'call_direct_request'
        || owned.deterministic_route === 'call_accepted_offer')
      ? {
          schema_version: 1 as const,
          move: 'request_call' as const,
          secondary_moves: [],
          vetoes: [],
          confidence: 1,
        }
      : null
    const interpreterInput = legacyPipelineEligible
      && !brainAuthoritative
      && owned.deterministic_route === null
      ? buildInterpreterInput(owned)
      : null
    // Agent A plannerless is the sole conversational authority once it has
    // produced a commit. A stale deterministic call projection must not add a
    // second V1 authority: the backend correctly rejects that ambiguous turn,
    // which would otherwise leave the customer without an outbound response.
    if (!agentTurnV2Commit && !pipelineCommit && !pipelineFailureDecision
      && (deterministicPipelineMove || interpreterInput)) {
      try {
        const interpreted = deterministicPipelineMove
          ? {
              move: deterministicPipelineMove,
              model: `backend:${owned.deterministic_route}`,
              latency_ms: 0,
            }
          : await (async () => {
              const apiKey = secrets.GROQ_API_KEY
              if (typeof apiKey !== 'string' || apiKey === '') {
                throw new StudyxHttpError('GROQ_API_KEY_MISSING', false)
              }
              const interpreterStartedAt = Date.now()
              const generated = await step(
                'interpret-conversation-move-v1',
                () => generateGroqConversationMoveV1({
                  instructions: buildConversationInterpreterInstructionsV1(interpreterInput!),
                  context: interpreterInput!,
                  apiKey,
                  signal,
                }),
                { maxAttempts: 1 },
              )
              timings.interpreter_ms = Date.now() - interpreterStartedAt
              return generated
            })()
        if (deterministicPipelineMove) {
          timings.interpreter_ms = 0
          pipelineDecisionProvider = 'botpress'
          pipelineDecisionModel = interpreted.model
        }
        const authoritativeMove = bindCurrentConversationalIntentToMoveV1(
          bindCurrentCatalogResolutionToMoveV1(interpreted.move, owned),
          owned,
        )

        const plannerStartedAt = Date.now()
        const planned = await step(
          'plan-conversation-turn-v1',
          () => planConversation.execute({
            client,
            input: {
              turn_id: owned.turn_id,
              trace_id: input.trace_id,
              move: authoritativeMove,
            },
          }),
          { maxAttempts: 1 },
        )
        timings.planner_ms = Date.now() - plannerStartedAt

        const composerStartedAt = Date.now()
        const composition = await step(
          'compose-conversation-narrative-v1',
          () => composeConversationNarrativeWithFallbackV1({
            plan: planned.plan,
            fact_refs: planned.fact_refs,
            customer_goal: null,
            last_reply: lastAgentReplyV1(owned.context.recent_turns),
          }, {
            signal,
            generate: async ({ instructions, signal: composerSignal }) => {
              const generated = await execute({
                instructions,
                exits: [ComposerExit],
                temperature: 0.2,
                model: 'google-ai:gemini-3.6-flash',
                reasoningEffort: 'none',
                iterations: 1,
                signal: composerSignal,
              })
              if (!generated.is(ComposerExit)) throw new Error('COMPOSER_EXIT_NOT_REACHED')
              journal.capture({ kind: 'sdk_exit_observed', route: 'managed_composer', raw_provider_text_available: false, output: generated.output })
              return generated.output
            },
          }),
          { maxAttempts: 1 },
        )
        await journal.flush()
        timings.composer_ms = Date.now() - composerStartedAt
        pipelineCommit = {
          move: authoritativeMove,
          plan_hash: planned.plan_hash,
          composition,
        }
        safeLog('studyx.turn.conversation_pipeline_v1_planned', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          move: authoritativeMove.move,
          secondary_move_count: authoritativeMove.secondary_moves.length,
          veto_count: authoritativeMove.vetoes.length,
          interpreter_model: interpreted.model,
          interpreter_latency_ms: interpreted.latency_ms,
          composer_prompt_version: CONVERSATION_COMPOSER_PROMPT_VERSION,
          sales_behavior_version: STUDYX_SALES_BEHAVIOR_VERSION,
        })
      } catch (error) {
        if (supersededTurn(error)) throw error
        if (isTurnEvidencePersistenceError(error)) {
          state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return { outcome: 'finished' as const }
        }
        if (!(error instanceof Error)) throw error
        const failureCode = errorCode(error)
        const brainFailureReason = classifyBrainFailureReason(
          failureCode,
          owned.business_context_available && owned.catalog_index !== null,
        )
        safeLog('studyx.turn.conversation_pipeline_v1_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: failureCode,
          brain_source: 'fallback',
          brain_failure_reason: brainFailureReason,
        })
        pipelineFailureDecision = technicalFallback(
          owned.policy.allowed_response_types.includes('technical_fallback')
            ? 'technical_fallback'
            : 'commercial_reply',
        )
      }
    }

    // ---- Pasos 7-9: generar y validar localmente -------------------------
    // The claim already carries the one coherent business snapshot. The
    // standalone catalog action remains available to non-turn callers, but a
    // normal turn never performs a second commercial read.
    let decision: Decision
    let decisionWasModel = false
    let decisionModel: string = DECISION_MODELS[0]
    let decisionProvider: 'botpress' | 'google-ai-direct' | 'groq-direct' | 'openai-direct' | 'deepseek-direct' = 'botpress'
    timings.model_ms = 0
    if (pipelineCommit || agentTurnV2Commit) {
      decision = pipelinePlaceholder(pipelineMemoryCandidates)
      decisionProvider = pipelineDecisionProvider
      decisionModel = pipelineDecisionModel
    } else if (pipelineFailureDecision) {
      decision = pipelineFailureDecision
      decisionModel = 'policy:conversation-pipeline-v1-unavailable'
    } else if (brainAuthoritative && deterministicCallHandoff && commercialRoute.kind === 'deterministic'
      && commercialRoute.decision.business_action?.type === 'request_call_now') {
      decision = suppress('AGENT_A_CALL_DECISION_REQUIRED')
      decisionModel = 'policy:call-decision-required'
    } else if (commercialRoute.kind !== 'model_required') {
      decision = commercialRoute.decision
      decisionModel = commercialRoute.model
      timings.model_ms = 0
    } else {
      const modelStartedAt = Date.now()
      try {
        const generatedTurn = await step(
          'generate-structured-decision',
          async () => {
            // The prompt is identical for both providers: only the executor
            // differs below. This is the ONE call site where a raw model
            // decision is parsed here. The single provider-independent policy
            // call runs below after deterministic/model/fallback convergence.
            const instructions = configuration.decisionProvider === 'groq_direct'
              ? buildAgentASalesBridgeCompactInstructions(owned)
              : buildAgentASalesBridgeInstructions(owned)
            let rawDecision: Decision
            let provider: 'botpress' | 'google-ai-direct' | 'groq-direct' = 'botpress'
            let model: string = DECISION_MODELS[0]

            if (configuration.decisionProvider === 'gemini_direct') {
              const apiKey = secrets.GEMINI_API_KEY
              if (typeof apiKey !== 'string' || apiKey === '') {
                // No PII, no key: a fixed error code only. Caught below and
                // routed through the same existing technical-fallback path
                // as any other model failure.
                throw new StudyxHttpError('GEMINI_API_KEY_MISSING', false)
              }
              const generated = await generateGeminiDecision({
                instructions,
                apiKey,
                model: configuration.geminiDecisionModel ?? '',
                signal,
                timeoutMs: Math.min(
                  configuration.requestTimeoutMs,
                  MAX_GEMINI_DECISION_TIMEOUT_MS,
                ),
              })
              rawDecision = generated.decision
              provider = generated.provider
              model = generated.model
              safeLog('studyx.turn.model_generated', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                provider: generated.provider,
                model: generated.model,
                latency_ms: generated.latencyMs,
                schema_valid: true,
              })
            } else if (configuration.decisionProvider === 'groq_direct') {
              const apiKey = secrets.GROQ_API_KEY
              if (typeof apiKey !== 'string' || apiKey === '') {
                throw new StudyxHttpError('GROQ_API_KEY_MISSING', false)
              }
              const generated = await generateGroqDecision({
                instructions,
                apiKey,
                model: configuration.groqDecisionModel ?? '',
                signal,
                timeoutMs: configuration.requestTimeoutMs,
              })
              rawDecision = generated.decision
              provider = generated.provider
              model = generated.model
              safeLog('studyx.turn.model_generated', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                provider: generated.provider,
                model: generated.model,
                latency_ms: generated.latencyMs,
                schema_valid: true,
              })
            } else {
              const generated = await execute({
                instructions,
                exits: [DecisionExit],
                temperature: 0.1,
                // Sin herramientas, una iteración debe alcanzar el exit
                // estructurado. El array de modelos es failover, no balanceo.
                model: [...DECISION_MODELS],
                reasoningEffort: 'none',
                iterations: DECISION_ITERATIONS,
                signal,
              })
              if (!generated.is(DecisionExit)) throw new Error('DECISION_EXIT_NOT_REACHED')
              journal.capture({ kind: 'sdk_exit_observed', route: 'managed_decision', raw_provider_text_available: false, output: generated.output })
              await journal.flush()
              rawDecision = DecisionSchema.parse(generated.output)
              safeLog('studyx.turn.model_generated', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                model_chain: DECISION_MODELS.join('>'),
                iterations_used: generated.iterations?.length ?? null,
                instructions_chars: instructions.length,
              })
            }

            return {
              decision: rawDecision,
              provider,
              model,
            }
          },
          // One bounded retry prevents a transient model timeout from becoming
          // a customer-visible technical fallback. The step remains durable,
          // and no business side effect exists before the decision is committed.
          {
            maxAttempts:
              configuration.decisionProvider === 'gemini_direct'
              || configuration.decisionProvider === 'groq_direct'
                ? 1
                : 2,
          }
        )
        decision = generatedTurn.decision
        decisionWasModel = true
        decisionProvider = generatedTurn.provider
        decisionModel = generatedTurn.model
        timings.model_ms = Date.now() - modelStartedAt
      } catch (error) {
        if (supersededTurn(error)) throw error
        if (isTurnEvidencePersistenceError(error)) {
          state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return { outcome: 'finished' as const }
        }
        if (!(error instanceof Error)) throw error
        timings.model_ms = Date.now() - modelStartedAt
        safeLog('studyx.turn.model_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: errorCode(error),
        })
        const unavailableReason = continuityReasonCodeV1([errorCode(error)]) === 'AGENT_A_CONFIGURATION_MISSING'
          ? 'AGENT_A_CONFIGURATION_MISSING' : 'MODEL_UNAVAILABLE'
        decision = owned.policy.allowed_response_types.includes('commercial_reply')
          || owned.policy.allowed_response_types.includes('technical_fallback')
          ? customerVisibleModelFallback(owned, undefined, unavailableReason)
          : suppress(unavailableReason)
        if (unavailableReason === 'MODEL_UNAVAILABLE') signalProviderUnavailable([errorCode(error)])
        decisionModel = 'policy:model-unavailable'
      }
    }

    // Exactly one policy call for every route: deterministic, suppressed,
    // model and technical fallback all converge here before commit.
    if (decisionWasModel) decision = constrainModelToAdvisory(decision, owned)
    decision = applyDecisionPolicy(decision, owned)

    const initialCallContinuity = agentTurnV2Commit === null && pipelineCommit === null
      ? callContinuityAgentTurnV2(decision)
      : null
    if (initialCallContinuity !== null) {
      agentTurnV2Commit = initialCallContinuity
      pipelineFailureDecision = null
      pipelineMemoryCandidates = []
      decision = pipelinePlaceholder()
      decisionProvider = 'botpress'
      decisionModel = 'policy:call-operational-continuity'
      pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
    }

    if (Number.isFinite(occurredAtMs)) {
      timings.event_to_decision_ms = Math.max(0, Date.now() - occurredAtMs)
    }

    // A failed Agent A turn remains unfinished work. The backend never turns
    // that failure into customer copy: it releases the owned batch and starts
    // a fresh, bounded workflow with current facts. Delays are 2s/10s, not the
    // old five-minute operator pause, and every replay is fenced by the batch
    // claim token so it cannot duplicate a send or an effect.
    // Exhausted recovery of a rejected link request: ONE conversation-only continuation
    // of Agent A (receipt: link not created, still processing) committed so course, plan
    // and data persist. Returns true when it was committed. No fixed backend text.
    const linkContinuation: { committed: CommitDecisionResponse | null } = { committed: null }
    const commitFencedContinuationAfterLink = async (): Promise<boolean> => {
      const apiKey = secrets.DEEPSEEK_API_KEY
      if (!plannerlessV2Enabled || latestRejection === null || agentABrainContext === null
        || typeof apiKey !== 'string' || apiKey.length === 0) return false
      const receipt = latestRejection
      try {
        const continuation = await step('continue-agent-a-link-not-created-v1',
          () => continueAgentAAfterActionFeedbackV1({
            customer_call_interpretation: customerCallInterpretation,
            context: agentABrainContext!,
            on_provider_request: accountAgentAProviderRequest,
            rejection: receipt,
            effects_allowed: false,
            apiKey, signal,
            generate: generateDeepSeekAgentATurnProposalV1,
            model: typeof configuration.agentABrainDeepSeekModel === 'string'
              ? configuration.agentABrainDeepSeekModel : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
          }), { maxAttempts: 1 })
        await persistProfileProposal(continuation.proposal, receipt)
        const resolved = await resolveAgentAPlannerlessProposalV2({
          observe: journal.capture,
          initial: continuation,
          context: agentABrainContext!,
          repair_enabled: false,
          semantic_rejections: 'blocking',
          rejection_id: receipt.rejection_id,
          repair: async () => { throw new Error('AGENT_A_LINK_CONTINUATION_REPAIR_NOT_ALLOWED') },
        })
        agentTurnV2Commit = { schema_version: 2, proposal: resolved.effective.proposal, ...fencedAgentARequestV1() }
        pipelineCommit = null
        pipelineMemoryCandidates = resolved.effective.proposal.memory_candidates
        decision = pipelinePlaceholder(pipelineMemoryCandidates)
        decisionProvider = resolved.effective.provider
        decisionModel = resolved.effective.model
        pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
        agentAGenerationAttempts = 3
        turnDiagnostics = {
          schema_version: 1,
          generation_attempts: agentAGenerationAttempts,
          failure_stage: 'backend_commit',
          failure_codes: diagnosticRejectionCodesV1(receipt.rejections),
          action_status: 'rejected',
        }
        linkContinuation.committed = await commitCurrentDecision('commit-agent-a-link-not-created-reply-v1')
        return true
      } catch (continuationError) {
        if (supersededTurn(continuationError)) throw continuationError
        if (isTurnEvidencePersistenceError(continuationError)) throw continuationError
        if (!(continuationError instanceof Error)) throw continuationError
        safeLog('studyx.turn.agent_a_link_continuation_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: errorCode(continuationError),
        })
        return false
      }
    }
    // Owner D2 (2026-11-18): never silence on exhaustion. Commits a state-derived decision (the
    // missing level/plan/contact question, or the technical continuity reply). False when the
    // backend refuses it too, so the caller can fall through to the next floor.
    const commitExhaustionDecision = async (candidate: Decision, model: string, stepName: string): Promise<boolean> => {
      try {
        agentTurnV2Commit = null
        pipelineCommit = null
        pipelineMemoryCandidates = []
        decision = candidate
        decisionProvider = 'botpress'
        decisionModel = model
        turnDiagnostics = {
          schema_version: 1,
          generation_attempts: agentAGenerationAttempts,
          failure_stage: 'backend_commit',
          failure_codes: latestRejection ? diagnosticRejectionCodesV1(latestRejection.rejections) : [],
          action_status: 'rejected',
        }
        linkContinuation.committed = await commitCurrentDecision(stepName)
        return true
      } catch (floorError) {
        if (supersededTurn(floorError)) throw floorError
        if (isTurnEvidencePersistenceError(floorError)) throw floorError
        if (!(floorError instanceof Error)) throw floorError
        safeLog('studyx.turn.exhaustion_floor_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          floor: model,
          error_code: errorCode(floorError),
        })
        return false
      }
    }
    const recoverRejectedTurn = async (): Promise<{ outcome: 'finished' } | null> => {
      try {
        const recoveryCause = turnDiagnostics?.failure_codes.map((code) => code.split(':', 1)[0]!).find(
          (code) => /^[A-Z0-9_]{1,128}$/u.test(code),
        ) ?? 'AGENT_A_CONTINUATION_REJECTED'
        // Every policy rejection feeds back what is still missing (not only the payment link's requirements).
        const recoveryMissing = (): string[] => latestRejection === null ? [] : [...new Set([
          ...latestRejection.authorized_alternatives.missing_information, ...unmetRequirementsV1(owned),
          ...(latestRejection.rejections.some(item => item.code === 'MISSING_INTAKE' || item.subject === 'payment_contact_confirmation_required')
            ? owned.contact_intake_missing ?? [] : [])])]
        if (latestRejection && agentABrainContext && ports.persistRecoveryFeedback) {
          await ports.persistRecoveryFeedback({ batch_id:owned.batch.id,conversation_id:owned.batch.conversation_id,
            turn_id:owned.turn_id,selected_offering_code:agentABrainContext.commercial_state.selected_offering_code,
            rejection:{...latestRejection,authorized_alternatives:{fact_ids:[],actions:['none'],missing_information:recoveryMissing()}} });
        }
        // The previous attempt hit the very same deterministic refusal (same codes and subjects): another identical
        // retry cannot change it. Skip the schedule and settle with the exhaustion floors, which ask only for what is missing.
        const fingerprint = rejectionFingerprintV1(latestRejection)
        const deterministicRepeat = fingerprint !== null && fingerprint === rejectionFingerprintV1(input.recovery_feedback?.rejection)
        if (deterministicRepeat) safeLog('studyx.turn.recovery_deterministic_repeat', {
          trace_id: input.trace_id, turn_id: owned.turn_id, rejection_codes: latestRejection!.rejections.map(item => item.code),
          rejection_subjects: latestRejection!.rejections.map(item => item.subject),
        })
        const recovery = deterministicRepeat
          ? { outcome: 'exhausted' as const, attempt: 0, delay_ms: 0 }
          : await step('schedule-rejected-turn-recovery-v1', () =>
          scheduleTurnRecovery.execute({ client, input: {
            batch_id: owned.batch.id,
            claim_token: owned.batch.claim_token,
            trace_id: input.trace_id,
            reason_code: recoveryCause,
          } }), { maxAttempts: 3 })
        state.errorCode = recovery.outcome === 'exhausted'
          ? 'AGENT_A_RECOVERY_EXHAUSTED'
          : 'AGENT_A_CONTINUATION_REJECTED'
        state.phase = recovery.outcome === 'scheduled'
          ? 'retry_pending'
          : recovery.outcome === 'exhausted'
            ? 'paused_error'
            : 'absorbed'
        safeLog('studyx.turn.recovery', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          batch_id: owned.batch.id,
          outcome: recovery.outcome,
          attempt: recovery.attempt,
        })
        if (recovery.outcome === 'exhausted') {
          const concernsLink = latestRejection !== null && rejectionConcernsPaymentLinkV1(latestRejection, [
            ...(agentTurnV2Commit ? [agentTurnV2Commit.proposal] : []),
            ...precommitModelAuthoredCandidates.map(({ proposal }) => proposal),
          ])
          const confirmationPending = latestRejection?.rejections.some(item => item.subject === 'payment_contact_confirmation_required') === true
          const question = confirmationPending ? paymentContactConfirmationQuestionDecision(owned)
            : concernsLink || (deterministicRepeat && latestRejection?.rejections.some(item => item.code === 'MISSING_INTAKE') === true)
              ? paymentRequirementsQuestionDecision(owned) : null
          if ((concernsLink && await commitFencedContinuationAfterLink())
            || (question !== null
              && await commitExhaustionDecision(question, 'policy:payment-requirements-question',
                'commit-payment-requirements-question-v1'))
            || await commitExhaustionDecision(turnContinuityFallback(turnDiagnostics?.failure_codes ?? []),
              'policy:exhausted-technical-continuity', 'commit-exhausted-technical-continuity-v1')) {
            state.errorCode = null
            return null
          }
        }
        if (recovery.outcome === 'scheduled' && !ports.deferRecoveryToQueue) {
          await step.sleep(`rejected-turn-recovery-wait-${recovery.attempt}`, recovery.delay_ms)
          await step('start-rejected-turn-recovery-v1', () => getOrCreateEvidenceWorkflow(client, {
            name: 'processInboundTurn',
            tags: { key: `recovery:${owned.batch.id}:${recovery.attempt}` }, discriminateByTags: ['key'],
            parentWorkflowId: workflow.id, conversationId: input.botpress_conversation_id,
            timeoutAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            input: {
              ...input,
              preingested: null,
              transport_media_url: undefined,
              recovery_feedback: latestRejection && agentABrainContext ? {
                batch_id: owned.batch.id,
                conversation_id: owned.batch.conversation_id,
                turn_id: owned.turn_id,
                selected_offering_code: agentABrainContext.commercial_state.selected_offering_code,
                rejection: {
                  ...latestRejection,
                  authorized_alternatives: {
                    fact_ids: [],
                    actions: ['none'],
                    // Keep the unmet link requirements across retries (owner 2026-11-18).
                    missing_information: recoveryMissing(),
                  },
                },
              } : undefined,
            },
          }), { maxAttempts: 3 })
        }
      } catch (error) {
        if (supersededTurn(error)) throw error
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        state.phase = 'paused_error'
        state.errorCode = errorCode(error)
        safeLog('studyx.turn.recovery_schedule_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: state.errorCode,
        })
      }
      emitTimings()
      return { outcome: 'finished' as const }
    }
    // ---- Paso 10: commitear en Next.js -----------------------------------
    let committed: CommitDecisionResponse | null = null
    const commitStartedAt = Date.now()
    const commitCurrentDecision = (stepName: string) => commitDecisionWithRejectionReceiptV1({
      name: stepName, step,
      commit: () => commitDecision.execute({
          client,
          input: {
            turn_id: owned.turn_id,
            trace_id: input.trace_id,
            // Canonical course identity resolved by the deterministic route
            // or preserved from the claim; the backend re-resolves it before
            // authorizing any protected fact.
            authorized_offering_code: authorizedOfferingCode,
            // Plannerless is the complete conversational authority. A legacy
            // payment token must not compete with its current-turn decision.
            authorized_payment_plan: agentTurnV2Commit === null
              ? authorizedPaymentPlan
              : null,
            conversation_pipeline_v1: pipelineCommit,
            agent_turn_v2: agentTurnV2Commit,
            supports_multi_outbound: true,
            supports_send_fencing: true,
            supports_turn_supersession: true,
            turn_diagnostics: turnDiagnostics,
            decision,
            model: {
              provider: decisionProvider,
              model: decisionModel,
              prompt_version: pipelineCommit || agentTurnV2Commit || pipelineFailureDecision?.reason_code.startsWith('BRAIN_')
                ? pipelinePromptVersion
                : AGENT_A_PROMPT_VERSION,
            },
            batch_id: owned.batch.id,
            claim_token: owned.batch.claim_token,
          },
        }),
    })
    if (decision.reason_code === 'AGENT_A_CONTINUATION_REJECTED') {
      const recovered = await recoverRejectedTurn()
      if (recovered !== null) return recovered
      committed = linkContinuation.committed
    }
    try {
      try {
        if (committed === null) committed = await commitCurrentDecision('commit-canonical-decision')
      } catch (initialCommitError) {
        if (supersededTurn(initialCommitError)) throw initialCommitError
      if (isTurnEvidencePersistenceError(initialCommitError)) throw initialCommitError
        if (!(initialCommitError instanceof Error)) throw initialCommitError
      const rejectedProposal = agentTurnV2Commit?.proposal ?? null
      const rejection = rejectedProposal !== null && agentABrainContext !== null
        ? backendCommitTurnRejectionV1({
            error: initialCommitError,
            proposal: rejectedProposal,
            context: agentABrainContext,
            rejectionId: randomUUID(),
          })
        : null
      // When the backend itself refuses the invitation, the mandatory second-reply
      // requirement must not survive into the repair: the model would be asked for
      // an offer the backend will not deliver (a trapped turn).
      const backendRefusedCallOffer = rejection?.rejections.some((reason) => reason.code === 'CALL_BUDGET_EXHAUSTED' || reason.subject === 'call_offer') === true
      const repairContext = agentABrainContext !== null && backendRefusedCallOffer
        ? { ...agentABrainContext, capabilities: { ...agentABrainContext.capabilities, may_offer_call: false, call_offer_required: undefined } }
        : agentABrainContext

      journal.capture({ kind: 'backend_turn_rejection', rejection, code: errorCode(initialCommitError) })
      await journal.flush()

      if (rejection === null || rejectedProposal === null || repairContext === null) {
        throw initialCommitError
      }

      safeLog('studyx.turn.backend_commit_rejected_recoverably', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        rejection_id: rejection.rejection_id,
        rejection_codes: rejection.rejections.map((item) => item.code),
        rejection_subjects: rejection.rejections.map((item) => item.subject),
      })
        latestRejection = rejection
        let currentBackendRejection = rejection
        let backendViolationSentences: readonly { sentence: string; message_index?: number }[] = backendDecisionRejectionSentences(initialCommitError)
        // Keep only proposals that already crossed the local authority
        // boundary. If their business effect becomes stale at commit time,
        // one of these can still provide Agent A's own conversational reply
        // after the effect is removed and the complete proposal is validated
        // again. Backend-authored deterministic copy is deliberately excluded.
        const modelAuthoredCommitCandidates: Array<{
          readonly proposal: AgentATurnProposalV1
          readonly provider: typeof decisionProvider
          readonly model: string
        }> = decisionProvider === 'botpress' ? [] : [{
          proposal: rejectedProposal,
          provider: decisionProvider,
          model: decisionModel,
        }]
        const preserveBackendRuleEvidence = (proposal: AgentATurnProposalV1): AgentATurnProposalV1 => (
          modelAuthoredCommitCandidates.reduce(
            (current, authored) => preserveRuleTriggerEvidenceV1(
              authored.proposal,
              current,
              repairContext.turn.batch_messages.map((message) => message.text),
            ),
            proposal,
          )
        )
        let rejectionCodes = diagnosticRejectionCodesV1(rejection.rejections)
        const rejectedEffectRemainsAuthorized = (
          proposal: AgentATurnProposalV1,
          receipt: typeof currentBackendRejection,
        ): boolean => proposal.proposed_action.type !== 'none'
          && receipt.authorized_alternatives.actions.includes(proposal.proposed_action.type)
        let repairEffectsAllowed = currentBackendRejection.authorized_alternatives.actions
          .some((action) => action !== 'none')
        const deepSeekApiKey = secrets.DEEPSEEK_API_KEY
        // A second backend rejection does not authorize the backend to write
        // a canned customer reply. Give the conversational owner one final,
        // effect-fenced correction with the exact rejection receipt.
        const mayRepairWithAgentA = plannerlessV2Enabled
          && repairEnabled
          && agentAGenerationAttempts < 3
          && typeof deepSeekApiKey === 'string'
          && deepSeekApiKey.length > 0
        safeLog('studyx.turn.agent_a_backend_repair_budget', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          physical_agent_a_requests: physicalAgentARequests,
          generation_attempts: agentAGenerationAttempts,
          may_repair: mayRepairWithAgentA,
          effects_allowed: repairEffectsAllowed,
          repair_budget_version: 'backend-reserve-v1',
        })
        let continuationFailure: ReturnType<typeof classifyAgentAAttemptFailure> | null = null

        // Owner 2026-11-10: a payment reservation rejection keeps Agent A's own
        // reply with only the false link claim removed (course, plan, e-mail,
        // promotion and intent stay in its move, effects fenced). Only when no
        // usable text remains does Agent A get ONE effect-fenced continuation.
        // No fixed backend text and no «no te entendí» on this path.
        const paymentReservationRejected = rejection.rejections.some((reason) => (
          reason.subject.startsWith('payment_reservation:')))
        const ownReply = modelAuthoredCommitCandidates[0]
        if (paymentReservationRejected && ownReply !== undefined) {
          repairEffectsAllowed = false
          const claimsLink = [...ownReply.proposal.response.messages, ownReply.proposal.response.call_offer ?? '']
            .some(claimsImmediatePaymentLinkDeliveryV1)
          const withoutClaim = claimsLink
            ? removeEffectClaimBubblesV1({ proposal: ownReply.proposal, context: repairContext, payment_link_sentences: true })
            : { ...ownReply.proposal, proposed_action: { type: 'none' as const } }
          if (withoutClaim !== null) {
            try {
              const revalidated = await resolveAgentAPlannerlessProposalV2({
                observe: journal.capture,
                initial: { ...ownReply, proposal: withoutClaim },
                context: repairContext,
                repair_enabled: false,
                semantic_rejections: 'blocking',
                rejection_id: currentBackendRejection.rejection_id,
                repair: async () => { throw new Error('AGENT_A_CLAIM_REMOVAL_REPAIR_NOT_ALLOWED') },
              })
              agentTurnV2Commit = { schema_version: 2, proposal: revalidated.effective.proposal, ...fencedAgentARequestV1() }
              pipelineCommit = null
              pipelineMemoryCandidates = revalidated.effective.proposal.memory_candidates
              decision = pipelinePlaceholder(pipelineMemoryCandidates)
              decisionProvider = revalidated.effective.provider
              decisionModel = revalidated.effective.model
              pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
              turnDiagnostics = {
                schema_version: 1,
                generation_attempts: agentAGenerationAttempts,
                failure_stage: 'backend_commit',
                failure_codes: rejectionCodes,
                action_status: 'rejected',
              }
              committed = await commitCurrentDecision('commit-agent-a-reply-without-rejected-link-claim-v1')
              safeLog('studyx.turn.agent_a_rejected_link_claim_removed', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                rejection_codes: rejectionCodes,
              })
            } catch (claimRemovalError) {
              if (supersededTurn(claimRemovalError)) throw claimRemovalError
              if (isTurnEvidencePersistenceError(claimRemovalError)) throw claimRemovalError
              if (!(claimRemovalError instanceof Error)) throw claimRemovalError
              const failure = classifyAgentAAttemptFailure(claimRemovalError)
              // An ambiguous transport outcome must not be committed twice.
              if (failure.stage !== 'backend_rejected' && failure.stage !== 'policy' && failure.stage !== 'schema') {
                throw claimRemovalError
              }
              safeLog('studyx.turn.agent_a_rejected_link_claim_removal_invalid', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                error_code: errorCode(claimRemovalError),
              })
            }
          }
        }

        if (mayRepairWithAgentA && committed === null) {
          agentAGenerationAttempts = Math.max(agentAGenerationAttempts, 2) as 2 | 3
          try {
            const repaired = await step(
              'repair-agent-a-turn-after-backend-rejection-v1',
              () => continueAgentAAfterActionFeedbackV1({
                    customer_call_interpretation: customerCallInterpretation,
                context: repairContext,
                on_provider_request: accountAgentAProviderRequest,
                rejection: currentBackendRejection,
                effects_allowed: repairEffectsAllowed,
                apiKey: deepSeekApiKey,
                signal,
                generate: generateDeepSeekAgentATurnProposalV1,
                model: typeof configuration.agentABrainDeepSeekModel === 'string'
                  ? configuration.agentABrainDeepSeekModel
                  : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
              }),
              { maxAttempts: 1 },
            )
            await persistProfileProposal(repaired.proposal, currentBackendRejection)
            const resolvedRepair = await resolveAgentAPlannerlessProposalV2({
              observe: journal.capture,
              initial: repaired,
              context: repairContext,
              repair_enabled: false,
              semantic_rejections: 'blocking',
              rejection_id: currentBackendRejection.rejection_id,
              repair: async () => {
                throw new Error('AGENT_A_SECOND_REPAIR_NOT_ALLOWED')
              },
            })
            const effectiveRepair = resolvedRepair.effective
            const effectiveRepairProposal = preserveBackendRuleEvidence(effectiveRepair.proposal)
            modelAuthoredCommitCandidates.push({
              proposal: effectiveRepairProposal,
              provider: effectiveRepair.provider,
              model: effectiveRepair.model,
            })
            agentTurnV2Commit = {
              schema_version: 2,
              proposal: effectiveRepairProposal,
              ...(repairEffectsAllowed ? {} : fencedAgentARequestV1()),
            }
            pipelineCommit = null
            pipelineMemoryCandidates = effectiveRepairProposal.memory_candidates
            decision = pipelinePlaceholder(pipelineMemoryCandidates)
            decisionProvider = effectiveRepair.provider
            decisionModel = effectiveRepair.model
            pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
            turnDiagnostics = {
              schema_version: 1,
              generation_attempts: agentAGenerationAttempts,
              failure_stage: 'backend_commit',
              failure_codes: rejectionCodes,
              action_status: effectiveRepairProposal.proposed_action.type === 'none'
                ? 'none'
                : 'authorized',
            }
            committed = await commitCurrentDecision('commit-agent-a-repair-after-backend-rejection-v1')
            safeLog('studyx.turn.backend_commit_repaired_by_agent_a', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rejection_id: currentBackendRejection.rejection_id,
              rejection_codes: rejectionCodes,
              repaired_action_type: effectiveRepairProposal.proposed_action.type,
            })
          } catch (repairError) {
            if (supersededTurn(repairError)) throw repairError
      if (isTurnEvidencePersistenceError(repairError)) throw repairError
            if (!(repairError instanceof Error)) throw repairError
            continuationFailure = classifyAgentAAttemptFailure(repairError)
            if (continuationFailure.stage === 'backend_rejected' && agentTurnV2Commit !== null) {
              backendViolationSentences = backendDecisionRejectionSentences(repairError)
              const renewedRejection = backendCommitTurnRejectionV1({
                error: repairError,
                proposal: agentTurnV2Commit.proposal,
                context: repairContext,
                rejectionId: randomUUID(),
              })
              if (renewedRejection !== null) {
                currentBackendRejection = renewedRejection
                latestRejection = renewedRejection
                rejectionCodes = diagnosticRejectionCodesV1(renewedRejection.rejections)
                repairEffectsAllowed = renewedRejection.authorized_alternatives.actions
                  .some((action) => action !== 'none')
              }
            }
            safeLog('studyx.turn.backend_commit_agent_a_repair_failed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rejection_id: currentBackendRejection.rejection_id,
              error_code: errorCode(repairError),
            })
          }
        }

        if (committed === null
          && continuationFailure?.stage === 'backend_rejected'
          // A payment reservation rejection gets exactly one continuation.
          && !paymentReservationRejected
          && agentAGenerationAttempts < 3
          && typeof deepSeekApiKey === 'string'
          && deepSeekApiKey.length > 0) {
          agentAGenerationAttempts = 3
          try {
            const finalContinuation = await step(
              'final-agent-a-turn-after-backend-rejection-v1',
              () => continueAgentAAfterActionFeedbackV1({
                    customer_call_interpretation: customerCallInterpretation,
                context: repairContext,
                on_provider_request: accountAgentAProviderRequest,
                rejection: currentBackendRejection,
                effects_allowed: repairEffectsAllowed,
                apiKey: deepSeekApiKey,
                signal,
                generate: generateDeepSeekAgentATurnProposalV1,
                model: typeof configuration.agentABrainDeepSeekModel === 'string'
                  ? configuration.agentABrainDeepSeekModel
                  : DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL,
              }),
              { maxAttempts: 1 },
            )
            await persistProfileProposal(finalContinuation.proposal, currentBackendRejection)
            const finalContinuationProposal = preserveBackendRuleEvidence(finalContinuation.proposal)
            modelAuthoredCommitCandidates.push({
              proposal: finalContinuationProposal,
              provider: finalContinuation.provider,
              model: finalContinuation.model,
            })
            agentTurnV2Commit = {
              schema_version: 2,
              proposal: finalContinuationProposal,
              ...(repairEffectsAllowed ? {} : fencedAgentARequestV1()),
            }
            pipelineCommit = null
            pipelineMemoryCandidates = finalContinuationProposal.memory_candidates
            decision = pipelinePlaceholder(pipelineMemoryCandidates)
            decisionProvider = finalContinuation.provider
            decisionModel = finalContinuation.model
            pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
            turnDiagnostics = {
              schema_version: 1,
              generation_attempts: 3,
              failure_stage: 'backend_commit',
              failure_codes: rejectionCodes,
              action_status: finalContinuationProposal.proposed_action.type === 'none'
                ? 'none'
                : 'authorized',
            }
            committed = await commitCurrentDecision('commit-final-agent-a-continuation-v1')
            continuationFailure = null
            safeLog('studyx.turn.backend_commit_final_agent_a_continuation', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rejection_id: currentBackendRejection.rejection_id,
              rejection_codes: rejectionCodes,
            })
          } catch (finalError) {
            if (supersededTurn(finalError)) throw finalError
      if (isTurnEvidencePersistenceError(finalError)) throw finalError
            if (!(finalError instanceof Error)) throw finalError
            continuationFailure = classifyAgentAAttemptFailure(finalError)
            if (continuationFailure.stage === 'backend_rejected' && agentTurnV2Commit !== null) {
              backendViolationSentences = backendDecisionRejectionSentences(finalError)
              const renewedRejection = backendCommitTurnRejectionV1({
                error: finalError,
                proposal: agentTurnV2Commit.proposal,
                context: repairContext,
                rejectionId: randomUUID(),
              })
              if (renewedRejection !== null) {
                currentBackendRejection = renewedRejection
                latestRejection = renewedRejection
                rejectionCodes = diagnosticRejectionCodesV1(renewedRejection.rejections)
                repairEffectsAllowed = renewedRejection.authorized_alternatives.actions
                  .some((action) => action !== 'none')
              }
            }
            safeLog('studyx.turn.backend_commit_final_agent_a_failed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rejection_id: currentBackendRejection.rejection_id,
              error_code: errorCode(finalError),
            })
          }
        }

        if (committed === null) {
          // A rejected effect must not erase independently safe conversation.
          // Try the newest model-authored candidate first, retain an effect
          // only when the latest authoritative receipt explicitly allows it,
          // and re-run the complete local fact/effect boundary. If a candidate
          // mixes safe prose with a rejected operational claim, the complete
          // response must pass without removing any sentence or bubble. Claims such as "te llamo" or "ya envié
          // el link" therefore cannot survive after their effect is removed.
          let floorCandidateIndex = 0
          candidateLoop: for (const candidate of [...modelAuthoredCommitCandidates].reverse()) {
            for (const originalCandidateProposal of completeConversationProposals(candidate.proposal)) {
              const candidateIndex = floorCandidateIndex
              floorCandidateIndex += 1
              const candidateAction = originalCandidateProposal.proposed_action.type
              const retainAuthorizedEffect = rejectedEffectRemainsAuthorized(
                originalCandidateProposal,
                currentBackendRejection,
              )
              // Reject the claim, not the conversation: drop only the bubbles
              // that claim a rejected effect and only the sentences that state
              // a wrong fact (canonical plans are appended for a wrong price).
              let candidateProposal = originalCandidateProposal
              if (!retainAuthorizedEffect) {
                const withoutProgramClaims = salvageProgramSendClaimsV1({ proposal: candidateProposal, context: repairContext })
                if (withoutProgramClaims !== null) candidateProposal = withoutProgramClaims
                const withoutEffectClaims = removeEffectClaimBubblesV1({
                  proposal: candidateProposal,
                  context: repairContext,
                  payment_link_sentences: paymentReservationRejected || currentBackendRejection.rejections.some((reason) => (
                    reason.subject === 'send_payment_link' || reason.subject.startsWith('payment'))),
                  bonus_offering_code: candidateProposal.proposed_action.type === 'offer_course_bonus'
                    ? candidateProposal.proposed_action.bonus_offering_code : null,
                })
                if (withoutEffectClaims !== null) candidateProposal = withoutEffectClaims
              }
              // Role metadata is not prose: never discard a valid draft over it.
              if (currentBackendRejection.rejections.some((reason) => reason.code === 'COURSE_ROLE_UNDECLARED')) {
                const withRoles = repairCourseMentionRolesV1({ proposal: candidateProposal, context: repairContext })
                if (withRoles !== null) candidateProposal = withRoles
              }
              if (currentBackendRejection.rejections.some((reason) => reason.code === 'FACT_VALUE_MISMATCH')) {
                const withoutWrongFacts = salvageFactClaimsV1({
                  proposal: candidateProposal,
                  context: repairContext,
                  backend_sentences: backendViolationSentences,
                  backend_subjects: currentBackendRejection.rejections.map(reason => reason.subject),
                })
                if (withoutWrongFacts !== null) candidateProposal = withoutWrongFacts
              }
              const rejectedCallEffect = currentBackendRejection.rejections.some((reason) => (
                reason.subject === 'request_call_now' || reason.subject.startsWith('call')
              ))
              const rejectedPaymentEffect = currentBackendRejection.rejections.some((reason) => (
                reason.subject === 'send_payment_link' || reason.subject.startsWith('payment')
              ))
              const rejectedProgramEffect = currentBackendRejection.rejections.some((reason) => (
                reason.subject === 'send_course_program' || reason.subject.startsWith('program_send')
              ))
              const candidateCopy = [
                ...candidateProposal.response.messages,
                candidateProposal.response.call_offer ?? '',
              ]
              const repeatsRejectedBonus = !retainAuthorizedEffect
                && mentionsProposedBonusOfferingV1({
                  proposal: candidateProposal,
                  messages: candidateCopy,
                  context: repairContext,
                })
              // The claim snapshot may still advertise a capability that the
              // authoritative commit has just rejected. In that case a floor
              // candidate cannot keep customer-facing success wording after
              // the structured effect is removed; only a complete response that
              // no longer makes the rejected claim may cross the boundary.
              if (!retainAuthorizedEffect && (
                rejectedCallEffect && candidateCopy.some((message) => (
                  claimsImmediateCallDispatchV1(
                    message,
                    repairContext.commercial_state.active_call?.status,
                  )
                ))
                || rejectedPaymentEffect && candidateCopy.some(claimsImmediatePaymentLinkDeliveryV1)
                || rejectedProgramEffect && candidateCopy.some(message => claimsProgramSendNowV1(message, {
                  programTopic: [candidateProposal.move.move, ...candidateProposal.move.secondary_moves].includes('request_course_program') }))
                || repeatsRejectedBonus
              )) continue
              const conversationCandidate = {
                ...candidate,
                proposal: {
                  ...candidateProposal,
                  proposed_action: retainAuthorizedEffect
                    ? candidateProposal.proposed_action
                    : { type: 'none' as const },
                },
              }
              try {
              const revalidated = await resolveAgentAPlannerlessProposalV2({
              observe: journal.capture,
                initial: conversationCandidate,
                context: repairContext,
                repair_enabled: false,
                semantic_rejections: 'blocking',
                rejection_id: currentBackendRejection.rejection_id,
                repair: async () => {
                  throw new Error('AGENT_A_CONVERSATIONAL_FLOOR_REPAIR_NOT_ALLOWED')
                },
              })
              const effectiveConversation = revalidated.effective
              agentTurnV2Commit = {
                schema_version: 2,
                proposal: effectiveConversation.proposal,
                ...(!retainAuthorizedEffect ? fencedAgentARequestV1() : {}),
              }
              pipelineCommit = null
              pipelineMemoryCandidates = effectiveConversation.proposal.memory_candidates
              decision = pipelinePlaceholder(pipelineMemoryCandidates)
              decisionProvider = effectiveConversation.provider
              decisionModel = effectiveConversation.model
              pipelinePromptVersion = AGENT_A_BRAIN_PROMPT_VERSION
              turnDiagnostics = {
                schema_version: 1,
                generation_attempts: agentAGenerationAttempts,
                failure_stage: 'backend_commit',
                failure_codes: rejectionCodes,
                action_status: retainAuthorizedEffect ? 'authorized' : 'none',
              }
              committed = await commitCurrentDecision(
                `commit-agent-a-conversational-floor-v1-${candidateIndex}`,
              )
              safeLog('studyx.turn.agent_a_conversational_floor_committed', {
                trace_id: input.trace_id,
                turn_id: owned.turn_id,
                candidate_index: candidateIndex,
                retained_action_type: retainAuthorizedEffect ? candidateAction : 'none',
                rejection_codes: rejectionCodes,
              })
                break candidateLoop
              } catch (floorError) {
                if (supersededTurn(floorError)) throw floorError
      if (isTurnEvidencePersistenceError(floorError)) throw floorError
                if (!(floorError instanceof Error)) throw floorError
                const floorFailure = classifyAgentAAttemptFailure(floorError)
                if (floorFailure.stage === 'policy' || floorFailure.stage === 'schema') {
                  safeLog('studyx.turn.agent_a_conversational_floor_invalid', {
                    trace_id: input.trace_id,
                    turn_id: owned.turn_id,
                    candidate_index: candidateIndex,
                    failure_code: floorFailure.code,
                  })
                  continue
                }
                backendViolationSentences = backendDecisionRejectionSentences(floorError)
              const floorRejection = backendCommitTurnRejectionV1({
                  error: floorError,
                  proposal: conversationCandidate.proposal,
                  context: repairContext,
                  rejectionId: randomUUID(),
                })
                if (floorRejection !== null) {
                  currentBackendRejection = floorRejection
                  latestRejection = floorRejection
                  rejectionCodes = diagnosticRejectionCodesV1(floorRejection.rejections)
                  safeLog('studyx.turn.agent_a_conversational_floor_rejected', {
                    trace_id: input.trace_id,
                    turn_id: owned.turn_id,
                    candidate_index: candidateIndex,
                    rejection_codes: rejectionCodes,
                  })
                  continue
                }
                // A transport or durable runtime failure is not safe to retry
                // as another commit because its outcome may be ambiguous.
                throw floorError
              }
            }
          }
        }

        if (committed === null && rejectionConcernsPaymentLinkV1(currentBackendRejection, [
          rejectedProposal, ...modelAuthoredCommitCandidates.map(({ proposal }) => proposal),
        ])) {
          // A failed link is retried as a whole turn (order kept), never turned
          // into the generic «no te entendí».
          turnDiagnostics = {
            schema_version: 1,
            generation_attempts: agentAGenerationAttempts,
            failure_stage: 'backend_commit',
            failure_codes: rejectionCodes,
            action_status: 'rejected',
          }
          {
            const recovered = await recoverRejectedTurn()
            if (recovered !== null) return recovered
            committed = linkContinuation.committed
          }
        }

        if (committed === null) {
          // No authorized model-authored response survived both boundaries.
          // The existing technical continuity reply is deliberately free of
          // the rejected effect and commercial promises. Commit it now so a
          // provider/reparation failure never turns into customer silence;
          // this is a last-resort operational fallback, not a sales decision.
          agentTurnV2Commit = null
          pipelineCommit = null
          pipelineMemoryCandidates = []
          const generationUnavailable = continuationFailure !== null
            && isAgentAProviderFailure(continuationFailure)
          decision = turnContinuityFallback(continuationFailure === null ? rejectionCodes
            : [...rejectionCodes, ...attemptFailureDiagnosticCodes(continuationFailure)])
          decisionProvider = 'botpress'
          decisionModel = 'policy:agent-a-authorized-floor-unavailable'
          const rejectedCallContinuity = callContinuityAgentTurnV2(decision)
          if (rejectedCallContinuity !== null) {
            agentTurnV2Commit = rejectedCallContinuity
            decision = pipelinePlaceholder()
            decisionModel = 'policy:call-operational-continuity'
          }
          if (currentBackendRejection.rejections.some(reason => reason.subject === 'call_consent_revoked')) {
            agentTurnV2Commit = {
              schema_version: 2, conversation_only: true, operational_continuity: 'call_consent_revoked',
              proposal: {
                schema_version: 1,
                move: { schema_version: 1, move: 'decline_call', secondary_moves: [], vetoes: [], confidence: 1 },
                response: { messages: ['Seguimos por acá.'], call_offer: null },
                proposed_action: { type: 'none' }, course_mentions: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [],
                profile_updates: [], profile_requests: [], repair_of: null,
              },
            }
            decision = pipelinePlaceholder()
            decisionModel = 'policy:call-consent-revoked-continuity'
            journal.capture({ kind: 'operational_continuity', origin: 'authoritative_call_consent_revoked',
              rejection: currentBackendRejection, exhausted_generation_attempts: agentAGenerationAttempts,
              proposal: agentTurnV2Commit.proposal })
            await journal.flush()
          }
          turnDiagnostics = {
            schema_version: 1,
            generation_attempts: agentAGenerationAttempts,
            failure_stage: generationUnavailable ? 'provider_generation' : 'backend_commit',
            failure_codes: continuationFailure === null ? rejectionCodes
              : [...new Set([...rejectionCodes, ...attemptFailureDiagnosticCodes(continuationFailure)])].slice(0, 8),
            action_status: 'rejected',
          }
          try {
            committed = await commitCurrentDecision('commit-agent-a-technical-continuity-v1')
            safeLog('studyx.turn.agent_a_technical_continuity_committed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              rejection_codes: rejectionCodes,
            })
          } catch (continuityError) {
            if (supersededTurn(continuityError)) throw continuityError
      if (isTurnEvidencePersistenceError(continuityError)) throw continuityError
            if (!(continuityError instanceof Error)) throw continuityError
            safeLog('studyx.turn.agent_a_technical_continuity_failed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              error_code: errorCode(continuityError),
            })
            const recovered = await recoverRejectedTurn()
            if (recovered !== null) return recovered
            committed = linkContinuation.committed
          }
        }
      }
    } catch (error) {
      if (supersededTurn(error)) throw error
      // Durable runtime control signals are not commit failures. Transport
      // suspension remains valid even though semantic retries no longer
      // enqueue a fresh workflow.
      if (!(error instanceof Error)) throw error
      if (isTurnEvidencePersistenceError(error)) {
        state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return { outcome: 'finished' as const }
      }
      timings.commit_ms = Date.now() - commitStartedAt
      state.phase = 'paused_error'
      state.errorCode = errorCode(error)
      safeLog('studyx.turn.commit_failed', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        error_code: state.errorCode,
      })
      if (agentTurnV2Commit !== null) {
        turnDiagnostics = {schema_version:1,generation_attempts:agentAGenerationAttempts,
          failure_stage:'backend_commit',failure_codes:['AGENT_A_COMMIT_FAILED'],action_status:'rejected'}
        const recovered = await recoverRejectedTurn()
        if (recovered !== null) return recovered
        committed = linkContinuation.committed
      } else {
        emitTimings()
        return { outcome: 'finished' as const }
      }
      emitTimings()
      return { outcome: 'finished' as const }
    }

    if (committed === null) {
      state.phase = 'paused_error'
      state.errorCode = 'COMMIT_RESULT_MISSING'
      emitTimings()
      return { outcome: 'finished' as const }
    }

 return { outcome: 'committed' as const, committed, agentTurnV2Commit, callOfferAudit, turnDiagnostics, decisionModel, commercialRoute }
}
