import { isZelleEnabled } from '@/features/payments/domain/zelle';
import { declineQuoteInBatchV1, priceObservationQuoteInBatchV1, PURCHASE_DECLINE_MEMORY_KEY } from '@/shared/conversation/deterministic-sales-rules';
import { isShortAcknowledgementAffirmative, matchesCurrentAvailabilityEvidence } from '@/shared/conversation/call-availability';
import { isLiveAppointmentAcceptance } from '@/features/calls/domain/call-appointments';
import type { BusinessContextView, CatalogIndexView } from '@/features/orchestration/domain/business-context';
import type { DecisionV4 } from '@/features/orchestration/domain/decision-v4';
import type { ProtectedFactRef } from '@/features/orchestration/domain/egress-guard';
import {
  materializeCanonicalCatalogFacts,
  singleCanonicalOfferingReferenceV1,
} from '@/features/orchestration/domain/canonical-offering-egress';
import type { OrchestrationStore, RecentTurn } from '@/features/orchestration/ports/orchestration-store';
import { activeSessionRecentTurnsV1, deriveConversationCourseFocusV1 } from '@/features/orchestration/domain/course-focus';
import {
  classifyBatchSalesSignal,
} from '@/features/orchestration/domain/sales-signal';
import { loadConversationSessionConfig } from '@/lib/config';
import type { AgentAProposedActionV1, AgentATurnProposalV1 } from '../domain/agent-a-brain';
import { claimsProgramSendNowV1 } from '@/shared/conversation/program-send-claim';
import type { BonusMotiveV1 } from '@/shared/conversation/bonus-motive';
import { authorizeAgentTurnV2 } from '../domain/agent-turn-policy-v2';
import {
  buildCanonicalFactRegistry,
  TEMPORARY_TEST_PAYMENT_FACT_ID,
} from '../domain/canonical-fact-registry';
import type {
  CanonicalFactV1,
  ConversationStateTransitionV1,
} from '../domain/conversation-pipeline';
import {
  createDefaultConversationStateV1,
  effectiveConversationStateV1,
  type ContactIntakeV1,
} from '../domain/conversation-planner';
import {
  customerResumesCommercialFlowAfterCallV1,
  reconcileTerminalCallStateV1,
} from '../domain/call-lifecycle-reconciliation';
import { pruneCallDispatchClaimsV1 } from '@/shared/conversation/call-dispatch-claim';
import { claimsImmediateCallDispatchV1, claimsImmediatePaymentLinkDelivery, solicitsACall } from '../domain/operational-promise-guard';
import type { ConversationStateStoreV1 } from '../ports/conversation-state-store';
import type { PaymentVerificationV1 } from '@/features/payments/application/read-payment-verification';
import type { CourseBonusCapabilityV1 } from '@/features/promotions/application/read-course-bonus-capability';
import { evaluateSupportIssueV1, type SupportIssueKindV1 } from '@/shared/conversation/support-hold';
import { claimsUnverifiedCallProgressV1 } from '@/shared/conversation/call-progress-claim';
import {
  evaluateCallIntakeReadinessV1,
  paymentGateIntakeV1,
  type CallIntakeReadinessV1,
} from '@/features/calls/domain/call-intake-readiness';

export class AgentTurnV2RejectedError extends Error {
  readonly code = 'AGENT_TURN_V2_REJECTED';

  constructor(
    readonly reasons: readonly string[],
    readonly rejectionSubjects: readonly string[] = [],
  ) {
    super(`AGENT_TURN_V2_REJECTED:${reasons.join(',')}`);
    this.name = 'AgentTurnV2RejectedError';
  }
}

export interface AgentActionRejectionV1 {
  readonly action: 'request_call_now' | 'send_zelle_instructions' | 'send_payment_link' | 'send_test_payment_link'
    | 'schedule_price_objection_checkin' | 'request_promotion_review' | 'offer_course_bonus' | 'accept_promotion'
    | 'send_course_program';
  readonly status: 'needs_input' | 'rejected';
  readonly code: string;
  readonly codes: readonly string[];
  readonly missing_fields: readonly string[];
  readonly canonical_data: {
    readonly offering_code: string | null;
    readonly payment_plan: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  };
  readonly retryable: boolean;
}

function actionRejectionV1(input: {
  readonly action: AgentActionRejectionV1['action'];
  readonly codes: readonly string[];
  readonly missing_fields: readonly string[];
  readonly offering_code: string | null;
  readonly payment_plan: 'monthly_12' | 'monthly_6' | 'one_time' | null;
}): AgentActionRejectionV1 {
  const codes = [...new Set(input.codes)];
  return {
    action: input.action,
    status: input.missing_fields.length > 0 || codes.includes('MISSING_INTAKE')
      || codes.includes('PLAN_NOT_SELECTED') ? 'needs_input' : 'rejected',
    code: codes[0] ?? 'ACTION_NOT_AUTHORIZED',
    codes,
    missing_fields: [...new Set(input.missing_fields)],
    canonical_data: {
      offering_code: input.offering_code,
      payment_plan: input.payment_plan,
    },
    retryable: false,
  };
}

function renderDecimal(amount: string): string {
  return amount.replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '');
}

function protectedFactsFromCitations(input: {
  readonly facts: readonly CanonicalFactV1[];
  readonly authorized_fact_ids: readonly string[];
  readonly business_context: BusinessContextView | null;
}): ProtectedFactRef[] {
  const authorized = new Set(input.authorized_fact_ids);
  const result: ProtectedFactRef[] = [];
  for (const fact of input.facts) {
    if (!authorized.has(fact.id)) continue;
    if (fact.id === TEMPORARY_TEST_PAYMENT_FACT_ID) {
      result.push({ kind: 'price', value: 'USD 0.50' });
      result.push({ kind: 'price', value: 'USD 0,50' });
    }
    if (fact.kind === 'offering_duration') result.push({ kind: 'duration', value: fact.value });
    if (fact.kind === 'offering_modality') result.push({ kind: 'modality', value: fact.value });
    if (fact.kind === 'payment_plan_price') result.push({ kind: 'price', value: fact.value });
    if (fact.kind === 'payment_plan_label' && fact.payment_plan) {
      const option = input.business_context?.workspace.payment_options.find(
        (candidate) => candidate.code === fact.payment_plan,
      );
      if (option) {
        result.push({
          kind: 'price',
          value: `${option.total.currency} ${renderDecimal(option.installment_amount)}`,
        });
      }
    }
  }
  return result;
}

function uniqueProtectedFacts(facts: readonly ProtectedFactRef[]): ProtectedFactRef[] {
  return [...new Map(facts.map((fact) => [`${fact.kind}\u0000${fact.value}`, fact])).values()];
}

function responseType(input: {
  readonly proposal: AgentATurnProposalV1;
  readonly response: string;
}): DecisionV4['response_type'] {
  if (input.proposal.proposed_action.type === 'request_call_now') return 'call_confirmation';
  // The promotion is the committed effect; an optional invitation remains
  // authored conversation and its existing state transition still applies.
  if (input.proposal.proposed_action.type === 'offer_course_bonus') return 'commercial_reply';
  const declaredOffer = input.proposal.response.call_offer;
  if ((declaredOffer && solicitsACall(declaredOffer, true)) || solicitsACall(input.response)) return 'call_offer';
  if (input.proposal.move.move === 'greeting') return 'social_reply';
  return 'commercial_reply';
}

function decisionFromAuthorizedTurn(input: {
  readonly proposal: AgentATurnProposalV1;
  readonly response: string;
  readonly selected_offering_code: string | null;
}): DecisionV4 {
  const action = input.proposal.proposed_action;
  const businessAction: DecisionV4['business_action'] = action.type === 'request_call_now'
    ? {
        type: 'request_call_now', reason: action.reason,
        ...(input.selected_offering_code ? { course_of_interest: input.selected_offering_code } : {}),
        ...(input.proposal.call_destination ? { call_destination: input.proposal.call_destination } : {}),
      }
    : action.type === 'send_zelle_instructions'
      ? { type: 'send_zelle_instructions', offering_sku: action.offering_code, plan_code: 'one_time',
          channel_selection: action.channel_selection, ...(action.promotion_code ? { promotion_code: action.promotion_code } : {}) }
    : action.type === 'send_payment_link'
      ? {
          type: 'send_payment_link', offering_sku: action.offering_code, plan_code: action.payment_plan,
          ...(action.promotion_code ? { promotion_code: action.promotion_code } : {}),
        }
      : action.type === 'send_test_payment_link'
        ? { type: 'send_test_payment_link', offering_sku: action.offering_code }
        : action.type === 'schedule_price_objection_checkin'
          ? action
          : action.type === 'offer_course_bonus'
            // The motive is validated in memory and rechecked in the bonus
            // transaction; the persisted business_action keeps only identity.
            ? { type: 'offer_course_bonus', interest_offering_code: action.interest_offering_code,
                bonus_offering_code: action.bonus_offering_code }
          : action.type === 'request_promotion_review'
            ? action
            : action.type === 'accept_promotion'
              ? action
              : action.type === 'send_course_program'
                ? { type: 'send_course_program', offering_code: action.offering_code }
                : null;
  return {
    schema_version: 4,
    intent: input.proposal.move.move === 'greeting'
      ? 'social'
      : input.proposal.move.move === 'decline_call' || input.proposal.move.move === 'decline_purchase'
        ? 'commercial_decline'
        : 'commercial',
    kind: 'reply',
    response: input.response,
    response_type: responseType(input),
    confidence: input.proposal.move.confidence,
    reason_code: 'AGENT_A_PLANNERLESS_V2',
    business_action: businessAction,
    memory_candidates: [...input.proposal.memory_candidates],
    missing_information: [],
    next_state: input.proposal.move.move === 'decline_purchase' ? 'completed' : 'waiting_user',
    retrieval_used: null,
  };
}

/**
 * Backend preparation for a model-owned turn. It reloads authority and may
 * accept or reject the proposal, but never chooses the response goal or
 * rewrites the model's customer-facing language.
 */
export async function prepareAgentTurnV2(input: {
  readonly turn: {
    readonly id: string;
    readonly workspace_id: string;
    readonly conversation_id: string;
    readonly contact_id: string;
  };
  readonly workspace_slug: string;
  readonly current_customer_messages?: readonly string[];
  /** Server-derived physical ids and delivered checkpoint, never model flags. */
  readonly current_customer_ids?: readonly string[];
  readonly delivered_availability_checkpoint?: boolean;
  /** The last delivered outbound text actually asked the availability question. */
  readonly delivered_availability_question?: boolean;
  /** Internal server snapshot, never accepted from the model/wire proposal. */
  readonly course_focus_context?: {
    readonly recent_turns: readonly RecentTurn[];
    readonly batch_started_at: string;
  };
  readonly proposal: AgentATurnProposalV1;
  /** Retain semantic state while a model continuation cannot execute effects. */
  readonly conversation_only?: boolean;
  /** Server-verified evidence of the latest appointment reminder, never from the model. */
  readonly live_call_appointment?: boolean;
  readonly reply_to_chat_followup?: boolean;
  /** Original explicit request, retained only as semantic evidence by a continuation. */
  readonly requested_action?: AgentAProposedActionV1;
  readonly operational_continuity?: 'call_consent_revoked';
  /** Production Agent A keeps semantic checks diagnostic-only. */
  readonly semantic_rejections?: 'blocking' | 'advisory';
  readonly business_context: BusinessContextView | null;
  readonly catalog_index: CatalogIndexView | null;
  /** Canonical knowledge rows reloaded by the backend from cited fact IDs. */
  readonly authorized_knowledge_facts?: readonly CanonicalFactV1[];
  readonly course_bonus_capability?: CourseBonusCapabilityV1;
  readonly course_programs?: { readonly available_offering_codes: readonly string[]; readonly sent_offering_codes: readonly string[] };
}, deps: {
  readonly state_store: Pick<ConversationStateStoreV1, 'load'>;
  readonly call_facts?: Pick<OrchestrationStore, 'loadClaimedCallFacts'>;
  readonly contact_intake?: (contactId: string) => Promise<ContactIntakeV1>;
  readonly call_intake_readiness?: (
    contactId: string,
    conversationId: string,
  ) => Promise<CallIntakeReadinessV1>;
  readonly payment_verification?: (input: {
    call_offer_conversation_id?: string;
    workspace_slug: string;
    contact_id: string;
    offering_code?: string | null;
    plan_code?: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  }) => Promise<PaymentVerificationV1 | null>;
  /** True when the sale of that course has a processing, paid, reconciling or uncertain payment. */
  readonly checkout_locked?: (input: { contact_id: string; conversation_id: string; offering_code: string }) => Promise<boolean>;
  /** True while the contact has an open support hold (a student with an unresolved problem). */
  readonly support_hold?: (contactId: string) => Promise<boolean>;
  /** Deterministic student: a payment verified by the signed provider webhook. */
  readonly is_student?: (contactId: string) => Promise<boolean>;
  readonly now?: () => number;
}): Promise<{
  readonly decision: DecisionV4;
  readonly response_messages: readonly string[];
  readonly transition: ConversationStateTransitionV1;
  readonly before_call_invitation?: Pick<ConversationStateTransitionV1, 'call_offer_status' | 'awaiting_reply' | 'call_preference'>;
  readonly authorized_offering_code: string | null;
  readonly authorized_payment_plan: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  readonly authorized_protected_facts: readonly ProtectedFactRef[];
  readonly chat_followup: NonNullable<AgentATurnProposalV1['chat_followup']> | null;
  readonly action_rejection: AgentActionRejectionV1 | null;
  readonly discussed_offering_code: string | null;
  readonly commercial_interest_offering_code: string | null;
  readonly records_price_objection: boolean;
  /** Rule A: accept the offered direct package before reserving the link. */
  readonly auto_accept_promotion: boolean;
  /** A terminal sale followed by generic catalog browsing starts without the old promotion focus. */
  readonly resets_promotion_context: boolean;
  /** Explicit course switch retires open packages and prior unpaid intents. */
  readonly abandons_course_bonus_offer: boolean;
  /** The authorized offer_course_bonus motive and declared moves, for the transactional recheck. */
  readonly bonus_motive: { readonly motive: BonusMotiveV1; readonly declared_moves: readonly string[] } | null;
  /** A validated support problem to open or close with this commit; null when none was proposed or the evidence failed. */
  readonly support_issue: {
    readonly action: 'open' | 'resolve'; readonly kind: SupportIssueKindV1;
    readonly source_message_id: string; readonly source_quote: string;
  } | null;
  /** The sales effects of this turn were withdrawn because the support problem is (or just became) open. */
  readonly support_hold_active: boolean;
}> {
  const nowMs = deps.now?.() ?? Date.now();
  const holdOpenBefore = await deps.support_hold?.(input.turn.contact_id) ?? false;
  // The model proposes; the backend decides. The quote must be in the current batch, the contact must be a
  // verified student (or declare being one with a problem) and a payment failure before buying never opens it.
  const proposedIssue = input.proposal.support_issue ?? null;
  const supportEvaluation = proposedIssue === null ? null : evaluateSupportIssueV1({
    issue: proposedIssue,
    batch: (input.current_customer_ids ?? []).map((id, i) => ({ id, text: input.current_customer_messages?.[i] ?? '' })),
    is_student: holdOpenBefore || await deps.is_student?.(input.turn.contact_id) === true,
  });
  const supportIssue = proposedIssue !== null && supportEvaluation?.accepted === true
    && (proposedIssue.status === 'open' || holdOpenBefore)
    ? { action: proposedIssue.status === 'open' ? 'open' as const : 'resolve' as const, kind: supportEvaluation.kind,
        source_message_id: proposedIssue.source_message_id, source_quote: proposedIssue.source_quote.trim() } : null;
  // Resolving never frees the very turn that resolves it: sales effects resume on the next one.
  const supportHoldActive = holdOpenBefore || supportIssue?.action === 'open';
  const [loaded, callFacts, contactIntake, strictCallIntakeReadiness] = await Promise.all([
    deps.state_store.load(input.workspace_slug, input.turn.conversation_id, input.turn.contact_id),
    deps.call_facts?.loadClaimedCallFacts({
      conversation_id: input.turn.conversation_id,
      contact_id: input.turn.contact_id,
    }) ?? Promise.resolve(null),
    deps.contact_intake?.(input.turn.contact_id) ?? Promise.resolve(undefined),
    deps.call_intake_readiness?.(input.turn.contact_id, input.turn.conversation_id)
      ?? Promise.resolve(undefined),
  ]);
  const callIntakeReadiness = strictCallIntakeReadiness ?? evaluateCallIntakeReadinessV1({
    intake: contactIntake ?? { nombre: null, apellido: null, correo: null, telefono: null },
    // A stored email alone never proves customer-written WhatsApp provenance.
    email_evidence: null,
  });
  const sessionState = loaded
    ? effectiveConversationStateV1(
        loaded,
        nowMs,
        loadConversationSessionConfig().sessionIdleMs,
      )
    : createDefaultConversationStateV1(input.turn);
  const currentCustomerMessages = input.current_customer_messages ?? [];
  const salesSignal = classifyBatchSalesSignal(
    currentCustomerMessages,
    { pendingCallReply: !input.reply_to_chat_followup && (input.live_call_appointment === true || sessionState.awaiting_reply === 'call_or_chat') },
  );
  if (input.operational_continuity === 'call_consent_revoked'
    && (salesSignal.type !== 'call_decline' || input.conversation_only !== true
      || input.proposal.move.move !== 'decline_call' || input.proposal.proposed_action.type !== 'none'
      || input.proposal.move.secondary_moves.length > 0 || input.proposal.move.course_reference !== undefined
      || input.proposal.move.payment_plan !== undefined || (input.proposal.profile_updates?.length ?? 0) > 0
      || (input.proposal.profile_requests?.length ?? 0) > 0 || input.proposal.memory_candidates.length > 0)) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'], ['call_revocation_outdated']);
  }
  const state = callFacts === null
    ? sessionState
    : reconcileTerminalCallStateV1(sessionState, callFacts, {
        current_customer_signal: salesSignal.type,
        current_customer_resumes_commercial_flow:
          customerResumesCommercialFlowAfterCallV1(currentCustomerMessages),
      });
  const confirmsLiveAppointment = input.live_call_appointment === true && isLiveAppointmentAcceptance(currentCustomerMessages);
  const awaitingCallAvailability = !input.reply_to_chat_followup && (confirmsLiveAppointment || (state.call_preference === 'call'
    && state.call_offer_status === 'accepted'
    && state.awaiting_reply === 'call_or_chat'));
  const paymentVerification = await deps.payment_verification?.({
    ...(state.stage === 'payment_link_sent' ? {call_offer_conversation_id: input.turn.conversation_id} : {}),
    workspace_slug: input.workspace_slug, contact_id: input.turn.contact_id,
    offering_code: state.selected_offering_code, plan_code: state.selected_payment_plan,
  }) ?? null;
  const registry = buildCanonicalFactRegistry({
    business_context: input.business_context,
    catalog_index: input.catalog_index,
  });
  const canonicalOfferingCodes = new Set(
    (input.catalog_index?.offerings ?? input.business_context?.offerings ?? []).map((offering) => offering.code),
  );
  const supplementalFacts = (input.authorized_knowledge_facts ?? []).filter((fact) => (
    fact.kind === 'offering_syllabus'
    && fact.source === 'knowledge_base'
    && /^knowledge-source:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(fact.id)
    && fact.offering_code !== undefined
    && canonicalOfferingCodes.has(fact.offering_code)
    && !registry.facts.has(fact.id)
  ));
  const facts = [...registry.facts.values(), ...supplementalFacts];
  const offerings = (input.catalog_index?.offerings ?? input.business_context?.offerings ?? []).map(
    (offering) => ({
      code: offering.code,
      display_name: offering.display_name,
      aliases: offering.aliases,
    }),
  );
  const mentionFocus = deriveConversationCourseFocusV1({
    currentMessageTexts:currentCustomerMessages,
    recentTurns:activeSessionRecentTurnsV1(input.course_focus_context?.recent_turns ?? [],
      [{created_at:input.course_focus_context?.batch_started_at ?? new Date(nowMs).toISOString()}],
      loadConversationSessionConfig().sessionIdleMs),
    catalogIndex:input.catalog_index ?? (input.business_context ? {
      as_of:input.business_context.as_of,
      offerings_total:offerings.length+input.business_context.offerings_truncated,
      offerings:input.business_context.offerings.map(offering=>({
        code:offering.code,display_name:offering.display_name,aliases:offering.aliases,academy:offering.academy,
      })),
      injection_suspected_count:input.business_context.injection_suspected_count,
    } : null),
  });
  const noActiveCall = callFacts?.active_call == null;
  const currentCallRequest = salesSignal.type === 'direct_call_request';
  const authorize = (proposal: AgentATurnProposalV1, effectsAllowed = input.conversation_only !== true,
    semanticRejections = input.semantic_rejections) => {
    const action = proposal.proposed_action;
    // An immediacy request never dispatches by itself: only the answer to the
    // persisted "can you take the call now?" question does.
    const availabilityConfirmed = proposal.move.move === 'request_call' && action.type === 'request_call_now'
      && !['closed','handoff'].includes(state.stage)
      && action.availability?.kind !== 'immediate_request'
      && awaitingCallAvailability && (confirmsLiveAppointment || input.delivered_availability_checkpoint === true)
      && (confirmsLiveAppointment || input.delivered_availability_question === true
        || !isShortAcknowledgementAffirmative(action.availability?.source_quote ?? ''))
      && matchesCurrentAvailabilityEvidence(currentCustomerMessages.map((text,index)=>({
        id:input.current_customer_ids?.[index] ?? '',text,
      })),action.availability);
    return authorizeAgentTurnV2({
    proposal,
    state,
    offerings,
    facts,
    contact_intake: paymentGateIntakeV1(contactIntake, callIntakeReadiness.payment_requirements),
    ...(paymentVerification?.status === 'paid' && paymentVerification.paid_at !== null
      ? { paid_purchase: paymentVerification } : {}),
    zelle_enabled: isZelleEnabled(),
    payment_verified: paymentVerification?.status === 'paid'
      && paymentVerification.paid_at !== null
      && paymentVerification.offering_code === state.selected_offering_code
      && (state.selected_payment_plan === null
        || paymentVerification.plan_code === state.selected_payment_plan),
    current_customer_messages: input.current_customer_messages,
    paid_mention_offering_code:mentionFocus.offering_code,
    course_bonus: input.course_bonus_capability,
    course_programs: input.course_programs,
    semantic_rejections: semanticRejections,
    action_rejections: 'structured',
    effects_allowed: effectsAllowed,
    support_hold_active: supportHoldActive,
    call_policy: {
      // A refusal closes the invitation in that turn, not the whole sales
      // conversation. The per-turn authority below still blocks an immediate
      // repeat; the durable counter keeps the lifetime ceiling at one proactive invitation.
      may_offer_call: noActiveCall && !supportHoldActive,
      unpaid_link_for_call: paymentVerification?.unpaid_link_for_call === true
        && paymentVerification.status === 'reserved' && paymentVerification.paid_at === null
        && paymentVerification.offering_code === state.selected_offering_code
        && paymentVerification.plan_code === state.selected_payment_plan,
      // A direct request is current-turn authority. Accepting an invitation
      // only prepares the call; a later reply to the availability question is
      // the separate authority to dispatch.
      may_request_call_now: noActiveCall
        && !supportHoldActive
        && availabilityConfirmed
        && callIntakeReadiness.status === 'ready',
      intake_ready: callIntakeReadiness.status === 'ready',
    },
    });
  };
  if (input.requested_action !== undefined && input.conversation_only !== true) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED']);
  }
  const requestedProposal = input.requested_action === undefined ? input.proposal
    : { ...input.proposal, proposed_action: input.requested_action };
  const proposalWithClaims = { ...requestedProposal, memory_candidates: requestedProposal.memory_candidates.filter(candidate =>
    candidate.type === 'objection' && candidate.key === PURCHASE_DECLINE_MEMORY_KEY
      ? declineQuoteInBatchV1(candidate.source_quote, currentCustomerMessages)
      : !(candidate.type === 'objection' && candidate.key === 'price_objection'
        || candidate.type === 'constraint' && candidate.key === 'price_only_barrier' && candidate.value === 'confirmed')
        || priceObservationQuoteInBatchV1(candidate.source_quote, currentCustomerMessages)) };
  const initialAuthority = authorize(proposalWithClaims);
  // The call is pending and only intake is missing (state, not wording): the
  // dispatch promise is dropped sentence by sentence and the request for the
  // data stays. Without text left, the claim check below rejects as before.
  const transitionAwaitsCallIntake = initialAuthority.ok
    && initialAuthority.transition.call_preference === 'call'
    && initialAuthority.transition.call_offer_status === 'accepted'
    && initialAuthority.transition.awaiting_reply === 'contact_details'
    && initialAuthority.transition.stage !== 'handoff' && initialAuthority.transition.stage !== 'closed'
    && initialAuthority.action.type !== 'request_call_now'
    && noActiveCall && callIntakeReadiness.status !== 'ready';
  const prunedCallPromise = transitionAwaitsCallIntake
    ? pruneCallDispatchClaimsV1({
        messages: proposalWithClaims.response.messages,
        call_offer: proposalWithClaims.response.call_offer ?? null,
      })
    : null;
  const effectiveProposal = prunedCallPromise === null ? proposalWithClaims : {
    ...proposalWithClaims,
    response: { ...proposalWithClaims.response,
      messages: prunedCallPromise.messages as [string, ...string[]], call_offer: prunedCallPromise.call_offer },
    profile_requests: (proposalWithClaims.profile_requests ?? []).flatMap((request) => {
      const index = prunedCallPromise.kept_indices.indexOf(request.message_index);
      return index < 0 ? [] : [{ ...request, message_index: index }];
    }),
  };
  const authority = prunedCallPromise === null ? initialAuthority : authorize(effectiveProposal);
  let actionRejection: AgentActionRejectionV1 | null = null;

  // A delivered package must be accepted before checkout. Returning only a
  // stripped action here would let the conversational owner believe it had
  // advanced while the durable offer remained pending. Send this narrow
  // conflict through the existing model repair receipt instead, where the
  // current capability re-authorizes `accept_promotion` but not a simple link.
  if (authority.ok
    && input.course_bonus_capability?.status === 'offer_available'
    && input.course_bonus_capability.may_accept_offer
    && effectiveProposal.proposed_action.type === 'send_payment_link'
    && authority.action.type === 'none') {
    // Name the real cause (architect F4, owner test 6bcc8efa): a missing
    // checkout checkpoint is not a pending promotion acceptance.
    throw new AgentTurnV2RejectedError(
      ['ACTION_NOT_AUTHORIZED'],
      [authority.payment_link_refusal === 'confirmation_required'
        ? 'payment_confirmation_required' : 'promotion_acceptance_required'],
    );
  }

  if (authority.ok
    && effectiveProposal.proposed_action.type !== 'none'
    && authority.action.type === 'none') {
    const actionCodes = (authority.advisory_reasons ?? []).filter((reason) => (
      reason === 'ACTION_NOT_AUTHORIZED' || reason === 'MISSING_INTAKE'
    ));
    if (actionCodes.length > 0) {
      const rejectedAction = effectiveProposal.proposed_action.type;
      const requiredFields = rejectedAction === 'request_call_now'
        ? callIntakeReadiness.requirements.map(({ field }) => field)
        : rejectedAction === 'send_zelle_instructions' || rejectedAction === 'send_payment_link' || rejectedAction === 'send_test_payment_link'
          ? (['nombre', 'apellido', 'correo', 'telefono'] as const)
          : [];
      actionRejection = actionRejectionV1({
        action: rejectedAction,
        codes: [...new Set(actionCodes)],
        missing_fields: rejectedAction === 'request_call_now'
          ? requiredFields
          : requiredFields.filter((field) => !paymentGateIntakeV1(contactIntake, callIntakeReadiness.payment_requirements)?.[field]),
        offering_code: state.selected_offering_code,
        payment_plan: state.selected_payment_plan,
      });
    }
  }

  if (!authority.ok) {
    throw new AgentTurnV2RejectedError(authority.reasons, authority.rejection_subjects);
  }
  // A checkout that is processing, paid, reconciling or uncertain keeps its course: the
  // conversation continues, but the selection cannot move to another course.
  if (state.selected_offering_code !== null && authority.transition.selected_offering_code !== null
    && authority.transition.selected_offering_code !== state.selected_offering_code
    && await deps.checkout_locked?.({ contact_id: input.turn.contact_id, conversation_id: input.turn.conversation_id,
      offering_code: state.selected_offering_code }) === true) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'], ['course_change_blocked_by_checkout']);
  }
  // P:208–212/236: a revoked consent cannot survive as a stale accepted
  // semantic transition. The agent repairs the complete proposal, not its copy.
  if (salesSignal.type === 'call_decline' && (
    effectiveProposal.proposed_action.type === 'request_call_now'
    || effectiveProposal.move.move === 'request_call'
    || (authority.transition.call_preference === 'call' && authority.transition.call_offer_status === 'accepted')
  )) throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'], ['call_consent_revoked']);
  if (state.call_offer_status === 'declined' && !currentCallRequest && !confirmsLiveAppointment
    && authority.action.type !== 'request_call_now'
    && authority.transition.call_preference === 'call' && authority.transition.call_offer_status === 'accepted') {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'], ['call_consent_missing']);
  }
  if (claimsUnverifiedCallProgressV1(authority.response, callFacts?.active_call?.status)) {
    throw new AgentTurnV2RejectedError(['UNSUPPORTED_OPERATIONAL_CLAIM'], ['call_in_progress']);
  }
  // Reject a false completion, so Agent A can rewrite it through the existing
  // repair path. Do not publish "here is the link" with a removed side effect.
  if (authority.action.type !== 'send_payment_link' && authority.action.type !== 'send_test_payment_link'
    && claimsImmediatePaymentLinkDelivery(authority.response)) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED']);
  }
  // A programme "being sent now" is an effect: it needs an accepted send_course_program.
  // Pruned (already sent / unavailable / not requested) or never proposed: repair the copy.
  if (authority.action.type !== 'send_course_program'
    && claimsProgramSendNowV1(authority.response, { programTopic: [effectiveProposal.move.move, ...effectiveProposal.move.secondary_moves].includes('request_course_program') })) {
    const proposed = effectiveProposal.proposed_action.type === 'send_course_program' ? effectiveProposal.proposed_action.offering_code : null;
    // Without a proposed action, judge availability on the course in focus:
    // existing, unsent material is `not_proposed` (the repair may propose it),
    // never `unavailable` (2026-11-05: that made the repair deny the PDF).
    const sentCodes = input.course_programs?.sent_offering_codes ?? [];
    const focus = proposed ?? authority.transition.selected_offering_code ?? state.selected_offering_code
      ?? (sentCodes.length === 1 ? sentCodes[0]! : null);
    const resendRequested = [effectiveProposal.move.move, ...effectiveProposal.move.secondary_moves].includes('request_course_program');
    const why = focus !== null && !resendRequested && input.course_programs?.sent_offering_codes.includes(focus) ? 'already_sent'
      : proposed !== null && input.course_programs?.available_offering_codes.includes(proposed) ? 'not_requested'
      : proposed === null && focus !== null && input.course_programs?.available_offering_codes.includes(focus) ? 'not_proposed'
      : 'unavailable';
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'],
      why === 'not_proposed' ? [`program_send_not_executed:${why}`] : ['send_course_program', `program_send_not_executed:${why}`]);
  }
  if (authority.action.type !== 'request_call_now'
    && claimsImmediateCallDispatchV1(authority.response, callFacts?.active_call?.status)) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED']);
  }

  const transition: ConversationStateTransitionV1 = {
    workspace_slug: input.workspace_slug,
    conversation_id: input.turn.conversation_id,
    contact_id: input.turn.contact_id,
    ...authority.transition,
    payment_link_request: authority.transition.payment_link_request === null
      ? null
      : {
          ...authority.transition.payment_link_request,
          requested_by_turn_id: authority.transition.payment_link_request.requested_by_turn_id
            ?? input.turn.id,
        },
    source_turn_id: input.turn.id,
  };
  const decision = decisionFromAuthorizedTurn({
    proposal: { ...effectiveProposal, proposed_action: authority.action },
    response: authority.response,
    selected_offering_code: authority.transition.selected_offering_code,
  });
  const catalogFacts = materializeCanonicalCatalogFacts({
    content: authority.response,
    offerings: offerings.map((offering) => ({ code: offering.code, display_name: offering.display_name })),
  });
  const responseOfferingCode = singleCanonicalOfferingReferenceV1({
    content: authority.response,
    offerings: offerings.map((offering) => ({ code: offering.code, display_name: offering.display_name })),
  });
  const resetsPromotionContext = state.stage === 'closed'
    && [effectiveProposal.move.move, ...effectiveProposal.move.secondary_moves].includes('browse_catalog');
  const commercialInterestOfferingCode = resetsPromotionContext
    ? null
    : authority.discussed_offering_code
      ?? input.course_bonus_capability?.interest_offering_code
      ?? state.selected_offering_code
      ?? responseOfferingCode;
  const recordsPriceObjection = commercialInterestOfferingCode !== null && (
    authority.action.type === 'schedule_price_objection_checkin'
    || authority.action.type === 'request_promotion_review'
    || effectiveProposal.memory_candidates.some((candidate) => (
      candidate.type === 'objection' && candidate.key === 'price_objection'
    ))
  );
  const previousPurchaseCourse = state.selected_offering_code
    ?? input.course_bonus_capability?.interest_offering_code;
  // The policy owns effective selection, including an exact course carried by
  // request_call. Information/comparison moves preserve the prior selection.
  const explicitlySelectsAnotherCourse = authority.transition.selected_offering_code !== null
    && previousPurchaseCourse !== null
    && previousPurchaseCourse !== undefined
    && authority.transition.selected_offering_code
      !== previousPurchaseCourse;
  const abandonsCourseBonusOffer = authority.action.type !== 'accept_promotion'
    && explicitlySelectsAnotherCourse;
  const chatFollowup = effectiveProposal.chat_followup ?? null;
  if (chatFollowup && (input.conversation_only || supportHoldActive || actionRejection
    || authority.action.type !== 'none' || effectiveProposal.proposed_action.type !== 'none'
    || effectiveProposal.response.call_offer)) {
    throw new AgentTurnV2RejectedError(['ACTION_NOT_AUTHORIZED'], ['chat_followup_not_confirmed']);
  }
  return {
    decision,
    response_messages: authority.response_messages,
    ...(authority.before_call_invitation ? { before_call_invitation: authority.before_call_invitation } : {}),
    transition,
    authorized_offering_code: authority.transition.selected_offering_code,
    authorized_payment_plan: (authority.action.type === 'send_payment_link' || authority.action.type === 'send_zelle_instructions')
      ? authority.action.payment_plan
      : [effectiveProposal.move.move, ...effectiveProposal.move.secondary_moves].includes('select_payment_plan')
        ? authority.transition.selected_payment_plan
        : null,
    authorized_protected_facts: uniqueProtectedFacts([
      ...protectedFactsFromCitations({
        facts,
        authorized_fact_ids: authority.authorized_fact_ids,
        business_context: input.business_context,
      }),
      ...catalogFacts,
    ]),
    // This adjunct may not survive conversational recovery or a rejected action.
    chat_followup: input.conversation_only ? null : chatFollowup,
    action_rejection: actionRejection,
    discussed_offering_code: authority.discussed_offering_code,
    commercial_interest_offering_code: commercialInterestOfferingCode,
    records_price_objection: recordsPriceObjection,
    auto_accept_promotion: authority.auto_accept_promotion === true,
    resets_promotion_context: resetsPromotionContext,
    abandons_course_bonus_offer: abandonsCourseBonusOffer,
    bonus_motive: authority.action.type === 'offer_course_bonus'
      ? { motive: authority.action.motive,
          declared_moves: [effectiveProposal.move.move, ...effectiveProposal.move.secondary_moves] }
      : null,
    support_issue: supportIssue,
    support_hold_active: supportHoldActive,
  };
}
