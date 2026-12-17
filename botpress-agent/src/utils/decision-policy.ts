import { TECHNICAL_CONTINUITY_TEXT_V1 } from '../../../src/features/conversation/domain/technical-fallback'
import { matchesCallRecoveryInterpretationV1, type CallRecoveryInterpretationV1 } from '../lib/conversation/customer-call-interpretation'
import type { ClaimedTurn, Decision } from '../schemas/contracts'
import {
  classifyCurrentPaymentIntent,
  hasTemporalPaymentDeferral,
} from './payment-choice'
import {
  catalogGuidanceForTurn,
  normalizeCatalogGuidanceText,
} from './catalog-guidance'
import { classifyBatchSalesSignal } from '../../../src/features/orchestration/domain/sales-signal'
import { supportsChatPreferenceV1 } from '../lib/conversation/channel-preference-evidence'

/**
 * Post-model policy: normalization plus the deterministic guardrails a raw
 * model (or fast-path) decision must pass before it may ever be committed.
 *
 * Provider-independent by construction — it consumes only `Decision` and
 * `ClaimedTurn`, never anything provider-specific — so every decision
 * provider (the Botpress-managed model call today, a direct Gemini provider
 * tomorrow) passes through this exact same gate via a single call site in
 * `workflows/processInboundTurn.ts`.
 */

export function suppress(reasonCode: string): Decision {
  return {
    schema_version: 3,
    intent: 'unknown',
    kind: 'suppress',
    response: null,
    response_type: null,
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'completed',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

/**
 * Why the turn ended on a continuity reply. MODEL_UNAVAILABLE is reserved for a
 * genuine provider outage; a draft that kept failing validation, or a provider
 * that is not configured, must not be reported as one.
 */
export type ContinuityReasonCodeV1 =
  | 'MODEL_UNAVAILABLE'
  | 'AGENT_A_VALIDATION_EXHAUSTED'
  | 'AGENT_A_CONFIGURATION_MISSING'

export function technicalFallback(
  responseType: 'technical_fallback' | 'commercial_reply' = 'technical_fallback',
  reasonCode: ContinuityReasonCodeV1 = 'MODEL_UNAVAILABLE',
): Decision {
  return {
    schema_version: 3,
    intent: 'unknown',
    kind: 'reply',
    // Last-resort continuity only. Never expose a provider failure. Owner
    // wording (2026-12-16): the technical continuity text; «no te entendí» is only for an incomprehensible message.
    response: TECHNICAL_CONTINUITY_TEXT_V1,
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

function callOperationalContinuityFallback(claimed: ClaimedTurn, interpretation?: CallRecoveryInterpretationV1): Decision | null {
  const state = claimed.conversation_state_v1
  const recognizedCurrentRequest = matchesCallRecoveryInterpretationV1(claimed, interpretation)
  if (!claimed.policy.may_respond || claimed.contact.blocked
    || claimed.contact.consent_status === 'revoked'
    || (state?.stage === 'handoff' && !(recognizedCurrentRequest && claimed.sales_context.active_call !== null))
    || state?.stage === 'closed') return null
  const acceptedCall = state?.call_preference === 'call'
    && state.call_offer_status === 'accepted'
    && (state.awaiting_reply === 'contact_details' || state.awaiting_reply === 'call_or_chat')
  const currentCallSignal = classifyBatchSalesSignal(
    claimed.context.batch_messages.map((message) => message.content),
    { pendingCallReply: state?.awaiting_reply === 'call_or_chat' },
  )
  const currentTurnChoosesChat = supportsChatPreferenceV1(
    claimed.context.batch_messages.map((message) => message.content).join('\n'),
    (acceptedCall && state?.awaiting_reply === 'call_or_chat')
      || matchesCallRecoveryInterpretationV1(claimed, interpretation),
  )
  if (currentCallSignal.type === 'call_decline'
    || currentCallSignal.type === 'opt_out'
    || currentTurnChoosesChat) return null
  const currentDirectRequest = claimed.deterministic_route === 'call_direct_request'
    || claimed.deterministic_route === 'call_phone_required'
    || currentCallSignal.type === 'direct_call_request'
  if (!currentDirectRequest && !acceptedCall && !recognizedCurrentRequest) return null
  // Historical accepted calls must not reopen intake on unrelated failures.
  if (claimed.sales_context.active_call !== null && !recognizedCurrentRequest) return null

  const responseType = claimed.policy.allowed_response_types.includes('commercial_reply')
    ? 'commercial_reply'
    : claimed.policy.allowed_response_types.includes('clarification')
      ? 'clarification'
      : null
  if (responseType === null) return null

  const activeCall = claimed.sales_context.active_call
  if (activeCall !== null) return {
    schema_version: 4, intent: 'commercial', kind: 'reply', response_type: responseType,
    response: activeCall.status === 'in_progress'
      ? 'La llamada figura en curso.' : 'La solicitud de llamada ya está registrada.',
    business_action: null, memory_candidates: [], missing_information: [], next_state: 'waiting_user',
    reason_code: 'CALL_ALREADY_ACTIVE', confidence: 1, retrieval_used: null,
  }

  const readiness = claimed.call_intake_readiness
  const requirements = readiness?.status === 'needs_input' ? readiness.requirements : []
  if (requirements.length > 0) {
    const fields = [...new Set(requirements.map((requirement) => requirement.field))]
    const writtenEmailOnly = requirements.length === 1
      && requirements[0]?.field === 'correo'
      && requirements[0].reason === 'written_whatsapp_confirmation_required'
    const labels = fields.map((field) => ({
      nombre: 'tu nombre',
      apellido: 'tu apellido',
      correo: 'tu correo',
      telefono: 'tu teléfono completo con código de país',
    })[field])
    const missingText = labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} y ${labels.at(-1)}`
    const response = writtenEmailOnly
      ? 'Claro. Antes de llamarte, necesito que escribas tu correo por este chat para confirmarlo.'
      : `Claro. Para llamarte me ${fields.length === 1 ? 'falta' : 'faltan'} ${missingText}. Me ${fields.length === 1 ? 'lo' : 'los'} compartes por acá?`
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: responseType === 'clarification' ? 'clarify' : 'reply',
      response,
      response_type: responseType,
      business_action: null,
      memory_candidates: [],
      missing_information: fields,
      next_state: 'waiting_user',
      reason_code: 'CALL_CONTACT_REQUIRED',
      confidence: 1,
      retrieval_used: null,
    }
  }

  if (readiness?.status !== 'ready') return null
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: responseType === 'clarification' ? 'clarify' : 'reply',
    response: 'Dale, puedes atender ahora?',
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: ['call_availability'],
    next_state: 'waiting_user',
    reason_code: 'CALL_AVAILABILITY_REQUIRED',
    confidence: 1,
    retrieval_used: null,
  }
}

/**
 * Owner D2 (2026-11-18), explicit exception to "no fixed backend text": the LAST resort, after
 * Agent A exhausted its attempts on a rejected payment-link request. A short question derived
 * from state with the canonical options, never silence. Tuteo, no opening question mark.
 * Null when the claim publishes no unmet requirement.
 */
export function paymentRequirementsQuestionDecision(claimed: ClaimedTurn): Decision | null {
  const responseType = claimed.policy.allowed_response_types.includes('commercial_reply')
    ? 'commercial_reply' : 'technical_fallback'
  const list = (items: readonly string[]) => items.length <= 1 ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} o ${items.at(-1)}`
  const joined = (items: readonly string[]) => items.length <= 1 ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} y ${items.at(-1)}`
  const reply = (response: string, missing: Decision['missing_information'], reason_code: string): Decision => ({
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response,
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: missing,
    next_state: 'waiting_user',
    reason_code,
    confidence: 1,
    retrieval_used: null,
  })
  const requirement = claimed.action_requirements?.find((entry) => entry.action === 'send_payment_link' && !entry.ready)
  const first = requirement?.missing[0]
  if (requirement && first) {
    const names = requirement.options.course_selection.map((option) => option.display_name)
    if (first === 'course_selection') {
      const asked = names.length === 0 ? 'Qué curso quieres comprar?'
        : requirement.options.course_selection_kind === 'courses'
          ? `Cuál de estos cursos te interesa: ${list(names)}?`
          : `Desde qué nivel arrancas: ${list(names)}?`
      return reply(asked, ['course_selection'], 'PAYMENT_COURSE_REQUIRED')
    }
    // Nothing to choose from: the workspace publishes no plan the customer could have seen or be shown,
    // so asking to pick one would presuppose options nobody presented. Let the continuity fallback answer.
    if (requirement.options.payment_plan.length === 0) return null
    // No plan figures here: the backend egress guard removes fixed text that states plan terms
    // without authorized facts, so the question stays generic and the model words the amounts.
    return reply('Cómo prefieres pagar: en cuotas mensuales o en un solo pago?', ['payment_plan'], 'PAYMENT_PLAN_REQUIRED')
  }
  // Level and plan are settled: the link can still lack contact data (named by field).
  const missingContact = claimed.contact_intake_missing ?? []
  if (missingContact.length > 0) {
    const label: Record<string, string> = { nombre: 'tu nombre', apellido: 'tu apellido', correo: 'tu correo',
      telefono: 'tu teléfono con código de país' }
    return reply(`Para preparar el enlace me falta ${joined(missingContact.map((field) => label[field] ?? field))}. Me lo compartes?`,
      [...missingContact], 'PAYMENT_CONTACT_REQUIRED')
  }
  return null
}

/** The contact data was written in this very turn: the link waits for the customer's own confirmation. */
export function paymentContactConfirmationQuestionDecision(claimed: ClaimedTurn): Decision {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: 'Para preparar el enlace necesito que me confirmes los datos que acabas de enviar. Me los confirmas?',
    response_type: claimed.policy.allowed_response_types.includes('commercial_reply') ? 'commercial_reply' : 'technical_fallback',
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: 'PAYMENT_CONTACT_CONFIRMATION_REQUIRED',
    confidence: 1,
    retrieval_used: null,
  }
}

/**
 * Last-resort continuity after Agent A prose and effects have both crossed
 * their dedicated repair budget. It reuses the fact-free technical reply and
 * the same final policy boundary; it never invokes the lexical sales fallback.
 */
export function technicalContinuityFallback(
  claimed: ClaimedTurn,
  interpretation?: CallRecoveryInterpretationV1,
  reasonCode: ContinuityReasonCodeV1 = 'MODEL_UNAVAILABLE',
  /** Only when the rejected draft failed on its factual wording, never on an effect or a backend refusal. */
  groundedAnswerAllowed = false,
): Decision {
  const responseType = claimed.policy.allowed_response_types.includes('commercial_reply')
    ? 'commercial_reply'
    : 'technical_fallback'
  return applyDecisionPolicy(
    callOperationalContinuityFallback(claimed, interpretation)
      ?? (groundedAnswerAllowed ? groundedExhaustionDecision(claimed, reasonCode) : null)
      ?? technicalFallback(responseType, reasonCode),
    claimed,
  )
}

/**
 * A turn whose drafts kept failing validation still has authorized, backend
 * owned answers: the canonical price line and the catalog guidance. Only
 * existing owner copy is reused, and it never repeats a customer-written
 * amount. Reason codes other than a provider outage never disappear here.
 */
function groundedExhaustionDecision(claimed: ClaimedTurn, reasonCode: ContinuityReasonCodeV1): Decision | null {
  if (!claimed.policy.allowed_response_types.includes('commercial_reply')) return null
  const response = groundedPriceReplyV1(claimed)
    ?? catalogGuidanceForTurn(claimed)?.response
    ?? (priceQuestionAnswerable(claimed) && !claimed.sales_context.course_of_interest?.trim()
      ? 'De qué curso te interesa conocer el precio?'
      : null)
  if (!response) return null
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response,
    response_type: 'commercial_reply',
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

/** Customer-safe clarification after Agent A exhausts its one correction. */
export function validationExhaustedNotice(
  responseType: 'technical_fallback' | 'commercial_reply' = 'technical_fallback',
  recovery?: {
    readonly claimed: ClaimedTurn
    readonly failure_codes: readonly string[]
    readonly call_interpretation?: CallRecoveryInterpretationV1
  },
): Decision {
  const callContinuity = recovery ? callOperationalContinuityFallback(recovery.claimed, recovery.call_interpretation) : null
  if (callContinuity !== null) return callContinuity
  const paymentActionRejected = recovery?.failure_codes.some((code) => (
    code.includes('ACTION_NOT_AUTHORIZED:send_payment_link')
    || code.includes('PLAN_NOT_SELECTED:payment_plan')
  )) === true
  const selectedOfferingCode = recovery?.claimed.conversation_state_v1?.selected_offering_code
    ?? recovery?.claimed.sales_context.offering_code
    ?? null
  if (paymentActionRejected && selectedOfferingCode === null) {
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: 'reply',
      response: 'Antes de preparar el enlace de pago, dime qué curso quieres comprar.',
      response_type: responseType === 'technical_fallback' ? 'commercial_reply' : responseType,
      business_action: null,
      memory_candidates: [],
      missing_information: ['course_of_interest'],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_COURSE_REQUIRED',
      confidence: 1,
      retrieval_used: null,
    }
  }
  const selectedPaymentPlan = recovery?.claimed.conversation_state_v1?.selected_payment_plan
    ?? recovery?.claimed.sales_context.selected_payment_plan
    ?? null
  const workspacePublishesNoPlans = recovery?.claimed.business_context?.workspace.payment_options.length === 0
  if (paymentActionRejected && selectedPaymentPlan === null && !workspacePublishesNoPlans) {
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: 'reply',
      response: 'Para pasarte el enlace correcto, necesito que elijas el plan: 12 cuotas, 6 cuotas o un pago único. ¿Con cuál avanzamos?',
      response_type: responseType === 'technical_fallback' ? 'commercial_reply' : responseType,
      business_action: null,
      memory_candidates: [],
      missing_information: ['payment_plan'],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_PLAN_REQUIRED',
      confidence: 1,
      retrieval_used: null,
    }
  }
  const missingPaymentContact = recovery?.claimed.contact_intake_missing ?? []
  if (paymentActionRejected && missingPaymentContact.length > 0) {
    const labels = missingPaymentContact.map((field) => ({
      nombre: 'tu nombre',
      apellido: 'tu apellido',
      correo: 'tu correo',
      telefono: 'tu teléfono completo con código de país y área',
    })[field])
    const missingText = labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} y ${labels.at(-1)}`
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: 'reply',
      response: `Para preparar el enlace de pago me falta ${missingText}. ¿Me lo compartes?`,
      response_type: responseType === 'technical_fallback' ? 'commercial_reply' : responseType,
      business_action: null,
      memory_candidates: [],
      missing_information: [...missingPaymentContact],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_CONTACT_REQUIRED',
      confidence: 1,
      retrieval_used: null,
    }
  }
  const currentBatch = recovery?.claimed.context.batch_messages
    .map((message) => message.content)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLocaleLowerCase('es') ?? ''
  const comparisonIsAmbiguous = /\b(?:igual|diferencia|compar|otro\s+curso|cual\s+es\s+mejor)\b/u
    .test(currentBatch)
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: comparisonIsAmbiguous
      ? 'Qué dos cursos comparamos?'
      : (recovery ? groundedPriceReplyV1(recovery.claimed) : null) ?? TECHNICAL_CONTINUITY_TEXT_V1,
    response_type: responseType === 'technical_fallback' ? 'commercial_reply' : responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: 'AGENT_A_VALIDATION_EXHAUSTED',
    confidence: 1,
    retrieval_used: null,
  }
}

/**
 * The call intent is already known; only the callable destination is missing.
 * This is an action-boundary recovery, not a replacement sales script: the
 * model still owns the normal response whenever it is available.
 */
export function callPhoneRequiredFallback(claimed: ClaimedTurn): Decision {
  const allowed = claimed.policy.allowed_response_types
  const responseType = allowed.includes('commercial_reply')
    ? 'commercial_reply'
    : allowed.includes('clarification')
      ? 'clarification'
      : null

  if (!responseType) return suppress('CALL_PHONE_REQUIRED')

  return {
    schema_version: 3,
    intent: 'commercial',
    kind: 'reply',
    response: 'De acuerdo. Pásame el número completo con código de país y área, por ejemplo +54 9 11…, para poder llamarte 🙂',
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: ['telefono'],
    next_state: 'waiting_user',
    reason_code: 'CALL_PHONE_REQUIRED',
    confidence: 1,
    retrieval_used: null,
  }
}

export type BrainFailureReason =
  | 'timeout'
  | 'rate_limited'
  | 'invalid_schema'
  | 'policy_rejected'
  | 'catalog_unavailable'

/** Maps provider/policy codes only; customer text never participates. */
export function classifyBrainFailureReason(
  code: string,
  catalogAvailable: boolean,
): BrainFailureReason {
  if (!catalogAvailable) return 'catalog_unavailable'
  if (code === 'BRAIN_TIMEOUT' || code === 'BRAIN_OPENAI_TIMEOUT'
    || code === 'BRAIN_DEEPSEEK_TIMEOUT'
    || code === 'TimeoutError' || code === 'AbortError') return 'timeout'
  if (code === 'BRAIN_RATE_LIMITED' || code === 'BRAIN_DEEPSEEK_HTTP_429' || code === 'BRAIN_OPENAI_RATE_LIMITED'
    || code === 'BRAIN_DEEPSEEK_RATE_LIMITED'
    || code === 'GROQ_HTTP_429') return 'rate_limited'
  if (
    code === 'BRAIN_INVALID_SCHEMA'
    || code === 'BRAIN_INVALID_JSON'
    || code === 'BRAIN_OPENAI_INVALID_JSON'
    || code === 'BRAIN_OPENAI_INVALID_RESPONSE'
    || code === 'BRAIN_OPENAI_EMPTY_RESPONSE'
    || code === 'BRAIN_DEEPSEEK_INVALID_JSON'
    || code === 'BRAIN_DEEPSEEK_INVALID_RESPONSE'
    || code === 'BRAIN_DEEPSEEK_EMPTY_RESPONSE'
    || code === 'BRAIN_INVALID_RESPONSE'
    || code === 'BRAIN_EMPTY_RESPONSE'
  ) return 'invalid_schema'
  return 'policy_rejected'
}

/**
 * A state question has one canonical answer even when both model drafts were
 * rejected. Keep this deliberately narrow: it is not a second sales writer,
 * only a truthful rendering of the intake fields already present in the
 * claim. Every unrelated policy rejection still uses the technical floor.
 */
export function policyRejectedStateFallback(claimed: ClaimedTurn): Decision | null {
  if (!claimed.policy.allowed_response_types.includes('commercial_reply')) return null
  const currentBatch = normalizeCatalogGuidanceText(
    claimed.context.batch_messages.map((message) => message.content).join(' '),
  )
  const asksContactState = (
    /\b(?:tenes|tienes|guardaste|anotaste|registraste)\b.{0,24}\b(?:mis|los)\s+datos\b/u.test(currentBatch)
    || /\b(?:que|cuales)\s+datos\b.{0,24}\b(?:tenes|tienes|guardaste|anotaste|registraste)\b/u.test(currentBatch)
  )
  if (!asksContactState) return null

  const missing = claimed.contact_intake_missing ?? []
  const labels: Record<(typeof missing)[number], string> = {
    nombre: 'tu nombre',
    apellido: 'tu apellido',
    correo: 'tu correo',
    telefono: 'un teléfono completo con código de país y área',
  }
  const named = missing.map((field) => labels[field])
  const missingText = named.length <= 1
    ? named[0] ?? ''
    : `${named.slice(0, -1).join(', ')} y ${named.at(-1)}`
  const response = missing.length === 0
    ? 'Sí, los cuatro datos necesarios están completos. Seguimos con el próximo paso?'
    : `Todavía me ${missing.length === 1 ? 'falta' : 'faltan'} ${missingText}. Me ${missing.length === 1 ? 'lo' : 'los'} compartes?`

  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response,
    response_type: 'commercial_reply',
    business_action: null,
    memory_candidates: [],
    missing_information: [...missing],
    next_state: 'waiting_user',
    reason_code: 'BRAIN_FALLBACK_POLICY_REJECTED_CURRENT_STATE',
    confidence: 1,
    retrieval_used: null,
  }
}

export function modelUnavailableFallback(
  claimed: ClaimedTurn,
  brainFailureReason?: BrainFailureReason,
  reasonCode: ContinuityReasonCodeV1 = 'MODEL_UNAVAILABLE',
): Decision {
  if (claimed.deterministic_route === 'call_phone_required') {
    return callPhoneRequiredFallback(claimed)
  }
  const callContinuity = callOperationalContinuityFallback(claimed)
  if (callContinuity !== null) return callContinuity
  const allowed = claimed.policy.allowed_response_types
  if (!allowed.includes('commercial_reply')) return technicalFallback()
  const guidance = catalogGuidanceForTurn(claimed)
  const course = claimed.sales_context.course_of_interest?.trim()
  const latest = normalizeCatalogGuidanceText(
    claimed.context.batch_messages.at(-1)?.content ?? '',
  )
  const currentBatch = normalizeCatalogGuidanceText(
    claimed.context.batch_messages.map((message) => message.content).join(' '),
  )
  const businessName = claimed.business_context?.workspace.display_name?.trim() || 'StudyX'
  const socialResponse = /^hola+$/u.test(latest)
    ? `Hola! 😊 Soy parte del equipo de ${businessName}. Qué te gustaría aprender?`
    : /\b(?:quien sos|quienes son|con quien hablo|de donde me hablas)\b/u.test(latest)
      ? `Soy parte del equipo de ${businessName}. Estoy para orientarte y ayudarte a elegir una formación. Qué te gustaría aprender?`
      : /\b(?:como estas|todo bien|como va)\b/u.test(latest)
        ? `Bien, gracias! 😊 Qué te gustaría aprender o consultar?`
        : null
  const priceReply = groundedPriceReplyV1(claimed)
  if (priceReply) {
    return {
      schema_version: 4,
      intent: 'commercial',
      kind: 'reply',
      response: priceReply,
      response_type: 'commercial_reply',
      business_action: null,
      memory_candidates: [],
      missing_information: [],
      next_state: 'waiting_user',
      reason_code: brainFailureReason
        ? `BRAIN_FALLBACK_${brainFailureReason.toUpperCase()}`
        : reasonCode,
      confidence: 1,
      retrieval_used: null,
    }
  }
  const genericInformationRequest = /^(?:(?:quiero|necesito|busco|dame|pasame)\s+)?(?:toda\s+la\s+)?(?:informacion|info|detalles?)$/u.test(currentBatch)
  const response = socialResponse
    ?? (genericInformationRequest
      ? 'Consultas por un curso puntual o quieres ver opciones por área?'
      : guidance?.response)
    ?? (/\b(?:prefiero|quiero|sigamos|seguir|continuar)\b.{0,32}\b(?:chat|texto|sin llamada|no quiero llamada)\b/u.test(latest)
      ? 'Seguimos por chat, sin problema. Con qué parte de la compra quieres avanzar?'
      : /\b(?:cuanto\s+(?:sale|cuesta)|precio|costo|valor)\b/u.test(latest)
        ? course
          ? `Sigo con ${course}. Quieres que confirme el precio y los planes disponibles?`
          : 'De qué curso te interesa conocer el precio?'
      : /\b(?:caro|cara|presupuesto|conviene)\b/u.test(latest)
        ? 'Puedo ayudarte a ordenar la consulta según tu presupuesto. Qué te preocupa del precio?'
        : course
          ? `Sigo con ${course}. Qué aspecto quieres confirmar?`
          : TECHNICAL_CONTINUITY_TEXT_V1)
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response,
    response_type: 'commercial_reply',
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: brainFailureReason
      ? `BRAIN_FALLBACK_${brainFailureReason.toUpperCase()}`
      : reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

/** Normalized text. A question about «el plan de USD 25» is a price question too
 * (the amount is the customer's; only authorized prices are ever answered). */
function asksPriceOrPlanAmount(normalized: string): boolean {
  return /\b(?:cuanto\s+(?:sale|cuesta|vale|es)|precio|costo|valor|pago|pagar|cuotas?|forma\s+de\s+pago)\b/u.test(normalized)
    || /\bplan(?:es)?\s+de\s+(?:(?:usd|us|dolares?)?\s*\$?\s*)?\d/u.test(normalized)
}

/** A price question that is neither a payment report nor asked after checkout. */
function priceQuestionAnswerable(claimed: ClaimedTurn): boolean {
  const currentBatch = normalizeCatalogGuidanceText(
    claimed.context.batch_messages.map((message) => message.content).join(' '),
  )
  const paymentReport = /\b(?:ya\s+(?:pague|abone|transferi|hice\s+el\s+pago|realice\s+el\s+pago)|hice\s+el\s+pago|pague|no\s+puedo\s+pagar|comprobante|me\s+cobr\w*|reembolso|devolucion)\b/u
    .test(currentBatch)
  const stage = claimed.conversation_state_v1?.stage
  const postCheckout = stage === 'payment_link_sent' || stage === 'handoff' || stage === 'closed'
  return asksPriceOrPlanAmount(currentBatch) && !paymentReport && !postCheckout
}

/** Owner P0 (2026-11-03): a price or payment question is answered with the
 * canonical price and plans, never with a clarification. Only backend values;
 * never for a payment report or after checkout (architect review). */
export function groundedPriceReplyV1(claimed: ClaimedTurn): string | null {
  const priceAnswer = priceQuestionAnswerable(claimed) ? canonicalPriceLineV1(claimed) : null
  if (!priceAnswer) return null
  const course = claimed.sales_context.course_of_interest?.trim()
  // Canonical data only; no fixed closing question when a course is already in focus.
  return course ? `${course}: ${priceAnswer}` : `${priceAnswer} Qué curso te interesa?`
}

/** "El valor es USD 360 y lo puedes pagar en ..." from the backend snapshot only. */
function canonicalPriceLineV1(claimed: ClaimedTurn): string | null {
  const context = claimed.business_context
  if (!context?.prices_assertable) return null
  const options = context.workspace.payment_options
  if (options.length === 0) return null
  const amount = (value: string) => value.replace(/\.00$/u, '')
  const total = options[0]!.total
  const parts = options.map((option) => option.installments > 1
    ? `${option.installments} cuotas de ${option.total.currency} ${amount(option.installment_amount)}`
    : `un pago único de ${option.total.currency} ${amount(option.total.amount)}`)
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} o ${parts.at(-1)}`
  return `El valor es ${total.currency} ${amount(total.amount)} y lo puedes pagar en ${list}.`
}

function allowedTextFallback(claimed: ClaimedTurn, reasonCode: string): Decision {
  const callContinuity = callOperationalContinuityFallback(claimed)
  if (callContinuity !== null) return callContinuity
  const allowed = claimed.policy.allowed_response_types
  const responseType = allowed.includes('technical_fallback')
    ? 'technical_fallback'
    : allowed.includes('commercial_reply')
      ? 'commercial_reply'
      : null

  if (!responseType) return suppress(reasonCode)

  return {
    schema_version: 3,
    intent: 'unknown',
    kind: 'reply',
    response: TECHNICAL_CONTINUITY_TEXT_V1,
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

function advisorySensitiveFallback(
  claimed: ClaimedTurn,
  action: 'request_call_now' | 'send_payment_link',
): Decision {
  const allowed = claimed.policy.allowed_response_types
  const responseType = allowed.includes('clarification')
    ? 'clarification'
    : allowed.includes('commercial_reply')
      ? 'commercial_reply'
      : null
  if (!responseType) return suppress('MODEL_ADVISORY_ONLY')

  return {
    schema_version: 4,
    intent: 'commercial',
    kind: responseType === 'clarification' ? 'clarify' : 'reply',
    response: action === 'send_payment_link'
      ? 'Para enviarte el enlace correcto, confírmame qué curso y cuál de las tres opciones de pago eliges.'
      : 'Puedo seguir asesorándote por acá. Si quieres que gestionemos una llamada, pídemela de forma directa.',
    response_type: responseType,
    business_action: null,
    memory_candidates: [],
    missing_information: responseType === 'clarification'
      ? [action === 'send_payment_link' ? 'payment_authorization' : 'call_authorization']
      : [],
    next_state: 'waiting_user',
    reason_code: 'MODEL_ADVISORY_ONLY',
    confidence: 1,
    retrieval_used: null,
  }
}

/**
 * A language model may interpret and phrase a turn, but it never owns side
 * effects or commercial state. Deterministic routes are the only source of
 * executable actions. Sensitive model proposals are replaced with a useful
 * clarification; internal proposals are retained only as text and stripped.
 */
export function constrainModelToAdvisory(
  decision: Decision,
  claimed: ClaimedTurn,
): Decision {
  const action = decision.business_action
  if (action?.type === 'request_call_now' || action?.type === 'send_payment_link') {
    return advisorySensitiveFallback(claimed, action.type)
  }
  if (decision.response_type === 'call_offer' || decision.response_type === 'call_confirmation') {
    return advisorySensitiveFallback(claimed, 'request_call_now')
  }
  if (action === null) return decision
  return {
    ...decision,
    business_action: null,
    reason_code: 'MODEL_ADVISORY_ONLY',
  }
}

/**
 * Deterministic downgrade for a `send_payment_link` the current batch cannot
 * authorize. Uses only the three canonical plan families by name (no amounts:
 * amounts must come from the snapshot, and this text is static by design).
 */
function paymentPlanClarification(claimed: ClaimedTurn, reasonCode: string): Decision {
  const allowed = claimed.policy.allowed_response_types
  if (!allowed.includes('clarification')) return allowedTextFallback(claimed, reasonCode)
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'clarify',
    response:
      'Para enviarte el link de pago necesito que me confirmes cuál de las tres opciones prefieres: 12 cuotas mensuales, 6 cuotas mensuales o un pago único. ¿Con cuál avanzamos?',
    response_type: 'clarification',
    business_action: null,
    memory_candidates: [],
    missing_information: ['payment_plan_choice'],
    next_state: 'waiting_user',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

function paymentCourseClarification(claimed: ClaimedTurn): Decision {
  const reasonCode = 'OFFERING_REQUIRED'
  const allowed = claimed.policy.allowed_response_types
  if (!allowed.includes('clarification')) return allowedTextFallback(claimed, reasonCode)
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'clarify',
    response: 'Antes de enviarte el link, confírmame por favor qué curso quieres comprar.',
    response_type: 'clarification',
    business_action: null,
    memory_candidates: [],
    missing_information: ['course_of_interest'],
    next_state: 'waiting_user',
    reason_code: reasonCode,
    confidence: 1,
    retrieval_used: null,
  }
}

// Two tiers on purpose: multi-word salutations (buen día, buenas tardes…)
// are unambiguous and may be followed by anything, but the bare one-word
// forms (hola, buenas) only count as a salutation when punctuation follows.
// A bare `buenas\s+` would eat the first word of legitimate replies like
// "Buenas noticias, el diplomado…" → "noticias, el diplomado…".
const LEADING_GREETING =
  /^(?:[¡¿\s]*)?(?:(?:buen\s+d[ií]a|buenas\s+tardes|buenas\s+noches)(?:\s*[,!:.—-]\s*|\s+)|(?:hola|buenas)\s*[,!:.—-]\s*)/iu

function withoutRepeatedGreeting(response: string, claimed: ClaimedTurn): string {
  if (claimed.context.recent_turns.length === 0) return response
  const continuation = response.replace(LEADING_GREETING, '').trim()
  return continuation.length > 0 ? continuation : response
}

function normalizeCatalogText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim()
}

function courseNameFromKnowledgeTitle(title: string): string | null {
  const match = title.match(/^(?:manual\s+studyx|studyx|curso|temario)\s*(?:—|-|:)\s*(.+)$/iu)
  const name = match?.[1]?.trim() ?? ''
  return name.length > 0 && name.length <= 128 ? name : null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

const GENERIC_COURSE_WORDS = new Set([
  'curso', 'introduccion', 'especialista', 'profesional', 'orientado',
  'diseno', 'interiores', 'integral', 'formacion', 'programa',
])

function uniqueCourseAliasMatch(
  sourceText: string,
  canonicalNames: readonly string[],
): { displayName: string; sourceQuote: string } | null {
  const owners = new Map<string, Set<string>>()
  for (const displayName of canonicalNames) {
    for (const rawToken of displayName.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
      const token = normalizeCatalogText(rawToken)
      if (token.length < 5 || GENERIC_COURSE_WORDS.has(token)) continue
      const current = owners.get(token) ?? new Set<string>()
      current.add(displayName)
      owners.set(token, current)
    }
  }
  const sourceTokens = [...sourceText.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({
    raw: match[0],
    normalized: normalizeCatalogText(match[0]),
    start: match.index,
    end: match.index + match[0].length,
  }))
  const scores = new Map<string, number>()
  const matchesByOwner = new Map<string, typeof sourceTokens>()
  for (const source of sourceTokens) {
    const sourceToken = source.normalized
    if (sourceToken.length < 4 || GENERIC_COURSE_WORDS.has(sourceToken)) continue
    const possibleOwners = new Set<string>()
    for (const [catalogToken, tokenOwners] of owners) {
      const fuzzyMatch = sourceToken === catalogToken
        || (sourceToken.length >= 4 && catalogToken.length >= 4
          && (sourceToken.startsWith(catalogToken.slice(0, 4))
            || catalogToken.startsWith(sourceToken.slice(0, 4))))
      if (fuzzyMatch) for (const owner of tokenOwners) possibleOwners.add(owner)
    }
    for (const displayName of possibleOwners) {
      scores.set(displayName, (scores.get(displayName) ?? 0) + 1)
      matchesByOwner.set(displayName, [...(matchesByOwner.get(displayName) ?? []), source])
    }
  }
  const ranked = [...scores.entries()].sort((left, right) => right[1] - left[1])
  if (ranked.length === 0 || (ranked[1]?.[1] ?? 0) === ranked[0][1]) return null
  const [displayName, winningScore] = ranked[0]
  const hasUniqueExactToken = sourceTokens.some((source) => {
    const exactOwners = owners.get(source.normalized)
    return exactOwners?.size === 1 && exactOwners.has(displayName)
  })
  if (winningScore < 2 && !hasUniqueExactToken) return null
  const matchingTokens = matchesByOwner.get(displayName) ?? []
  if (matchingTokens.length === 0) return null
  const first = matchingTokens[0]
  const last = matchingTokens[matchingTokens.length - 1]
  const sourceQuote = sourceText.slice(first.start, last.end)
  return { displayName, sourceQuote }
}

function withDeterministicCourseMemory(decision: Decision, claimed: ClaimedTurn): Decision {
  // An opt-out acknowledgement may never create or refresh commercial
  // memory, even when the same batch names a course before asking to stop.
  if (decision.intent === 'opt_out') return decision

  const canonicalCourseNames = [
    ...(claimed.business_context?.offerings.map((offering) => offering.display_name) ?? []),
    ...claimed.context.knowledge_base
      .map((item) => courseNameFromKnowledgeTitle(item.title))
      .filter((name): name is string => Boolean(name)),
  ]
  const distinctCanonicalNames = [...new Set(canonicalCourseNames)]
  if (distinctCanonicalNames.length === 0) return decision
  const matches: Array<{ displayName: string; sourceQuote: string; sourceText: string }> = []
  const nonSelectionExperienceContext =
    /\b(?:nunca|sin)\b.{0,40}\b(?:trabaje|experiencia|use|hice|estudie|vendi)\w*\b/u
  for (const message of claimed.context.batch_messages) {
    if (message.message_type !== 'text') continue
    const normalizedMessage = normalizeCatalogText(message.content)
    let literalMatches = 0
    for (const displayName of distinctCanonicalNames) {
      const normalizedName = normalizeCatalogText(displayName)
      if (normalizedName.length > 0 && normalizedMessage.includes(normalizedName)) {
        const literalCourseName = message.content.match(
          new RegExp(escapeRegExp(displayName), 'iu'),
        )?.[0]
        if (literalCourseName) {
          matches.push({ displayName, sourceQuote: literalCourseName, sourceText: message.content })
          literalMatches += 1
        }
      }
    }
    if (literalMatches === 0 && !nonSelectionExperienceContext.test(normalizedMessage)) {
      const alias = uniqueCourseAliasMatch(message.content, distinctCanonicalNames)
      if (alias) matches.push({ ...alias, sourceText: message.content })
    }
  }
  const distinct = [...new Map(matches.map((match) => [match.displayName, match])).values()]
  if (distinct.length !== 1) return decision
  const selected = distinct[0]
  const normalizedSource = normalizeCatalogText(selected.sourceText)
  if (/\b(?:ya )?no me (?:interesa|sirve|quiero)\b/u.test(normalizedSource)) return decision

  return {
    ...decision,
    memory_candidates: [
      ...decision.memory_candidates.filter(
        (candidate) => !(
          candidate.type === 'study_goal'
          && (
            candidate.key === 'course_interest'
            || candidate.key === 'course_of_interest'
            || candidate.key === 'course_enrollment'
            || candidate.key === 'target_course'
          )
        ),
      ),
      {
        type: 'study_goal',
        key: 'target_course',
        value: selected.sourceQuote,
        source_quote: selected.sourceQuote,
        confidence: 1,
      },
    ],
  }
}

type LiteralMemoryCandidate = Decision['memory_candidates'][number]

const LITERAL_PERSONAL_MEMORY_PATTERNS: ReadonlyArray<{
  readonly type: LiteralMemoryCandidate['type']
  readonly key: string
  readonly pattern: RegExp
}> = [
  {
    type: 'constraint',
    key: 'schedule_constraint',
    pattern: /\b(turnos?\s+rotativos?\s+y\s+s[oó]lo\s+puedo\s+estudiar\s+de\s+noche)\b/iu,
  },
  {
    type: 'constraint',
    key: 'budget_constraint',
    pattern: /\b(presupuesto\s+muy\s+ajustado)\b/iu,
  },
  {
    type: 'contact_preference',
    key: 'preferred_contact_channel',
    pattern: /\b(prefiero\s+seguir\s+por\s+texto\s+y\s+sin\s+llamadas)\b/iu,
  },
  {
    type: 'objection',
    key: 'experience_concern',
    pattern: /\b((?:no\s+tener|sin)\s+experiencia\s+previa)\b/iu,
  },
]

/**
 * Clear, literal customer facts must survive deterministic commercial routes
 * and model timeouts. This only proposes grounded memory candidates; the
 * backend still applies the structural/sensitive-data admission policy before
 * anything reaches selected_memories.
 */
function withLiteralPersonalMemories(decision: Decision, claimed: ClaimedTurn): Decision {
  if (decision.intent === 'opt_out') return decision
  const derived: LiteralMemoryCandidate[] = []
  for (const message of claimed.context.batch_messages) {
    if (message.message_type !== 'text') continue
    for (const rule of LITERAL_PERSONAL_MEMORY_PATTERNS) {
      const sourceQuote = message.content.match(rule.pattern)?.[1]?.trim()
      if (!sourceQuote) continue
      derived.push({
        type: rule.type,
        key: rule.key,
        value: sourceQuote,
        source_quote: sourceQuote,
        confidence: 1,
      })
    }
  }
  if (derived.length === 0) return decision
  const merged = new Map<string, LiteralMemoryCandidate>()
  for (const candidate of [...decision.memory_candidates, ...derived]) {
    merged.set(`${candidate.type}:${candidate.key}:${normalizeCatalogText(candidate.value)}`, candidate)
  }
  return { ...decision, memory_candidates: [...merged.values()].slice(0, 10) }
}

function withDeterministicMemories(decision: Decision, claimed: ClaimedTurn): Decision {
  return withLiteralPersonalMemories(withDeterministicCourseMemory(decision, claimed), claimed)
}

function canonicalPaymentOfferingCode(claimed: ClaimedTurn): string | null {
  const offerings = claimed.business_context?.offerings ?? []
  if (offerings.length === 0) return null

  const resolution = claimed.catalog_resolution
  if (resolution.kind === 'exact') {
    const resolved = offerings.find((offering) => (
      offering.code === resolution.offeringCode
      && normalizeCatalogText(offering.display_name)
        === normalizeCatalogText(resolution.displayName)
    ))
    return resolved?.code ?? null
  }

  if (resolution.kind !== 'no_catalog_intent') return null
  const rememberedCourse = claimed.sales_context.course_of_interest
  const rememberedOfferingCode = claimed.sales_context.offering_code
  if (rememberedOfferingCode) {
    const rememberedOffering = offerings.find((offering) => (
      offering.code === rememberedOfferingCode
      && (!rememberedCourse
        || normalizeCatalogText(offering.display_name) === normalizeCatalogText(rememberedCourse))
    ))
    if (rememberedOffering) return rememberedOffering.code
  }
  if (!rememberedCourse) return null
  const normalizedCourse = normalizeCatalogText(rememberedCourse)
  const matches = offerings.filter(
    (offering) => normalizeCatalogText(offering.display_name) === normalizedCourse,
  )
  return matches.length === 1 ? matches[0].code : null
}

/**
 * Local validation, run before the decision ever leaves this process. Next.js
 * re-validates all of it and holds final authority; doing it here as well is
 * what keeps a bad decision from consuming a turn and a network round trip.
 */
export function applyDecisionPolicy(decision: Decision, claimed: ClaimedTurn): Decision {
  if (decision.kind === 'suppress') return suppress(decision.reason_code)

  const response = decision.response
  const responseType = decision.response_type
  if (!response || !responseType) {
    return allowedTextFallback(claimed, 'INVALID_DECISION_SHAPE')
  }
  let effectiveResponseType = responseType

  // The backend correctly requires a structured missing field for a true
  // clarification. Some model/provider outputs ask a conversational question
  // while leaving that list empty; preserve their exact prose as a normal
  // commercial reply instead of sending an invalid contract that strands the
  // claimed batch. If commercial prose is not allowed, fail silently rather
  // than substituting canned copy.
  if (decision.kind === 'clarify' && decision.missing_information.length === 0) {
    if (!(claimed.policy.allowed_response_types as string[]).includes('commercial_reply')) {
      return suppress('INVALID_CLARIFICATION')
    }
    decision = {
      ...decision,
      kind: 'reply',
      response_type: 'commercial_reply',
    }
    effectiveResponseType = 'commercial_reply'
  }
  const standardResponseAllowed = (claimed.policy.allowed_response_types as string[])
    .includes(effectiveResponseType)
  const callResponseAllowed =
    (decision.response_type === 'call_offer'
      && claimed.sales_context.allowed_actions.includes('offer_call'))
    || (decision.response_type === 'call_confirmation'
      && claimed.sales_context.allowed_actions.includes('request_call_now'))

  if (!standardResponseAllowed && !callResponseAllowed) {
    return allowedTextFallback(claimed, 'RESPONSE_TYPE_NOT_ALLOWED')
  }

  // Local mirror of the backend's payment-choice rule (spec §4.1): a
  // send_payment_link whose CURRENT batch does not deterministically name
  // exactly the same plan would be refused by Next.js with a 422 and leave
  // the customer in silence. Downgrade it here to an explicit clarification:
  // no link goes out, but the turn always answers (P0, informe 2026-08-23).
  if (decision.business_action?.type === 'send_payment_link') {
    const batchMessages = claimed.context.batch_messages.map((message) => ({ content: message.content }))
    const currentIntent = classifyCurrentPaymentIntent(batchMessages)
    const previousInbound = [...claimed.context.recent_turns]
      .reverse()
      .find((turn) => turn.direction === 'inbound')
    const resumesDeferredSelection = currentIntent.kind === 'resume'
      && previousInbound !== undefined
      && hasTemporalPaymentDeferral([{ content: previousInbound.content }])
    const authorizedPlan = currentIntent.kind === 'direct'
      ? currentIntent.planCode ?? claimed.sales_context.selected_payment_plan
      : resumesDeferredSelection
        ? claimed.sales_context.selected_payment_plan
        : null
    if (authorizedPlan !== decision.business_action.plan_code) {
      return withDeterministicMemories(paymentPlanClarification(
        claimed,
        authorizedPlan === null ? 'AMBIGUOUS_OR_ABSENT_CHOICE' : 'PLAN_MISMATCH'
      ), claimed)
    }

    const offeringCode = canonicalPaymentOfferingCode(claimed)
    if (!offeringCode) {
      return withDeterministicMemories(paymentCourseClarification(claimed), claimed)
    }
    decision = {
      ...decision,
      business_action: {
        ...decision.business_action,
        offering_sku: offeringCode,
      },
    }
  }

  return withDeterministicMemories({
    ...decision,
    // Keep every customer-visible route consistent with the WhatsApp voice,
    // including deterministic and recovery copy that does not pass through
    // the Agent A proposal normalizer.
    response: withoutRepeatedGreeting(response, claimed).replace(/[¿¡]/gu, ''),
  }, claimed)
}
