import { selectsZelleV1 } from '@/features/payments/domain/zelle-selection';
import { validateBonusMotiveV1 } from '@/shared/conversation/bonus-motive';
import { draftDeclinesPurchaseV1, isBonusCheckoutV1, isCheckoutV1 } from '@/shared/conversation/deterministic-sales-rules';
import { copyNamesCourseV1, inspectCourseBonusClaimsV1 } from '@/shared/conversation/course-bonus-claim';
import { validateCourseMentionsV1 } from '@/shared/conversation/course-mentions';
import { PROACTIVE_CALL_OFFER_LIMIT_V1, messagesWithoutExactCallOfferV1 } from '@/shared/conversation/call-offer-format';
import { fichaFactIdV1 } from '@/shared/catalog/gabi-fichas';
import { STUDYX_GENERAL_FACT_IDS_V1 } from '@/shared/catalog/studyx-general-facts';
import { courseBonusLadderRejectionSubjectsV1 } from '@/shared/conversation/bonus-ladder-rejection';
import { supportsChatPreferenceV1 } from './channel-preference-evidence';
import type { AgentAProposedActionV1, AgentATurnProposalV1 } from './agent-a-brain';
import type { CourseBonusCapabilityV1 } from '@/features/promotions/application/read-course-bonus-capability';
import type {
  AwaitingReplyV1,
  CallOfferStatusV1,
  CallPreferenceV1,
  CanonicalFactV1,
  ConversationStateV1,
  PaymentLinkRequestV1,
} from './conversation-pipeline';
import { TEMPORARY_TEST_PAYMENT_FACT_ID } from './canonical-fact-registry';
import type { SalesContextStage, SalesPaymentPlan } from '@/features/sales/domain/sales-context';
import {
  dropUnsupportedStateAssertionsV1,
  solicitsACall,
  unsupportedOperationalAssertionsV1,
} from './operational-promise-guard';
import {
  materializeStateFactsV1,
  type StateFactIdV1,
} from './state-fact-registry';
import type { ContactIntakeV1 } from './conversation-planner';

export interface PlannerlessOfferingV2 {
  readonly code: string;
  readonly display_name: string;
  readonly aliases?: readonly string[];
}

export interface AgentTurnStateTransitionV2 {
  readonly selected_offering_code: string | null;
  readonly selected_payment_plan: SalesPaymentPlan | null;
  readonly stage: SalesContextStage;
  readonly call_preference: CallPreferenceV1;
  readonly call_offer_status: CallOfferStatusV1;
  readonly call_offer_count: 0 | 1 | 2;
  readonly awaiting_reply: AwaitingReplyV1;
  readonly payment_reported: boolean;
  /** Backend-owned boundary: a new sale must not inherit another course's claim. */
  readonly reset_payment_reported?: true;
  readonly payment_link_request: PaymentLinkRequestV1 | null;
}

export type AgentTurnRejectionReasonV2 =
  | 'COMMERCIAL_TRUTH_VIOLATION'
  | 'FACT_NOT_AUTHORIZED'
  | 'UNSUPPORTED_STATE_ASSERTION'
  | 'ACTION_NOT_AUTHORIZED'
  | 'MISSING_INTAKE'
  | 'CALL_OFFER_NOT_AUTHORIZED'
  | 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID'
  | 'COURSE_ROLE_UNDECLARED'
  | 'COURSE_NOT_RESOLVED'
  | 'CHANNEL_PREFERENCE_NOT_SUPPORTED';

export type AgentTurnAuthorityResultV2 = {
  readonly ok: true;
  readonly response: string;
  /** Customer-visible parts authored by the model, after state-claim pruning. */
  readonly response_messages: readonly string[];
  /** State before the authored invitation, so direct delivery can account for the actual send. */
  readonly before_call_invitation?: Pick<AgentTurnStateTransitionV2, 'call_offer_status' | 'awaiting_reply' | 'call_preference'>;
  readonly action: AgentAProposedActionV1;
  readonly transition: AgentTurnStateTransitionV2;
  readonly authorized_fact_ids: readonly string[];
  readonly state_facts: ReadonlySet<StateFactIdV1>;
  /** Exact catalog course referenced by Agent A this turn. It is interest,
   * not purchase selection, and is persisted separately by the commit layer. */
  readonly discussed_offering_code: string | null;
  /** Rule A: the link carries the offered package, accepted in the same commit. */
  readonly auto_accept_promotion?: boolean;
  /** Why a proposed link was withheld when no rule failed: the sale has no open checkout checkpoint. */
  readonly payment_link_refusal?: 'confirmation_required';
  /** Present when semantic checks run as diagnostics instead of a copy veto. */
  readonly advisory_reasons?: readonly AgentTurnRejectionReasonV2[];
  readonly rejection_subjects?: readonly string[];
} | {
  readonly ok: false;
  readonly reasons: readonly AgentTurnRejectionReasonV2[];
  /** Exact durable facts the authored response claimed without authority. */
  readonly rejection_subjects?: readonly string[];
};

function referenceKey(value: string): string {
  return value.trim().toLocaleLowerCase('es').normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/\s+/gu, ' ');
}

export function resolveAgentTurnOfferingReferenceV2(
  reference: string | undefined,
  offerings: readonly PlannerlessOfferingV2[],
): string | null {
  if (!reference) return null;
  const key = referenceKey(reference);
  const matches = offerings.filter((offering) => (
    referenceKey(offering.code) === key
    || referenceKey(offering.display_name) === key
    || (offering.aliases ?? []).some((alias) => referenceKey(alias) === key)
  ));
  return matches.length === 1 ? matches[0].code : null;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function explicitlyRequestsPaymentLink(messages: readonly string[] | undefined): boolean {
  const text = (messages ?? []).join('\n').normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '').toLocaleLowerCase('es');
  return /\b(?:pasame|mandame|enviame|compartime|dame|quiero|necesito|me\s+(?:pasas|mandas|envias|compartis|compartes|das)|(?:podes|puedes)\s+(?:pasarme|mandarme|enviarme|compartirme|darme))\b[^.!?\n]{0,48}\b(?:link|enlace)\b/u.test(text)
    || /\b(?:link|enlace)\b[^.!?\n]{0,32}\b(?:pago|pagar|cuota)\b/u.test(text);
}

function allMoves(proposal: AgentATurnProposalV1): Set<string> {
  return new Set([proposal.move.move, ...proposal.move.secondary_moves]);
}

function stateFactId(value: string): value is StateFactIdV1 {
  return value === 'state:intake_recorded:v1'
    || value === 'state:payment_reported:v1'
    || value === 'state:payment_verified:v1'
    || value === 'process:human_verification:v1'
    || value === 'process:access_after_verification:v1';
}

/**
 * Authorizes a complete model-owned turn without choosing its response goal or
 * wording. This is a policy boundary, not a conversational planner: it can
 * accept/reject facts and side effects and reduce durable state, never author
 * customer-facing copy.
 */
export function authorizeAgentTurnV2(input: {
  readonly proposal: AgentATurnProposalV1;
  readonly zelle_enabled?: boolean;
  readonly zelle_authorization_internal?: true;
  readonly state: ConversationStateV1;
  readonly offerings: readonly PlannerlessOfferingV2[];
  readonly facts: readonly CanonicalFactV1[];
  readonly contact_intake?: ContactIntakeV1;
  /** Revalidated from the signed Stripe ledger at commit time. */
  readonly payment_verified?: boolean;
  readonly paid_purchase?: { readonly offering_code: string; readonly plan_code: SalesPaymentPlan | null };
  readonly current_customer_messages?: readonly string[];
  /** Canonical server dialogue focus, used only when validating paid mentions. */
  readonly paid_mention_offering_code?: string | null;
  readonly course_bonus?: CourseBonusCapabilityV1;
  /** Programme PDFs that may be sent / were already sent (backend-derived). */
  readonly course_programs?: { readonly available_offering_codes: readonly string[]; readonly sent_offering_codes: readonly string[] };
  /** A continuation retains its semantic transition without executing effects. */
  readonly effects_allowed?: boolean;
  /**
   * The contact is a student with an open support problem (owner rule 2026-12-15): no checkout,
   * promotion, bonus, call or follow-up effect. The reply itself is never blocked.
   */
  readonly support_hold_active?: boolean;
  /**
   * Agent A owns customer-facing copy in production. `advisory` preserves the
   * exact response while this boundary still reduces unauthorized effects to
   * `none`. The strict mode remains useful for offline policy evaluation.
   */
  readonly semantic_rejections?: 'blocking' | 'advisory';
  /** Return an action-only veto as data while preserving safe Agent A prose. */
  readonly action_rejections?: 'blocking' | 'structured';
  readonly call_policy: {
    readonly may_offer_call: boolean;
    readonly unpaid_link_for_call?: boolean;
    readonly may_request_call_now: boolean;
    /** Canonical persisted intake readiness for the current claimed turn. */
    readonly intake_ready?: boolean;
  };
}): AgentTurnAuthorityResultV2 {
  // Reuse the exact checkout/bonus/intake authority, then preserve the chosen
  // payment rail. A rejected Zelle proposal never enters Stripe auto-mapping.
  if (input.proposal.proposed_action.type === 'send_zelle_instructions') {
    const requested = input.proposal.proposed_action;
    if (!input.zelle_enabled || !selectsZelleV1(requested.channel_selection.source_quote)) {
      return { ok: false, reasons: ['ACTION_NOT_AUTHORIZED'], rejection_subjects: ['zelle_unavailable_or_selection_missing'] };
    }
    const authorized = authorizeAgentTurnV2({ ...input, zelle_authorization_internal: true,
      proposal: { ...input.proposal, proposed_action: { type: 'send_payment_link',
        offering_code: requested.offering_code, payment_plan: 'one_time',
        ...(requested.promotion_code ? { promotion_code: requested.promotion_code } : {}) } } });
    if (!authorized.ok || authorized.action.type !== 'send_payment_link') return authorized;
    return { ...authorized, action: { ...authorized.action, type: 'send_zelle_instructions',
      payment_plan: 'one_time', channel_selection: requested.channel_selection } };
  }
  if (!input.zelle_authorization_internal && input.proposal.proposed_action.type === 'send_payment_link'
    && (input.current_customer_messages ?? []).some(selectsZelleV1)) {
    return { ok: false, reasons: ['ACTION_NOT_AUTHORIZED'], rejection_subjects: ['zelle_selected'] };
  }
  const { proposal, state } = input;
  const moves = allMoves(proposal);
  const requestedOffering = resolveAgentTurnOfferingReferenceV2(proposal.move.course_reference, input.offerings);
  const capabilityInterestOffering = input.course_bonus?.interest_offering_code ?? null;
  const requestedOfferingIsPresentedBonus = requestedOffering !== null
    && input.course_bonus?.bonus_offerings.some((offering) => offering.code === requestedOffering) === true;
  const acceptsPresentedPromotion = proposal.proposed_action.type === 'accept_promotion'
    && input.course_bonus?.may_accept_offer === true
    && capabilityInterestOffering !== null
    && !moves.has('ask_course_information')
    && !moves.has('browse_catalog')
    && !moves.has('decline_purchase')
    && !proposal.move.vetoes.includes('purchase')
    && (requestedOffering === null
      || requestedOffering === capabilityInterestOffering
      || requestedOfferingIsPresentedBonus);
  // A call must carry the course currently being discussed, not a stale
  // selection from an earlier sale. Merely asking a comparative question
  // remains non-mutating; `request_call` is the execution boundary where an
  // exact model-owned reference becomes the active course for the handoff.
  // Accepting a presented package is different from switching to its bonus.
  // The durable offer owns the paid course even when the customer names the
  // included course while accepting it.
  const changesCourse = !acceptsPresentedPromotion && (moves.has('select_course')
    || (moves.has('request_call')
      && requestedOffering !== null
      // Asking to discuss an included course by phone does not replace the
      // paid course or abandon its checkout. Keep it as discussed context.
      && !requestedOfferingIsPresentedBonus)
    // Purchase intent for the exact course under discussion starts its
    // checkout when nothing is selected yet (2026-11-05 owner test: «quiero
    // pagar» left no course, so contact_details/payment_confirmation never
    // opened). It never replaces a different durable selection.
    || ((moves.has('request_payment_link') || moves.has('select_payment_plan'))
      && requestedOffering !== null
      && state.selected_offering_code === null
      && !requestedOfferingIsPresentedBonus));
  const requestedOfferingBelongsToCurrentPackage = requestedOffering !== null
    && (requestedOffering === capabilityInterestOffering || requestedOfferingIsPresentedBonus);
  const discussesDifferentOffering = requestedOffering !== null
    && requestedOffering !== state.selected_offering_code
    && !requestedOfferingBelongsToCurrentPackage;
  const startsFreshSalesCycle = state.stage === 'closed'
    ? moves.has('browse_catalog')
      || (discussesDifferentOffering && (moves.has('ask_course_information') || changesCourse))
    : state.stage === 'payment_link_sent'
      // A delivered checkout remains the active sale while the customer asks
      // comparative or package questions. Only an explicit model-owned switch
      // can abandon it for another paid course.
      ? discussesDifferentOffering && changesCourse
      : false;
  const effectiveCallPreference = state.call_preference;
  const effectiveCallOfferStatus = state.call_offer_status;
  const effectiveCallOfferCount = state.call_offer_count;
  const effectiveStage = startsFreshSalesCycle ? 'exploring' as const : state.stage;
  const effectiveAwaitingReply = startsFreshSalesCycle ? 'none' as const : state.awaiting_reply;
  // Live 2026-11-10: «prefiero un solo pago» with Community Manager in focus was
  // dropped because no course was ever persisted. A declared purchase step
  // without a named course adopts the single course in focus: the live
  // promotion's paid course, else the conversation's paid focus. Durable facts
  // only; never a reading of the customer's wording.
  const purchaseStepWithoutCourse = (moves.has('select_payment_plan') || moves.has('request_payment_link'))
    && requestedOffering === null && !startsFreshSalesCycle && state.selected_offering_code === null;
  const packageOrMentionFocus = ['offered', 'accepted', 'attached'].includes(input.course_bonus?.package_status ?? '')
    ? capabilityInterestOffering
    : input.paid_mention_offering_code ?? null;
  // With no focus at all, a link action may name an exact catalog course the
  // model declares as the paid one. A different focus still wins (mismatch).
  const linkAction = proposal.proposed_action.type === 'send_payment_link' ? proposal.proposed_action : null;
  const proposedLinkCourse = linkAction !== null
    && input.offerings.some(offering => offering.code === linkAction.offering_code)
    && proposal.course_mentions?.some(mention => (
      mention.offering_code === linkAction.offering_code && mention.role === 'paid'
    )) === true
    ? linkAction.offering_code : null;
  const focusOffering = packageOrMentionFocus ?? proposedLinkCourse;
  const selectedOfferingCandidate = acceptsPresentedPromotion
    ? capabilityInterestOffering
    : changesCourse ? requestedOffering
      : startsFreshSalesCycle ? null
        : purchaseStepWithoutCourse ? focusOffering
        : state.selected_offering_code;
  const selectedOffering = input.offerings.some(offering => offering.code === selectedOfferingCandidate)
    ? selectedOfferingCandidate : null;
  const acceptedPromotionOwnsBonusReference = input.course_bonus?.status === 'accepted'
    && input.course_bonus.may_send_promoted_payment === true
    && capabilityInterestOffering !== null
    && selectedOffering === capabilityInterestOffering
    && requestedOfferingIsPresentedBonus
    && !changesCourse;
  // A promotion capability belongs to the exact course that produced it. An
  // explicit course switch wins, while naming an included course during an
  // accepted package checkout keeps the paid course and its durable benefit.
  const currentCommercialInterest = acceptsPresentedPromotion || acceptedPromotionOwnsBonusReference
    ? capabilityInterestOffering
    : requestedOffering
    ?? capabilityInterestOffering
    ?? selectedOffering;
  const promotionMatchesCurrentInterest = capabilityInterestOffering !== null
    && currentCommercialInterest === capabilityInterestOffering;
  const promotionMatchesSelectedPurchase = capabilityInterestOffering !== null
    && selectedOffering === capabilityInterestOffering;
  const selectedOfferingIsPresentedBonus = selectedOffering !== null
    && input.course_bonus?.bonus_offerings.some((offering) => offering.code === selectedOffering) === true;
  const selectedOfferingBelongsToPresentedPackage = promotionMatchesSelectedPurchase
    || selectedOfferingIsPresentedBonus;
  const requestedOfferingBelongsToPresentedPackage = requestedOffering === capabilityInterestOffering
    || requestedOfferingIsPresentedBonus;
  const promotionEligibleForPurchase = input.course_bonus?.may_send_promoted_payment === true
    && promotionMatchesSelectedPurchase
    && promotionMatchesCurrentInterest;
  const offeredPromotionNeedsAcceptance = input.course_bonus?.status === 'offer_available'
    && input.course_bonus.may_accept_offer === true
    && (selectedOfferingBelongsToPresentedPackage || requestedOfferingBelongsToPresentedPackage);
  // Rule A automatic acceptance (owner 2026-11-02): with a live direct offer,
  // moving to purchase accepts the offered package; no accept_promotion needed.
  const autoAcceptsOfferedPackage = offeredPromotionNeedsAcceptance
    && Boolean(input.course_bonus?.promotion_cycle_id) && (input.course_bonus?.offer_version ?? 0) >= 1
    && promotionMatchesSelectedPurchase && promotionMatchesCurrentInterest;
  const authorizedPromotionCode = promotionEligibleForPurchase
    ? input.course_bonus.promotion_code
    : autoAcceptsOfferedPackage ? input.course_bonus?.promotion_code ?? null
    : null;
  const factOffering = moves.has('ask_course_information') && requestedOffering !== null
    ? requestedOffering
    : selectedOffering;
  const courseChanged = selectedOffering !== state.selected_offering_code;
  const canonicalPlan = (plan: SalesPaymentPlan | null | undefined): plan is SalesPaymentPlan => (
    selectedOffering !== null && plan != null && input.facts.some(fact => (
      fact.kind === 'payment_plan_label' && fact.offering_code === selectedOffering && fact.payment_plan === plan
    ))
  );
  // Agent A owns the current choice. Check its canonical resource rather than
  // reinterpreting the customer's wording with a second payment classifier.
  // Live 2026-11-10: with NO persisted plan, a link request that carries a
  // canonical plan is the customer's choice (an earlier choice may have been
  // dropped). A persisted plan still wins over an incidental model field.
  const linkRequestFillsMissingPlan = moves.has('request_payment_link') && !moves.has('select_payment_plan')
    && state.selected_payment_plan === null && canonicalPlan(proposal.move.payment_plan);
  const selectedCurrentPlan = (moves.has('select_payment_plan') || linkRequestFillsMissingPlan)
    && canonicalPlan(proposal.move.payment_plan)
    ? proposal.move.payment_plan : null;
  const selectsPaymentPlanNow = selectedCurrentPlan !== null;
  const invalidCurrentPaymentSelection = moves.has('select_payment_plan')
    && selectedCurrentPlan === null;
  const resumesDurablePlan = moves.has('request_payment_link')
    && state.selected_payment_plan !== null
    && !selectsPaymentPlanNow;
  // A link request without a simultaneous plan-selection move always uses the
  // already persisted customer choice. Agent A owns the meaning of the request;
  // the backend prevents an incidental model field from replacing that plan.
  const durablePlan = !courseChanged && canonicalPlan(state.selected_payment_plan)
    ? state.selected_payment_plan : null;
  const selectedPlan = invalidCurrentPaymentSelection ? null : selectedCurrentPlan ?? durablePlan;
  const plannedPaymentReported = moves.has('report_payment')
    || (!startsFreshSalesCycle && state.payment_reported_at !== null);
  const stateFacts = materializeStateFactsV1({
    intake: input.contact_intake,
    planned_payment_reported: plannedPaymentReported,
    payment_verified: input.payment_verified === true,
  });
  const factsById = new Map(input.facts.map((fact) => [fact.id, fact]));
  const authorizedFactIds: string[] = [];
  const reasons: AgentTurnRejectionReasonV2[] = [];
  if (invalidCurrentPaymentSelection) {
    reasons.push('ACTION_NOT_AUTHORIZED');
  }

  // An ambiguous course reference is a conversational miss, not a reason to
  // discard the reply. It simply cannot mutate the canonical course state.

  for (const factId of proposal.used_fact_ids) {
    if (stateFactId(factId)) {
      if (stateFacts.has(factId)) authorizedFactIds.push(factId);
      else reasons.push('FACT_NOT_AUTHORIZED');
      continue;
    }
    const fact = factsById.get(factId);
    const navigationFact = fact?.kind === 'area_name' || fact?.kind === 'offering_name';
    const browsingCourseDetail = factOffering === null && fact !== undefined
      && (fact.kind === 'offering_description'
        || fact.kind === 'offering_duration'
        || fact.kind === 'offering_modality'
        || fact.kind === 'offering_syllabus')
      && input.offerings.some((offering) => offering.code === fact.offering_code);
    const selectedOfferingFact = fact !== undefined
      && fact.kind !== 'payment_link'
      && fact.offering_code === factOffering;
    const workspacePlanFact = fact?.kind === 'payment_plan_label'
      && fact.offering_code === undefined
      && fact.id === `payment-workspace:${fact.payment_plan}:label:v1`;
    const temporaryTestPaymentFact = fact?.id === TEMPORARY_TEST_PAYMENT_FACT_ID
      && proposal.proposed_action.type === 'send_test_payment_link';
    // Gabi's ficha of a course the backend itself lists as a bonus candidate
    // (a reason to choose it; permission stays with the bonus validation).
    const bonusCandidateFicha = fact !== undefined && fact.id === fichaFactIdV1(fact.offering_code ?? '')
      && input.course_bonus?.bonus_candidates?.some(candidate => candidate.code === fact.offering_code) === true;
    const studyxGeneralFact = fact !== undefined && STUDYX_GENERAL_FACT_IDS_V1.has(fact.id);
    if (fact && (studyxGeneralFact || navigationFact || browsingCourseDetail || selectedOfferingFact || workspacePlanFact || temporaryTestPaymentFact || bonusCandidateFicha)) {
      authorizedFactIds.push(factId);
    }
    else reasons.push('FACT_NOT_AUTHORIZED');
  }

  const authoredMessages = [...messagesWithoutExactCallOfferV1(proposal.response)];
  const currentText = (input.current_customer_messages ?? []).join('\n');
  const resumesAcceptedCall = effectiveCallPreference === 'call'
    && effectiveCallOfferStatus === 'accepted';
  const completesAcceptedCallIntake = resumesAcceptedCall
    && state.awaiting_reply === 'contact_details'
    && input.call_policy.intake_ready === true
    && moves.has('provide_contact_details');
  const channelChoice = moves.has('continue_by_chat') || moves.has('decline_call');
  const currentTurnRejectsCallOffer = channelChoice || supportsChatPreferenceV1(
    currentText,
    effectiveAwaitingReply === 'call_or_chat',
  );
  const callRequestSupported = !currentTurnRejectsCallOffer
    && !proposal.move.vetoes.includes('call')
    && (moves.has('request_call') || resumesAcceptedCall);
  const requestedCallNow = moves.has('request_call') && proposal.proposed_action.type === 'request_call_now'
    && input.call_policy.may_request_call_now && callRequestSupported
    && !proposal.move.vetoes.includes('call');
  const authoredCallOffer = proposal.response.call_offer ?? null;
  const rejectionSubjects: string[] = unique([
    ...authoredMessages,
    ...(authoredCallOffer === null ? [] : [authoredCallOffer]),
  ].flatMap((message) => (
    unsupportedOperationalAssertionsV1(message, stateFacts).map((assertion) => assertion.requires)
  )));
  const inspectedCallOffer = authoredCallOffer === null
    ? null
    : dropUnsupportedStateAssertionsV1(authoredCallOffer, stateFacts);
  // Only the invitation reopens. Never relax a checkout action, change a plan
  // or consume a promotion in the same intervention.
  const afterLink = effectiveStage === 'payment_link_sent' && effectiveAwaitingReply === 'none'
    && input.call_policy.unpaid_link_for_call === true && !input.payment_verified && !input.paid_purchase
    && state.selected_offering_code !== null && state.selected_payment_plan !== null
    && proposal.proposed_action.type === 'none' && !changesCourse && !discussesDifferentOffering
    && !proposal.profile_updates?.length && !proposal.move.payment_plan;
  const mayDeliverCallOffer = input.call_policy.may_offer_call
    && !isCheckoutV1({ stage: effectiveStage, may_reopen_negotiation: afterLink, awaiting_reply: effectiveAwaitingReply,
      payment_link_request_pending: !startsFreshSalesCycle && state.payment_link_request?.status === 'pending' }, proposal)
    && effectiveCallOfferCount < PROACTIVE_CALL_OFFER_LIMIT_V1
    && !['call', 'chat', 'declined'].includes(effectiveCallPreference)
    && effectiveCallOfferStatus !== 'accepted'
    && effectiveStage !== 'handoff'
    && effectiveStage !== 'closed'
    && !plannedPaymentReported
    && !currentTurnRejectsCallOffer
    && !proposal.move.vetoes.includes('call');
  // The invitation ceiling is a durable permission, including invitations
  // embedded in prose. Return it to the model for repair instead of silently
  // editing its response. A customer-initiated request never spends this budget.
  const proactiveCallOffer = !callRequestSupported && (
    (authoredCallOffer !== null && solicitsACall(authoredCallOffer, true))
    || authoredMessages.some((message) => solicitsACall(message))
  );
  if (input.support_hold_active === true && ((authoredCallOffer !== null && solicitsACall(authoredCallOffer, true))
    || authoredMessages.some(message => solicitsACall(message)))) reasons.push('CALL_OFFER_NOT_AUTHORIZED');
  if (proactiveCallOffer && (effectiveCallOfferCount >= PROACTIVE_CALL_OFFER_LIMIT_V1 || input.support_hold_active === true || (effectiveStage === 'payment_link_sent' && !mayDeliverCallOffer))) {
    reasons.push('CALL_OFFER_NOT_AUTHORIZED');
  }
  const inspectedMessages = authoredMessages.map((message) => (
    dropUnsupportedStateAssertionsV1(message, stateFacts)
  ));
  // The backend is an authority boundary, not a copy editor. If any sentence
  // depends on state that is not durable yet, reject the complete proposal so
  // Agent A can rewrite it. Never delete, shorten or replace model-authored
  // customer copy here.
  if (inspectedMessages.some((message, index) => message !== authoredMessages[index])
    || inspectedCallOffer !== authoredCallOffer) {
    reasons.push('UNSUPPORTED_STATE_ASSERTION');
  }
  if (authoredCallOffer !== null && solicitsACall(authoredCallOffer, true)
    && !mayDeliverCallOffer && !callRequestSupported && !reasons.includes('CALL_OFFER_NOT_AUTHORIZED')) {
    reasons.push('CALL_OFFER_NOT_AUTHORIZED');
  }
  const visibleCallOffer = (authoredCallOffer !== null && solicitsACall(authoredCallOffer, true))
    || !requestedCallNow && authoredMessages.some((message) => solicitsACall(message));
  // Call timing and message boundaries are sales guidance. They remain in the
  // prompt and evaluation suite, but they never reject customer-facing copy.
  // Only an eligible visible invitation advances the durable call ledger.
  const callOfferCanAdvanceState = visibleCallOffer && mayDeliverCallOffer && !callRequestSupported;

  const supportedChannelChoice = channelChoice;
  if ((proposal.proposed_action.type === 'request_call_now' || (
    moves.has('request_call') && !callRequestSupported
  )) && !requestedCallNow) reasons.push('ACTION_NOT_AUTHORIZED');
  // Whether the model remembered the recommended first invitation is measured
  // as conversational quality; it is not transaction authority.

  let action: AgentAProposedActionV1 = { type: 'none' };
  // DeepSeek owns the semantic move. Reclassifying that move a second time
  // with text patterns made a correct deferral disappear when the customer
  // used wording the regex did not know. The backend still owns the effect:
  // these structured moves can only withdraw consent or close the sale; they
  // can never authorize a payment link.
  const paymentDeferred = moves.has('defer_payment');
  const purchaseDeclined = moves.has('decline_purchase') && !paymentDeferred;
  const paymentVetoed = proposal.move.vetoes.includes('payment_link')
    || proposal.move.vetoes.includes('purchase');
  const paymentRequestWithdrawn = paymentDeferred || purchaseDeclined || paymentVetoed;
  const pendingPaymentRequest = state.payment_link_request?.status === 'pending'
    && state.payment_link_request.offering_code === selectedOffering
    && state.payment_link_request.payment_plan === selectedPlan
    ? state.payment_link_request
    : null;
  // A customer's historical claim is evidence of what they said, not a paid
  // purchase and not an indefinite veto of later payment requests.
  const selectedPurchasePaid = input.paid_purchase
    ? input.paid_purchase.offering_code === selectedOffering
      && input.paid_purchase.plan_code === selectedPlan
    : input.payment_verified === true
      && selectedOffering === state.selected_offering_code
      && selectedPlan === state.selected_payment_plan;
  // Contact data and payment consent are separate durable steps. A complete
  // intake never authorizes checkout in the same turn it is first assembled.
  // The prior turn must have persisted both a pending link request and the
  // `payment_confirmation` wait; only the customer's next confirmation may
  // consume that request. This makes reconfirmation a state boundary rather
  // than optional wording in the prompt.
  const paymentConfirmationSatisfied = state.awaiting_reply === 'payment_confirmation';
  // `payment_plan` is a structured checkpoint created when Agent A explicitly
  // asked how the customer wants to pay. A canonical plan selection answering
  // that checkpoint is checkout intent; no raw-text reinterpretation or extra
  // "dale" is needed. Intake, promotion, paid-state and veto boundaries below
  // still own authorization.
  const answersRequestedPaymentPlan = state.awaiting_reply === 'payment_plan'
    && selectsPaymentPlanNow;
  const explicitlyResumesDurablePlan = resumesDurablePlan
    && explicitlyRequestsPaymentLink(input.current_customer_messages);
  const paymentLinkWasAlreadyDelivered = state.stage === 'payment_link_sent'
    && state.selected_offering_code === selectedOffering
    && state.selected_payment_plan === selectedPlan;
  const sameTurnPlanAndCheckoutRequested = selectsPaymentPlanNow
    && moves.has('request_payment_link')
    && explicitlyRequestsPaymentLink(input.current_customer_messages);
  const paymentLinkBaseAuthorized = !moves.has('report_payment') && !selectedPurchasePaid
    && !(promotionMatchesSelectedPurchase && input.course_bonus?.package_status === 'attached'
      && !input.course_bonus.may_send_promoted_payment)
    && stateFacts.has('state:intake_recorded:v1');
  const paymentLinkAuthorized = paymentLinkBaseAuthorized
    && (paymentConfirmationSatisfied || paymentLinkWasAlreadyDelivered
      || explicitlyResumesDurablePlan
      || sameTurnPlanAndCheckoutRequested
      || answersRequestedPaymentPlan
      || (pendingPaymentRequest !== null && moves.has('provide_contact_details')));
  // Asking for the next missing field is also prompt guidance. Missing intake
  // remains a hard boundary only for the payment side effect below.
  const explicitPaymentLinkRequested = proposal.proposed_action.type === 'send_payment_link'
    && selectedOffering !== null && proposal.proposed_action.offering_code === selectedOffering
    && selectedPlan !== null && proposal.proposed_action.payment_plan === selectedPlan
    && !moves.has('report_payment') && !selectedPurchasePaid;
  const paymentLinkRequestedNow = !paymentRequestWithdrawn
    && (moves.has('request_payment_link') || explicitPaymentLinkRequested
      || answersRequestedPaymentPlan);
  const paymentLinkRequested = paymentLinkRequestedNow
    || (!paymentRequestWithdrawn && pendingPaymentRequest !== null && moves.has('provide_contact_details'));
  const requestsPaymentContactDetails = (proposal.profile_requests ?? []).some((request) => (
    request.purpose === 'payment'
  ));
  if (proposal.proposed_action.type === 'request_call_now') {
    if (!requestedCallNow || proposal.move.vetoes.includes('call')) reasons.push('ACTION_NOT_AUTHORIZED');
    else action = resumesAcceptedCall && state.stage !== 'handoff'
      // This customer request was accepted before a callable number existed.
      // Supplying the number resumes that permission; it does not accept a
      // new agent offer. A fulfilled handoff cannot reuse this pending grant.
      ? { type: 'request_call_now', reason: 'direct_request' }
      : proposal.proposed_action;
  }
  let paymentLinkRefusal: 'confirmation_required' | null = null;
  if (proposal.proposed_action.type === 'send_payment_link') {
    const matchesState = selectedOffering !== null
      && proposal.proposed_action.offering_code === selectedOffering
      && selectedPlan !== null
      && (resumesDurablePlan || proposal.proposed_action.payment_plan === selectedPlan);
    const matchesPromotion = proposal.proposed_action.promotion_code === undefined
      || authorizedPromotionCode === proposal.proposed_action.promotion_code;
    if (!paymentLinkRequested || !matchesState || !matchesPromotion
      || (offeredPromotionNeedsAcceptance && !autoAcceptsOfferedPackage)
      || (promotionEligibleForPurchase && authorizedPromotionCode === null)
      || proposal.move.vetoes.includes('payment_link')
      || proposal.move.vetoes.includes('purchase')) {
      reasons.push('ACTION_NOT_AUTHORIZED');
    } else if (!stateFacts.has('state:intake_recorded:v1')) {
      reasons.push('MISSING_INTAKE');
    } else if (!paymentLinkBaseAuthorized) {
      reasons.push('ACTION_NOT_AUTHORIZED');
    } else if (paymentLinkAuthorized) {
      action = {
        type: 'send_payment_link',
        offering_code: selectedOffering,
        payment_plan: selectedPlan,
        ...(authorizedPromotionCode ? { promotion_code: authorizedPromotionCode } : {}),
      };
    } else {
      paymentLinkRefusal = 'confirmation_required';
    }
  }
  if (proposal.proposed_action.type === 'send_test_payment_link') {
    const explicitlyRequested = moves.has('request_payment_link')
      && !proposal.move.vetoes.includes('payment_link')
      && !proposal.move.vetoes.includes('purchase');
    const matchesOffering = selectedOffering !== null
      && proposal.proposed_action.offering_code === selectedOffering;
    if (!explicitlyRequested || !matchesOffering) reasons.push('ACTION_NOT_AUTHORIZED');
    else if (!stateFacts.has('state:intake_recorded:v1')) reasons.push('MISSING_INTAKE');
    else action = proposal.proposed_action;
  }
  if (proposal.proposed_action.type === 'send_course_program') {
    // The model names the course; the backend resolves the official asset (never a model URL).
    const code = proposal.proposed_action.offering_code;
    const known = input.offerings.some((offering) => offering.code === code)
      && input.course_programs?.available_offering_codes.includes(code) === true;
    // Owner 2026-11-05: explaining the classes/temario/content of a course (ask_course_information) or asking for the
    // programme (request_course_program) sends the image + PDF; never on a price/payment/checkout turn.
    // Choosing a course while it is explained is a content turn too (replay 9397adf t04: select_course
    // + temario fell to the technical fallback because the send was refused as not_requested).
    const materialTurn = moves.has('request_course_program') || moves.has('ask_course_information') || moves.has('select_course');
    const commercialTurn = ['ask_payment_options', 'select_payment_plan', 'request_payment_link', 'price_objection', 'defer_payment',
      'decline_purchase', 'report_payment'].some(move => moves.has(move));
    if (!known || !materialTurn || (commercialTurn && !moves.has('request_course_program'))) reasons.push('ACTION_NOT_AUTHORIZED');
    // Already delivered in this conversation: resent only when the customer asks for it again
    // (request_course_program). Otherwise not an error: the text stays and the file is not resent.
    else if (!input.course_programs?.sent_offering_codes.includes(code) || moves.has('request_course_program')) action = proposal.proposed_action;
  }
  if (proposal.proposed_action.type === 'schedule_price_objection_checkin') {
    if (input.course_bonus?.may_schedule_checkin === true && promotionMatchesCurrentInterest) {
      action = proposal.proposed_action;
    }
    else reasons.push('ACTION_NOT_AUTHORIZED');
  }
  if (proposal.proposed_action.type === 'request_promotion_review') {
    const selectedBonusCode = proposal.proposed_action.bonus_offering_code;
    const selectedBonusIsActive = selectedBonusCode !== undefined
      && selectedBonusCode !== capabilityInterestOffering
      && input.offerings.some((offering) => offering.code === selectedBonusCode);
    const bonusSelectionAuthorized = input.course_bonus?.bonus_selection_mode === 'any_active_course'
      ? selectedBonusIsActive
      : selectedBonusCode === undefined
        || input.course_bonus?.bonus_offerings.some(
          (offering) => offering.code === selectedBonusCode,
        ) === true;
    if (input.course_bonus?.may_request_review === true
      && promotionMatchesCurrentInterest
      && bonusSelectionAuthorized) {
      action = proposal.proposed_action;
    }
    else reasons.push('ACTION_NOT_AUTHORIZED');
  }
  if (proposal.proposed_action.type === 'accept_promotion') {
    if (input.course_bonus?.enabled === true || input.course_bonus?.promotion_cycle_id) {
      const requested = proposal.proposed_action;
      const cap = input.course_bonus;
      if (!cap.may_accept_offer || !('promotion_cycle_id' in requested)
        || requested.promotion_cycle_id !== cap.promotion_cycle_id
        || requested.promotion_code !== cap.promotion_code || requested.offer_version !== cap.offer_version
        || requested.interest_offering_code !== cap.interest_offering_code || !promotionMatchesCurrentInterest) {
        return {ok:false,reasons:['COMMERCIAL_TRUTH_VIOLATION'],
          rejection_subjects:['forbidden_promise','direct_bonus:stale_offer_version']};
      }
    }
    if (input.course_bonus?.may_accept_offer === true && promotionMatchesCurrentInterest) {
      action = proposal.proposed_action;
    }
    else reasons.push('ACTION_NOT_AUTHORIZED');
  }
  if (proposal.proposed_action.type === 'offer_course_bonus') {
    const proposed = proposal.proposed_action;
    const cap = input.course_bonus;
    // Model-owned bonus (AGENTS.md "Venta interpretada por el modelo"): the
    // model proposes, the backend validates the permission. The motive comes
    // from the CURRENT message (bonus-motive.ts); persisted memories never
    // authorize. Retention is a quoted purchase decline, once per conversation.
    const batch = input.current_customer_messages ?? [];
    const draftEvidence = { response: proposal.response, proposed_action: proposal.proposed_action,
      move: proposal.move, memory_candidates: proposal.memory_candidates };
    const motiveReason = validateBonusMotiveV1({
      motive: proposed.motive, moves: [proposal.move.move, ...proposal.move.secondary_moves], batch,
      has_delivered_bonus: (cap?.delivered_bonus_offerings?.length ?? 0) > 0,
      retention_used: cap?.ladder?.retention_used ?? false,
      purchase_decline_recorded: draftDeclinesPurchaseV1(draftEvidence, batch),
      previous_turn_asked_price_question: cap?.ladder?.previous_turn_asked_price_question ?? false,
      price_presented: cap?.ladder?.price_presented ?? false,
      prior_price_objection_recorded: cap?.ladder?.prior_price_objection_recorded ?? false,
      promotion_carried_over: (cap?.ladder?.carried_over_bonus_offerings?.length ?? 0) > 0 });
    const checkout = isBonusCheckoutV1({ stage: state.stage, awaiting_reply: state.awaiting_reply,
      payment_link_request_pending: state.payment_link_request?.status === 'pending',
      may_reopen_negotiation: cap?.may_reopen_negotiation }, draftEvidence);
    // Owner 2026-11-03: a literal swap of the single offered bonus is not a new
    // gift, so it needs no price evidence; naming the course is its subject, not a course change.
    const chosen = cap?.rule_bonus?.source === 'customer_request' ? cap.rule_bonus : null;
    const customerChoiceReference = chosen !== null && !changesCourse && !startsFreshSalesCycle
      && proposed.bonus_offering_code === chosen.bonus_offering_code
      && (requestedOffering === chosen.bonus_offering_code
        || (chosen.replaces_offering_code !== undefined && requestedOffering === chosen.replaces_offering_code));
    const swap = chosen !== null && proposed.bonus_offering_code === chosen.bonus_offering_code;
    const inCandidates = cap?.bonus_candidates?.some(candidate => candidate.code === proposed.bonus_offering_code) === true;
    const reason = cap?.enabled !== true ? 'bonus_disabled'
      : checkout || (['accepted', 'attached'].includes(cap.package_status ?? '') && !cap.may_reopen_negotiation) ? 'sale_already_closed'
      : !swap && motiveReason !== null ? 'ladder_step_pending'
      : proposed.bonus_offering_code === capabilityInterestOffering ? 'same_as_paid_course'
      : !swap && !inCandidates && !cap.bonus_offerings.some(o => o.code === proposed.bonus_offering_code) ? 'invalid_offering'
      : proposed.interest_offering_code !== capabilityInterestOffering
        || !(promotionMatchesCurrentInterest || customerChoiceReference)
        || !input.offerings.some(o => o.code === proposed.bonus_offering_code) ? 'invalid_offering'
      : cap.bonus_offerings.some(o => o.code === proposed.bonus_offering_code) && !swap ? 'duplicate_bonus'
      : !swap && cap.bonus_offerings.length >= (cap.max_bonus_courses ?? 0) ? 'bonus_limit_reached' : null;
    // A rejected effect rejects only the effect: the copy is kept and the
    // action stays `none`, unless the copy itself names the gift as a bonus
    // (that wording is the false claim and goes back for repair/removal).
    const namesGiftAsBonus = reason !== null && (
      proposal.course_mentions?.some(mention => mention.role === 'bonus'
        && mention.offering_code === proposed.bonus_offering_code) === true
      || inspectCourseBonusClaimsV1({
        content: [...proposal.response.messages,
          ...(proposal.response.call_offer ? [proposal.response.call_offer] : [])].join('\n'),
        authorized_bonus_names: [],
        known_offering_names: input.offerings.map(offering => offering.display_name),
        paid_offering_names: input.offerings
          .filter(offering => offering.code === proposed.interest_offering_code)
          .map(offering => offering.display_name),
      }).has_unauthorized_claim);
    if (reason && namesGiftAsBonus) return {ok:false,reasons:['COMMERCIAL_TRUTH_VIOLATION'],
      rejection_subjects:reason === 'ladder_step_pending'
        ? courseBonusLadderRejectionSubjectsV1(motiveReason ?? undefined)
        : ['forbidden_promise',`direct_bonus:${reason}`]};
    // The effect is only real if the visible copy names the bonus course; an
    // unnamed bonus rejects the effect alone (copy kept, never delivered).
    const bonusDisplayName = input.offerings.find(o => o.code === proposed.bonus_offering_code)?.display_name;
    const copyNamesBonus = bonusDisplayName !== undefined && copyNamesCourseV1([...proposal.response.messages,
      ...(proposal.response.call_offer ? [proposal.response.call_offer] : [])].join('\n'), bonusDisplayName);
    if (!reason && copyNamesBonus) action = proposed;
  }
  if (
    proposal.proposed_action.type === 'none'
    && input.support_hold_active !== true
    && paymentLinkRequested
    && !(input.current_customer_messages ?? []).some(selectsZelleV1)
    && selectedOffering !== null
    && selectedPlan !== null
    && !proposal.move.vetoes.includes('payment_link')
    && !proposal.move.vetoes.includes('purchase')
    && paymentLinkAuthorized
    && (!offeredPromotionNeedsAcceptance || autoAcceptsOfferedPackage)
    // Completing intake preserves the customer's pending request, but it must
    // not make the backend invent a checkout behind an Agent A confirmation
    // question. An explicit proposed action can still consume the request.
    && !(pendingPaymentRequest !== null && moves.has('provide_contact_details'))
  ) {
    // The model owns the conversational move; the backend owns side effects.
    // Materializing the action encoded by an authorized request is not a
    // conversational plan: it is the same narrow policy mapping used when the
    // model redundantly emits proposed_action, with canonical IDs only.
    action = {
      type: 'send_payment_link',
      offering_code: selectedOffering,
      payment_plan: selectedPlan,
      ...(authorizedPromotionCode ? { promotion_code: authorizedPromotionCode } : {}),
    };
  }

  // Effect authorization and conversational meaning are separate. Preserve
  // the validated selection/consent below, but do not turn this continuation
  // into dispatch, checkout, or a consumed pending request.
  if (input.effects_allowed === false) action = { type: 'none' };
  // An open support problem withdraws every commercial effect, whatever the model proposed.
  if (input.support_hold_active === true) {
    if (proposal.proposed_action.type !== 'none') {
      reasons.push('ACTION_NOT_AUTHORIZED');
      rejectionSubjects.push('support_hold_open');
    }
    action = { type: 'none' };
  }

  // Mandatory identity/effect boundary, including advisory and conversation-only turns.
  // A declaration never creates a purchase selection or authorizes a bonus.
  const hasDeliveredPackage = ['offered','accepted','attached'].includes(input.course_bonus?.package_status ?? '')
    && (input.course_bonus?.delivered_bonus_offerings?.length ?? 0)>0;
  const retainsDurableIdentity = !startsFreshSalesCycle && !(changesCourse && requestedOffering!==null);
  // Catalog deactivation stops new sales, not the identity of an existing
  // selection or delivered obligation. A validated switch/reset still wins.
  const primaryCourse = selectedOffering
    ?? (retainsDurableIdentity ? state.selected_offering_code : null)
    ?? (action.type==='offer_course_bonus' ? action.interest_offering_code : null)
    ?? (retainsDurableIdentity && hasDeliveredPackage ? capabilityInterestOffering : null);
  const packageIsCurrent = input.course_bonus?.interest_offering_code===primaryCourse
    && ['offered','accepted','attached'].includes(input.course_bonus.package_status ?? '');
  // A recommendation that switches the conversational focus is legitimate
  // (prompt: "Si cambia de curso, suelta el anterior"). With no persisted
  // selection or package, a `paid` declaration for another active course is
  // metadata only: it becomes `alternative` (prose untouched). With a durable
  // selection or package the mismatch keeps being rejected.
  const focusOnlyCode = !startsFreshSalesCycle && !(changesCourse && requestedOffering!==null)
    ? input.paid_mention_offering_code ?? null : null;
  const mentionsForValidation = primaryCourse === null && !hasDeliveredPackage
    ? proposal.course_mentions?.map(mention => (
      mention.role==='paid' && mention.offering_code!==focusOnlyCode
        && input.offerings.some(offering=>offering.code===mention.offering_code)
        ? {...mention,role:'alternative' as const} : mention))
    : proposal.course_mentions;
  // Owner 2026-11-10: structural check only. An authorized bonus action
  // declares its paid course; that is the paid identity of this copy, even
  // while an older course is still the persisted selection.
  const mentionPaidCourse = action.type==='offer_course_bonus' ? action.interest_offering_code : primaryCourse;
  // A copy that presents a course as a gift (existing structural detector) is never auto-declared:
  // the undeclared mention keeps the rejection and its repair.
  const giftClaimedInCopy = inspectCourseBonusClaimsV1({
    content:[...proposal.response.messages,...(proposal.response.call_offer ? [proposal.response.call_offer] : [])].join('\n'),
    authorized_bonus_names:[],known_offering_names:input.offerings.map(offering=>offering.display_name),
    paid_offering_names:input.offerings.filter(offering=>offering.code===mentionPaidCourse).map(offering=>offering.display_name),
  }).has_unauthorized_claim
    // Fail-closed only: gift wording can withhold the auto-declaration, never infer a role.
    || /\b(?:regal\w*|gratis|obsequi\w*|bonus)\b/u.test([...proposal.response.messages,proposal.response.call_offer ?? ''].join('\n').toLocaleLowerCase('es'));
  const courseMentions = validateCourseMentionsV1({
    messages:proposal.response.messages,call_offer:proposal.response.call_offer,catalog:input.offerings,
    course_mentions:mentionsForValidation,paid_offering_code:mentionPaidCourse,
    paid_mention_offering_code:!startsFreshSalesCycle && !(changesCourse && requestedOffering!==null)
      ? input.paid_mention_offering_code : null,
    ...(action.type==='offer_course_bonus' ? {authorized_bonus_action:{
      paid_offering_code:action.interest_offering_code,bonus_offering_code:action.bonus_offering_code}} : {}),
    delivered_bonus_offering_codes:packageIsCurrent ? (input.course_bonus?.delivered_bonus_offerings ?? []).map(course=>course.code) : [],
    // Owner 2026-11-18 (D1 by state): an undeclared mention is auto-declared `alternative`
    // unless the course is already a bonus identity in state; those keep the rejection.
    ...(giftClaimedInCopy ? {} : {bonus_protected_offering_codes:[
      ...(input.course_bonus?.bonus_candidates ?? []).map(course=>course.code),
      ...(input.course_bonus?.rule_bonus ? [input.course_bonus.rule_bonus.bonus_offering_code] : []),
      ...(input.course_bonus?.delivered_bonus_offerings ?? []).map(course=>course.code),
      ...(input.course_bonus?.bonus_offerings ?? []).map(course=>course.code),
      ...(action.type==='offer_course_bonus' ? [action.bonus_offering_code] : []),
    ]}),
  });
  if (courseMentions.violations.length>0) return {
    ok:false,
    reasons:unique(courseMentions.violations.map(violation=>violation.code==='COURSE_ROLE_UNDECLARED'
      ? 'COURSE_ROLE_UNDECLARED' as const : 'COMMERCIAL_TRUTH_VIOLATION' as const)),
    rejection_subjects:unique(courseMentions.violations.map(violation=>violation.subject)),
  };

  if (input.support_hold_active === true && reasons.includes('CALL_OFFER_NOT_AUTHORIZED')) return {
    ok: false, reasons: ['CALL_OFFER_NOT_AUTHORIZED'], rejection_subjects: ['support_hold_open'],
  };

  const rejectedActionOnly = proposal.proposed_action.type !== 'none'
    && reasons.length > 0
    && reasons.every((reason) => reason === 'ACTION_NOT_AUTHORIZED' || reason === 'MISSING_INTAKE');
  if (reasons.length > 0
    && !(rejectedActionOnly && input.action_rejections === 'structured')
    && input.semantic_rejections !== 'advisory') return {
    ok: false,
    reasons: unique(reasons),
    ...(rejectionSubjects.length > 0 ? { rejection_subjects: rejectionSubjects } : {}),
  };

  const responseMessages = [...authoredMessages, ...(authoredCallOffer ? [authoredCallOffer] : [])];
  const response = responseMessages
    .join('\n\n').trim();
  if (!response) return {
    ok: false,
    reasons: ['UNSUPPORTED_STATE_ASSERTION'],
    ...(rejectionSubjects.length > 0 ? { rejection_subjects: rejectionSubjects } : {}),
  };

  let nextOffering = startsFreshSalesCycle ? null : state.selected_offering_code;
  let nextPlan = startsFreshSalesCycle ? null : state.selected_payment_plan;
  let stage = effectiveStage;
  let callPreference = effectiveCallPreference;
  let callOfferStatus = effectiveCallOfferStatus;
  let callOfferCount = effectiveCallOfferCount;
  let awaitingReply = effectiveAwaitingReply;
  let paymentLinkRequest: PaymentLinkRequestV1 | null = startsFreshSalesCycle
    ? null
    : state.payment_link_request ?? null;

  // The invitation ledger belongs to one sales cycle. A different course
  // selected after checkout or a closed attempt starts a new sale; carrying
  // the previous course's two invitations made a valid call impossible.
  if (startsFreshSalesCycle) {
    callPreference = 'unknown';
    callOfferStatus = 'not_offered';
    callOfferCount = 0;
  }

  if (paymentLinkRequestedNow && selectedOffering !== null && selectedPlan !== null) {
    paymentLinkRequest = {
      status: 'pending',
      offering_code: selectedOffering,
      payment_plan: selectedPlan,
      requested_by_turn_id: null,
      resolved_by_decision_id: null,
    };
  } else if (paymentRequestWithdrawn
    || ((changesCourse || acceptsPresentedPromotion) && courseChanged)
    || (
    selectsPaymentPlanNow && selectedPlan !== state.selected_payment_plan
  )) {
    paymentLinkRequest = paymentLinkRequest === null ? null : {
      ...paymentLinkRequest,
      status: 'withdrawn',
      resolved_by_decision_id: null,
    };
  }

  if (acceptsPresentedPromotion && capabilityInterestOffering && courseChanged) {
    nextOffering = capabilityInterestOffering;
    nextPlan = null;
    awaitingReply = 'none';
    stage = 'course_selected';
  } else if (changesCourse && requestedOffering) {
    if (courseChanged) {
      nextPlan = null;
      awaitingReply = 'none';
    }
    nextOffering = requestedOffering;
    stage = 'course_selected';
  }
  if (selectsPaymentPlanNow && selectedPlan && selectedOffering) {
    nextOffering = selectedOffering;
    nextPlan = selectedPlan;
    stage = 'plan_selected';
    // A saved plan is not permission to deliver its link. Only the explicit
    // request below can carry that permission through a pending intake.
    awaitingReply = 'payment_confirmation';
  }
  // Checkout starts with identity, not with a payment plan. Persist the
  // model-owned request as a durable checkpoint even when no plan exists yet;
  // otherwise the next customer turn loses the commercial step that prompted
  // those details and the model starts the sale over.
  if (
    requestsPaymentContactDetails
    && selectedOffering !== null
    && !stateFacts.has('state:intake_recorded:v1')
  ) {
    nextOffering = selectedOffering;
    stage = nextPlan === null ? 'course_selected' : 'plan_selected';
    awaitingReply = 'contact_details';
  }
  if (
    paymentLinkRequestedNow
    && selectedOffering !== null
    && selectedPlan !== null
    && !stateFacts.has('state:intake_recorded:v1')
  ) {
    nextOffering = selectedOffering;
    nextPlan = selectedPlan;
    stage = 'plan_selected';
    awaitingReply = 'contact_details';
  }
  if (
    paymentLinkRequestedNow
    && selectedOffering !== null
    && selectedPlan !== null
    && stateFacts.has('state:intake_recorded:v1')
    && !paymentLinkAuthorized
  ) {
    nextOffering = selectedOffering;
    nextPlan = selectedPlan;
    stage = 'plan_selected';
    awaitingReply = 'payment_confirmation';
  }
  // Purchase intent with the intake already recorded and no plan yet: the
  // next canonical plan choice answers this checkpoint (architect F3).
  if (
    paymentLinkRequestedNow
    && selectedOffering !== null
    && selectedPlan === null
    && stateFacts.has('state:intake_recorded:v1')
    && !moves.has('provide_contact_details')
    && awaitingReply !== 'contact_details'
  ) {
    nextOffering = selectedOffering;
    stage = 'course_selected';
    awaitingReply = 'payment_plan';
  }
  if (
    moves.has('provide_contact_details')
    && selectedOffering !== null
    && stateFacts.has('state:intake_recorded:v1')
    && state.stage !== 'payment_link_sent'
    && !(changesCourse && courseChanged)
    && (state.awaiting_reply === 'contact_details'
      || requestsPaymentContactDetails
      || pendingPaymentRequest !== null)
  ) {
    stage = selectedPlan === null ? 'course_selected' : 'plan_selected';
    awaitingReply = 'payment_confirmation';
  }
  // Incident B (owner 2026-11-10): correcting the registration e-mail during
  // checkout, even after a link was sent, invalidates the earlier confirmation.
  // The structured profile update (not wording) reopens the confirmation
  // checkpoint; the next affirmative turn may then request the new link. The
  // stage is kept. Confirmation takes precedence over proactive invitations.
  if (
    moves.has('provide_contact_details')
    && (proposal.profile_updates ?? []).some((update) => update.field === 'correo' && update.value !== null)
    && selectedOffering !== null
    && selectedPlan !== null
    && stateFacts.has('state:intake_recorded:v1')
    && !(changesCourse && courseChanged)
    && action.type !== 'send_payment_link'
    && (state.stage === 'payment_link_sent' || state.awaiting_reply === 'payment_confirmation'
      || pendingPaymentRequest !== null)
  ) {
    awaitingReply = 'payment_confirmation';
  }
  if (
    moves.has('ask_payment_options')
    && selectedOffering !== null
    && stateFacts.has('state:intake_recorded:v1')
    && state.awaiting_reply === 'payment_confirmation'
  ) {
    stage = selectedPlan === null ? 'course_selected' : 'plan_selected';
    awaitingReply = 'payment_plan';
  }
  if (action.type === 'offer_course_bonus' && input.course_bonus?.may_reopen_negotiation === true) {
    stage = selectedPlan === null ? 'course_selected' : 'plan_selected';
    awaitingReply = 'none';
    paymentLinkRequest = null;
  }
  if (supportedChannelChoice) {
    // A refusal rejects the current invitation; it is not a global opt-out.
    // Keep the customer on chat and preserve the offer ledger so one different,
    // situational reminder may still happen later. Explicit opt-out is handled
    // by the channel consent boundary before this policy runs.
    // Data requested for that call is no longer owed (2026-11-05 replay:
    // contact_details stuck as checkout and closed the bonus). Data for a
    // pending payment link keeps its checkpoint.
    const callIntakePending = state.call_preference === 'call' && state.awaiting_reply === 'contact_details'
      && awaitingReply === 'contact_details' && paymentLinkRequest?.status !== 'pending';
    callPreference = 'chat';
    if (callOfferStatus !== 'not_offered') callOfferStatus = 'declined';
    if (awaitingReply === 'call_or_chat' || callIntakePending) awaitingReply = 'none';
    // Choosing chat with the course and the whole intake already recorded
    // (typically back from a call, whether or not the terminal call already
    // released the handoff): the sale resumes at the plan checkpoint, which
    // authorizes only a canonical plan choice (2026-11-05 owner test and
    // golden case48: «el de 12 cuotas» → «no te entendí»). Only a link request
    // already pending resumes the payment confirmation; nothing else becomes consent.
    if (['handoff', 'course_selected', 'plan_selected'].includes(stage) && awaitingReply === 'none' && nextOffering !== null
      && stateFacts.has('state:intake_recorded:v1') && !selectedPurchasePaid
      && paymentLinkRequest?.status !== 'consumed') {
      awaitingReply = paymentLinkRequest?.status === 'pending' ? 'payment_confirmation' : 'payment_plan';
    }
  }
  const beforeInvitation = callOfferCanAdvanceState && !supportedChannelChoice
    ? { call_offer_status: callOfferStatus, awaiting_reply: awaitingReply, call_preference: callPreference }
    : undefined;
  if (beforeInvitation) {
    callOfferCount = Math.min(2, callOfferCount + 1) as 1 | 2;
    if (callPreference === 'declined') callPreference = 'chat';
    callOfferStatus = 'offered';
    if (awaitingReply !== 'contact_details'
      && awaitingReply !== 'payment_confirmation'
      && paymentLinkRequest?.status !== 'pending') awaitingReply = 'call_or_chat';
  }
  if (action.type === 'request_call_now') {
    callPreference = 'call';
    callOfferStatus = 'accepted';
    awaitingReply = 'none';
    stage = 'handoff';
  // Historical call consent must not overwrite a newer payment checkpoint or
  // reopen availability after a fulfilled handoff. Resume only a pending call.
  } else if (callRequestSupported && (moves.has('request_call') || (
    state.awaiting_reply === 'call_or_chat'
    && !selectsPaymentPlanNow && !paymentLinkRequested
  ) || completesAcceptedCallIntake)) {
    // The customer chose the call, but dispatch always waits for a later
    // availability confirmation. Persist the prepared call while the agent
    // asks for that confirmation or for a missing callable number.
    callPreference = 'call';
    callOfferStatus = 'accepted';
    awaitingReply = input.call_policy.intake_ready === false
      ? 'contact_details'
      : 'call_or_chat';
  }
  if (action.type === 'send_payment_link') {
    nextOffering = action.offering_code;
    nextPlan = action.payment_plan;
    awaitingReply = 'none';
    stage = 'payment_link_sent';
    paymentLinkRequest = {
      status: 'consumed',
      offering_code: action.offering_code,
      payment_plan: action.payment_plan,
      requested_by_turn_id: paymentLinkRequest?.requested_by_turn_id ?? null,
      resolved_by_decision_id: null,
    };
  }
  if (paymentRequestWithdrawn) awaitingReply = 'none';
  if (purchaseDeclined) {
    stage = 'closed';
    awaitingReply = 'none';
  }

  return {
    ok: true,
    response,
    response_messages: responseMessages,
    ...(beforeInvitation ? { before_call_invitation: beforeInvitation } : {}),
    action,
    authorized_fact_ids: unique(authorizedFactIds),
    state_facts: stateFacts,
    auto_accept_promotion: autoAcceptsOfferedPackage && action.type === 'send_payment_link',
    ...(paymentLinkRefusal ? { payment_link_refusal: paymentLinkRefusal } : {}),
    discussed_offering_code: acceptsPresentedPromotion
      ? capabilityInterestOffering
      : requestedOffering,
    ...(reasons.length > 0 ? { advisory_reasons: unique(reasons) } : {}),
    ...(rejectionSubjects.length > 0 ? { rejection_subjects: rejectionSubjects } : {}),
    transition: {
      selected_offering_code: nextOffering,
      selected_payment_plan: nextPlan,
      stage,
      call_preference: callPreference,
      call_offer_status: callOfferStatus,
      call_offer_count: callOfferCount,
      awaiting_reply: awaitingReply,
      payment_reported: plannedPaymentReported,
      ...(startsFreshSalesCycle ? { reset_payment_reported: true as const } : {}),
      payment_link_request: paymentLinkRequest,
    },
  };
}
