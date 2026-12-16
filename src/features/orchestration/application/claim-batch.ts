import type { SupportIssueKindV1 } from '@/shared/conversation/support-hold'
import { isZelleEnabled } from '@/features/payments/domain/zelle';

import type { ChatFollowupCapability } from '@/shared/conversation/chat-followup';
import { resolveCatalogFromSnapshot, latestAgentTurnMessages, deriveCourseSelection, activeSessionRecentTurns,
  currentFactualCourseReferencesV1, deriveCourseFamilyOfferingsV1 } from '../domain/course-focus';
import { computeActionRequirementsV1, type ActionRequirementV1 } from '@/shared/conversation/action-requirements';
import type { ContactProfileContextV1 } from '@/shared/conversation/contact-profile-contract';
import type { RecordedNegotiationFactsV1 } from '@/shared/conversation/negotiation-facts';
import { evaluateTurnPolicy, type TurnPolicy } from '../domain/turn-policy';
import { isLiveAppointmentAcceptance } from '@/features/calls/domain/call-appointments';
import type { BusinessContextView, CatalogIndexView } from '../domain/business-context';
import type { SalesContextState } from '@/features/sales/domain/sales-context';
import type { ConversationStateV1 } from '@/features/conversation/domain/conversation-pipeline';
import {
  effectiveConversationStateV1,
  type ContactIntakeFieldV1,
  type ContactIntakeV1,
} from '@/features/conversation/domain/conversation-planner';
import {
  customerResumesCommercialFlowAfterCallV1,
  reconcileTerminalCallStateV1,
} from '@/features/conversation/domain/call-lifecycle-reconciliation';
import { loadConversationSessionConfig } from '@/lib/config';
import {
  catalogDetailRequestOmitsSubject,
  isCatalogDetailRequest,
  isCatalogRequestNeutral,
  type CatalogResolution,
} from '../domain/catalog-resolution';
import { capRetrievedItems } from '../domain/retrieved-context';
import {
  classifyBatchSalesSignal,
} from '../domain/sales-signal';
import { evaluateCallOfferPolicy } from '../domain/call-offer-policy';
import { PROACTIVE_CALL_OFFER_LIMIT_V1 } from '@/shared/conversation/call-offer-format';
import {
  resolveAgentLoopModeV3,
  type AgentLoopModeV3,
  type AgentLoopRolloutReaderV3,
} from '../domain/agent-loop-rollout';
import type { SalesProfileMemoriesV1 } from '@/shared/conversation/sales-profile';
import { claimFichasV1, type ClaimFichaV1 } from '@/shared/catalog/gabi-fichas';
import { isTrivial } from '@/lib/heuristics/triviality';
import { isExplicitOptOut } from '@/lib/heuristics/opt-out';
import type {
  ActiveCallFact,
  BatchMessage,
  ClaimedCallFacts,
  ClaimOutcome,
  LastCallResultFact,
  OrchestrationStore,
  RecentTurn,
} from '../ports/orchestration-store';
import type {
  KnowledgeRetriever,
  MemoryRetriever,
  QueryEmbedder,
  RetrievedKnowledge,
  RetrievedMemory,
} from '../ports/retrieval';
import type { SaleContinuityV1 } from '@/features/payments/application/resolve-sale-continuity';
import type { PaymentVerificationV1 } from '@/features/payments/application/read-payment-verification';
import type { OpenPurchaseV1 } from '@/features/payments/application/read-open-purchases';
import {
  paymentMissingFieldsV1,
  unknownCallIntakeReadinessV1,
  type CallIntakeReadinessV1,
} from '@/features/calls/domain/call-intake-readiness';
import type { CourseBonusCapabilityV1 } from '@/features/promotions/application/read-course-bonus-capability';

/**
 * Claim a batch and, only if this caller won it, build the one controlled
 * context the model is allowed to see.
 *
 * Two rules shape this use case:
 *
 * 1. Nothing derived happens before the claim. A losing caller must cost
 *    nothing — no embedding, no summary, no knowledge lookup — otherwise a
 *    five-message burst pays five times for one answer.
 * 2. Retrieval is advisory. pgvector or Gemini failing degrades the context and
 *    flags it; it never fails the turn. Structured facts and recent messages
 *    are always present, which is what the contradiction priority order in the
 *    memory strategy depends on.
 */

export interface ClaimBatchDependencies {
  readonly onClaimed?: () => Promise<void>;
  readonly negotiationFacts?: (input: { source_turn_id: string; contact_id: string; conversation_id: string;
    selected_offering_code: string | null }) => Promise<RecordedNegotiationFactsV1 | null>;
  readonly salesProfile?: (input: { source_turn_id: string; contact_id: string; conversation_id: string }) => Promise<SalesProfileMemoriesV1 | null>;
  readonly store: OrchestrationStore;
  readonly embedding: QueryEmbedder;
  readonly memory: MemoryRetriever;
  readonly knowledge: KnowledgeRetriever;
  readonly limits: ContextLimits;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
  /** Monotonic wall clock for PII-free stage timings. */
  readonly monotonicNow?: () => number;
  /** Clock for the call-offer policy's offer-expiry and cooldown math. Defaults to the real time. */
  readonly now?: () => string;
  /**
   * Loads the configured workspace's bounded detail snapshot plus its complete
   * compact identity index. The workspace is fixed by backend configuration —
   * this dependency takes no argument a caller could vary per request.
   */
  readonly business?: {
    load(): Promise<BusinessContextView | null>;
    loadCompleteIndex?(): Promise<CatalogIndexView | null>;
    loadByCode?(code: string): Promise<BusinessContextView | null>;
  };
  /** Durable commercial state. It outranks history/vector but not this batch. */
  readonly sales?: { load(contactId: string): Promise<SalesContextState | null> };
  /** Conversation-scoped V1 state. Read only when its rollout flag is on. */
  readonly conversationState?: {
    load(conversationId: string, contactId: string): Promise<ConversationStateV1 | null>;
  };
  /** Earlier model-authored `already_said` markers of the verified conversation family. */
  readonly priorAlreadySaid?: (input: { conversationId: string; contactId: string; sourceTurnId: string }) => Promise<readonly string[]>;
  /** Copies a verified sale from a linked conversation into this one's empty state, before it is loaded. */
  readonly saleContinuity?: (input: { conversationId: string; contactId: string; materialize: boolean }) => Promise<SaleContinuityV1>;
  /** Single backend-owned rollout flag projected into the claimed contract. */
  readonly conversationPipelineEnabled?: boolean;
  /** Independent Agent A brain rollout controls. They are mutually exclusive at config load. */
  readonly agentABrainEnabled?: boolean;
  readonly agentAContextScoping?: boolean;
  readonly agentARepairEnabled?: boolean;
  readonly agentAStateAssertions?: boolean;
  readonly agentASingleRoute?: boolean;
  /** Inyectable para test; por defecto lee `contacts` con el cliente compartido. */
  readonly contactProfileContext?: (input: { contactId: string; conversationId: string; batchId: string }) => Promise<ContactProfileContextV1 | null>;
  readonly contactIntake?: (contactId: string) => Promise<ContactIntakeV1>;
  /** The contact's open support hold (student with an unresolved problem), or null. */
  readonly supportHold?: (contactId: string) => Promise<{ readonly kind: SupportIssueKindV1; readonly opened_at: string } | null>;
  /** Canonical call gate. Unknown never means ready. */
  readonly callIntakeReadiness?: (
    contactId: string,
    conversationId: string,
  ) => Promise<CallIntakeReadinessV1>;
  /** A delivered reply proposed a corrected phone the customer has not confirmed. */
  readonly phoneCorrectionPending?: (input: { latest_message_id: string; call_phone: string }) => Promise<boolean>;
  readonly chatFollowup?: (input: { turn_id: string; conversation_id: string; contact_id: string }) => Promise<ChatFollowupCapability | null>;
  readonly liveCallAppointment?: (input: { turn_id: string; conversation_id: string; contact_id: string }) => Promise<boolean>;
  /** Canonical Stripe ledger projection; customer text never supplies it. */
  readonly paymentVerification?: (contactId: string, purchase?: {
    call_offer_conversation_id?: string;
    offering_code: string | null;
    plan_code: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  }) => Promise<PaymentVerificationV1 | null>;
  /** Durable checkouts of this chat's verified sale family. Informational: read independently of the selected course. */
  readonly openPurchases?: (input: { contactId: string; conversationId: string }) => Promise<readonly OpenPurchaseV1[]>;
  /** Backend-authorized promotion projection. A failure must resolve to null, never block the turn. */
  readonly courseBonusCapability?: (input: {
    source_turn_id?: string;
    contact_id: string;
    conversation_id: string;
    channel: 'text' | 'voice';
    selected_offering_code: string | null;
  }) => Promise<CourseBonusCapabilityV1 | null>;
  /** Programme PDFs the agent may send and those already sent. A failure resolves to null. */
  readonly courseProgramsCapability?: (input: { conversation_id: string }) => Promise<{
    readonly available_offering_codes: readonly string[];
    readonly sent_offering_codes: readonly string[];
  } | null>;
  readonly agentABrainShadow?: boolean;
  /** Runtime rollout resolved after the batch is owned and its contact is canonical. */
  readonly agentLoopRollout?: AgentLoopRolloutReaderV3;
}

export interface ContextLimits {
  readonly recentTurns: number;
  readonly memoryResults: number;
  readonly memoryMinSimilarity: number;
  readonly memoryMaxChars: number;
  readonly knowledgeResults: number;
  readonly knowledgeMinSimilarity: number;
  readonly knowledgeMaxCharsPerItem: number;
  readonly knowledgeMaxTotalChars: number;
  readonly leaseMs: number;
}

export const DEFAULT_CONTEXT_LIMITS: ContextLimits = {
  recentTurns: 20,
  // 2-5 memories. Beyond that the recalled text starts outweighing the
  // structured facts it is supposed to lose against. Memory is contact-scoped,
  // so a slightly broader threshold is safe and supports meta-questions such
  // as "¿qué objetivo te conté?" whose wording differs from the stored fact.
  memoryResults: 5,
  memoryMinSimilarity: 0.5,
  memoryMaxChars: 512,
  knowledgeResults: 5,
  knowledgeMinSimilarity: 0.75,
  knowledgeMaxCharsPerItem: 1_200,
  knowledgeMaxTotalChars: 4_000,
  leaseMs: 120_000,
};

export interface ClaimBatchInput {
  readonly batch_id: string;
  readonly claimed_by: string;
  readonly trace_id: string;
}

/**
 * The controlled sales/call context handed to Agent A on every claimed turn.
 *
 * `allowed_actions` is the only thing this shape grants. It starts from the
 * pure call-offer policy and may be widened only by the persisted
 * direct-request availability checkpoint after canonical intake is ready. `mode`
 * is a coarse label over the same underlying facts (open offer, active call,
 * last call result) so the prompt can describe where the conversation is
 * without re-deriving it. `course_of_interest` has no source in this task:
 * a later task lets Agent A's own decision supply it, so it stays `null`
 * until then — inventing a heuristic for it here would be a guess, not a fact.
 */
export interface ClaimedSalesContext {
  readonly mode: 'advising' | 'awaiting_call_consent' | 'call_pending' | 'in_call' | 'post_call';
  readonly stage: SalesContextState['stage'];
  readonly course_of_interest: string | null;
  /** Stable catalog identity; display names are not unique across academies. */
  readonly offering_code: string | null;
  /** Durable backend-selected plan; never inferred from semantic memory. */
  readonly selected_payment_plan: SalesContextState['selected_payment_plan'];
  readonly open_call_offer: { readonly decision_id: string; readonly expires_at: string } | null;
  /** Live offer consumed by this turn's explicit acceptance. */
  readonly accepted_call_offer: { readonly decision_id: string; readonly expires_at: string } | null;
  readonly active_call: { readonly call_id: string; readonly status: string } | null;
  readonly allowed_actions: Array<'offer_call' | 'request_call_now'>;
  readonly last_call_result: { readonly call_id: string; readonly result: string | null; readonly ended_at: string } | null;
}

export interface ClaimedTurn {
  readonly outcome: 'claimed';
  readonly trace_id: string;
  readonly batch: {
    readonly id: string;
    readonly claim_token: string;
    readonly conversation_id: string;
    readonly contact_id: string;
    readonly lease_until: string;
    readonly hard_deadline_at: string;
    readonly message_count: number;
    readonly stolen: boolean;
  };
  readonly turn_id: string;
  readonly policy: TurnPolicy;
  /** Qué falta del intake de cuatro campos. */
  readonly zelle_payment_enabled?: boolean;
  readonly contact_intake_missing: readonly ContactIntakeFieldV1[];
  /** Valores canónicos necesarios para que el agente confirme los datos sin
   * reconstruirlos desde texto viejo ni volver a pedirlos. */
  readonly contact_intake: ContactIntakeV1;
  readonly call_intake_readiness: Pick<CallIntakeReadinessV1, 'status' | 'requirements' | 'payment_requirements'>;
  readonly contact_profile?: ContactProfileContextV1 | null;
  /** Open support problem of a student. While present no sale, link, promotion or call is authorized. */
  readonly support_hold?: { readonly status: 'open'; readonly kind: SupportIssueKindV1; readonly opened_at: string } | null;
  readonly payment_verification: PaymentVerificationV1 | null;
  /** Additive and informational (no URL): never selects a course or plan nor authorizes anything. */
  readonly open_purchases?: readonly OpenPurchaseV1[];
  readonly course_bonus_capability?: CourseBonusCapabilityV1 | null;
  readonly chat_followup?: ChatFollowupCapability;
  readonly course_programs?: { readonly available_offering_codes: readonly string[]; readonly sent_offering_codes: readonly string[] };
  readonly negotiation_facts?: RecordedNegotiationFactsV1 | null;
  /** Persisted commercial memories (latest per type/key), each with its source quote. */
  readonly sales_profile?: SalesProfileMemoriesV1 | null;
  /** Top-level and additive (bot v213 ignores it): what a payment-link action still lacks. */
  readonly action_requirements?: readonly ActionRequirementV1[];
  /** Model-authored `already_said` markers of the verified family's earlier turns, newest first (<=5). */
  readonly continuity?: { readonly prior_already_said: readonly string[] };
  /** Verified sale continuity from a linked WhatsApp conversation. Absent = none. */
  readonly sale_continuity?: { readonly status: 'none' | 'single' | 'ambiguous'; readonly candidate_offering_codes?: readonly string[] };
  /** Gabi's fichas: the course in focus and the current bonus candidates only. */
  readonly catalog_fichas?: readonly ClaimFichaV1[];
  readonly contact: {
    readonly id: string;
    readonly status: 'prospecto' | 'cliente' | 'inactivo';
    readonly name: string | null;
    readonly blocked: boolean;
    readonly consent_status: 'allowed' | 'revoked' | 'unknown';
    readonly opted_in_at: string;
  };
  readonly context: {
    /** The messages this decision must answer, in stable order. */
    readonly batch_messages: BatchMessage[];
    readonly recent_turns: RecentTurn[];
    /** Complete interventions dedicated to the conversational brain. */
    readonly logical_recent_turns?: RecentTurn[];
    readonly prior_lead_replies?: number;
    readonly prior_agent_replies?: number;
    readonly silence_offer_reserved?: boolean;
    readonly summary: { text: string | null; version: number; updated_at: string | null };
    readonly selected_memories: RetrievedMemory[];
    readonly long_term_memory_available: boolean;
    readonly knowledge_base: RetrievedKnowledge[];
    readonly knowledge_base_available: boolean;
    /** Results the budget refused. Reported so a cap is never a silent omission. */
    readonly knowledge_base_dropped: number;
    /** Retrieved documents that tried to read as instructions. */
    readonly injection_suspected_count: number;
  };
  readonly sales_context: ClaimedSalesContext;
  readonly features: {
    readonly agent_loop_v3_mode: AgentLoopModeV3;
    readonly conversation_pipeline_v1_enabled: boolean;
    readonly agent_a_brain_v1_enabled: boolean;
    readonly agent_a_context_scoping: boolean;
    readonly agent_a_repair_enabled: boolean;
    readonly agent_a_state_assertions: boolean;
    readonly agent_a_single_route: boolean;
    readonly agent_a_brain_v1_shadow: boolean;
  };
  readonly conversation_state_v1: Pick<
    ConversationStateV1,
    | 'selected_offering_code'
    | 'selected_payment_plan'
    | 'stage'
    | 'call_preference'
    | 'call_offer_status'
    | 'call_offer_count'
    | 'awaiting_reply'
    | 'payment_link_request'
    | 'version'
  > & { readonly payment_reported: boolean } | null;
  /** Current-batch catalog verdict from the complete compact identity index. */
  readonly catalog_resolution: CatalogResolution;
  /** Complete compact index; detail payload remains separately bounded. */
  readonly catalog_index: CatalogIndexView | null;
  /** Backend-classified route consumed by Botpress; null means a model is required. */
  readonly deterministic_route:
    | 'greeting'
    | 'call_direct_request'
    | 'call_accepted_offer'
    | 'call_phone_required'
    | 'call_already_active'
    | 'call_acceptance_clarification'
    | null;
  readonly diagnostics: {
    readonly timings: {
      readonly claim_total_ms: number;
      readonly core_db_ms: number;
      readonly shared_embedding_ms: number;
      readonly memory_search_ms: number;
      readonly knowledge_search_ms: number;
      readonly business_snapshot_ms: number;
    };
    readonly counters: {
      readonly embedding_calls: number;
      readonly memory_search_calls: number;
      readonly knowledge_search_calls: number;
      readonly business_snapshot_calls: number;
      readonly catalog_calls: number;
    };
  };
  /** Configured workspace's commercial facts; null when unavailable. */
  readonly business_context: BusinessContextView | null;
  readonly business_context_available: boolean;
  readonly existing_result: {
    readonly decision_id: string;
    readonly outbound_id: string | null;
    readonly delivery_status: string | null;
    readonly next_state: 'completed' | 'waiting_user';
  } | null;
}

export interface UnclaimedTurn {
  readonly outcome: Exclude<ClaimOutcome, 'claimed'>;
  readonly trace_id: string;
  readonly batch_id: string;
  readonly retry_after_ms: number;
}

export type ClaimBatchResult = ClaimedTurn | UnclaimedTurn;

export class BatchFactsMissingError extends Error {
  readonly code = 'BATCH_FACTS_MISSING';
  constructor(batch_id: string) {
    super(`Claimed batch has no readable facts: ${batch_id}`);
    this.name = 'BatchFactsMissingError';
  }
}

function mapDeliveryStatus(state: string | null): string | null {
  if (state === 'submitted' || state === 'delivered') return 'submitted_to_botpress';
  if (state === 'failed_retryable' || state === 'dead_letter' || state === 'cancelled') return 'failed';
  return state;
}

/**
 * The retrieval query is the batch as the customer wrote it. Using only the
 * last message would miss the burst's actual subject ("hola" / "sobre el curso"
 * / "cuánto sale").
 */
function retrievalQuery(messages: BatchMessage[]): string {
  return messages
    .map((message) => message.content)
    .join('\n')
    .slice(0, 4096)
    .trim();
}

/** The open-purchases read is informational: a slow database must never hold the turn, so it is omitted after this bound. */
const OPEN_PURCHASES_TIMEOUT_MS = 2000;
async function boundedOpenPurchases(
  pending: Promise<readonly OpenPurchaseV1[]> | undefined, traceId: string,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<readonly OpenPurchaseV1[]> {
  if (!pending) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('OPEN_PURCHASES_TIMEOUT')), OPEN_PURCHASES_TIMEOUT_MS);
  });
  try {
    return await Promise.race([pending, timeout]);
  } catch (error) {
    log('orchestration.claim.open_purchases_unavailable', { trace_id: traceId,
      error: error instanceof Error ? error.name : 'UNKNOWN' });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const EXACT_GREETINGS = new Set([
  'hola',
  'buenas',
  'buen dia',
  'buenas tardes',
  'buenas noches',
  'hola buenas',
  'hola buen dia',
  'hola buenas tardes',
  'hola buenas noches',
]);

function normalizeGreeting(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * One backend classifier decides whether retrieval/model work is unnecessary.
 * Botpress consumes the resulting enum; it does not maintain a second regex
 * vocabulary that could drift from the claim-time decision.
 */
function deterministicRoute(input: {
  batchMessages: readonly BatchMessage[];
  policy: TurnPolicy;
  salesContext: ClaimedSalesContext;
}): ClaimedTurn['deterministic_route'] {
  if (
    input.policy.allowed_response_types.includes('social_reply')
    && input.batchMessages.length > 0
    && input.batchMessages.every((message) => (
      message.message_type === 'text' && EXACT_GREETINGS.has(normalizeGreeting(message.content))
    ))
  ) {
    return 'greeting';
  }

  if (
    input.batchMessages.length === 0
    || input.batchMessages.some((message) => message.message_type !== 'text')
  ) return null;

  const signal = classifyBatchSalesSignal(
    input.batchMessages.map((message) => message.content),
  );
  if (
    signal.type === 'direct_call_request'
    && (input.salesContext.mode === 'call_pending' || input.salesContext.mode === 'in_call')
  ) {
    return 'call_already_active';
  }
  if (
    signal.type === 'direct_call_request'
    && input.salesContext.allowed_actions.includes('request_call_now')
  ) {
    return 'call_direct_request';
  }
  if (signal.type === 'call_acceptance') {
    if (
      input.salesContext.accepted_call_offer
      && input.salesContext.allowed_actions.includes('request_call_now')
    ) {
      return 'call_accepted_offer';
    }
    if (input.salesContext.allowed_actions.includes('request_call_now')) {
      // A post-call retry prompt is durable state, but it is not an
      // agent_decisions call_offer and therefore carries no offer decision FK.
      // Treat the customer's explicit retry as a fresh direct request.
      return 'call_direct_request';
    }
    if (!input.salesContext.accepted_call_offer) return 'call_acceptance_clarification';
  }
  return null;
}

/**
 * A call in one of the ledger's active statuses is `in_progress` (the call is
 * actually connected) or one of the other active statuses (still being set
 * up). Everything else about the status string is opaque to this layer.
 */
function deriveSalesMode(input: {
  activeCall: ActiveCallFact | null;
  openCallOffer: { decision_id: string; expires_at: string } | null;
  lastCallResult: LastCallResultFact | null;
}): ClaimedSalesContext['mode'] {
  if (input.activeCall) {
    return input.activeCall.status === 'in_progress' ? 'in_call' : 'call_pending';
  }
  if (input.openCallOffer) return 'awaiting_call_consent';
  // A call happened and nothing newer (offer or call) has started since.
  // The turn that actually delivers the handback is a later task's job; this
  // context only reports that the most recent sales event was a finished call.
  if (input.lastCallResult) return 'post_call';
  return 'advising';
}

/**
 * Combine the raw call facts with the deterministic policy from Task 1 into
 * the bounded shape Agent A is allowed to see. This is the only place that
 * calls `evaluateCallOfferPolicy` — the adapter never touches policy, and the
 * policy itself never touches SQL.
 */
function buildSalesContext(input: {
  callFacts: ClaimedCallFacts;
  batchMessageTexts: readonly string[];
  consentRevoked: boolean;
  blocked: boolean;
  now: string;
}): ClaimedSalesContext {
  // The whole burst is classified, newest decisive message first: a direct
  // "llamame" buried under a trailing "gracias" still opens the call path,
  // and a decline after an earlier request still wins.
  const signal = classifyBatchSalesSignal(input.batchMessageTexts);
  const policyResult = evaluateCallOfferPolicy({
    now: input.now,
    signal,
    openOffer: input.callFacts.open_offer
      ? { decisionId: input.callFacts.open_offer.decision_id, offeredAt: input.callFacts.open_offer.offered_at }
      : null,
    openRetry: input.callFacts.open_retry_prompt
      ? {
          callId: input.callFacts.open_retry_prompt.call_id,
          offeredAt: input.callFacts.open_retry_prompt.offered_at,
        }
      : null,
    // The durable decline marker (intent = 'commercial_decline') loaded with
    // the other call facts; drives the 30-minute cooldown across turns.
    lastDeclineAt: input.callFacts.last_decline_at,
    optedOut: input.consentRevoked,
    blocked: input.blocked,
    activeCall: input.callFacts.active_call !== null,
  });

  const openCallOffer = policyResult.openOffer
    ? { decision_id: policyResult.openOffer.decisionId, expires_at: policyResult.openOffer.expiresAt }
    : null;
  const acceptedCallOffer = policyResult.acceptedOffer
    ? {
        decision_id: policyResult.acceptedOffer.decisionId,
        expires_at: policyResult.acceptedOffer.expiresAt,
      }
    : null;

  return {
    mode: deriveSalesMode({
      activeCall: input.callFacts.active_call,
      openCallOffer,
      lastCallResult: input.callFacts.last_call_result,
    }),
    stage: 'exploring',
    course_of_interest: null,
    offering_code: null,
    selected_payment_plan: null,
    open_call_offer: openCallOffer,
    accepted_call_offer: acceptedCallOffer,
    active_call: input.callFacts.active_call,
    allowed_actions: policyResult.allowedActions,
    last_call_result: input.callFacts.last_call_result,
  };
}

/** Transitional mirror for old in-process doubles/older producer revisions. */
function indexFromBusinessContext(context: BusinessContextView): CatalogIndexView {
  return {
    as_of: context.as_of,
    offerings_total: context.offerings.length + context.offerings_truncated,
    offerings: context.offerings.map((offering) => ({
      code: offering.code,
      display_name: offering.display_name,
      academy: offering.academy,
      aliases: offering.aliases,
    })),
    injection_suspected_count: context.injection_suspected_count,
  };
}

export async function claimBatch(
  input: ClaimBatchInput,
  deps: ClaimBatchDependencies
): Promise<ClaimBatchResult> {
  const { store, embedding, memory, knowledge, limits } = deps;
  const log = deps.log ?? (() => {});
  const monotonicNow = deps.monotonicNow ?? (() => Date.now());
  const claimStartedAt = monotonicNow();
  const timings = {
    claim_total_ms: 0,
    core_db_ms: 0,
    shared_embedding_ms: 0,
    memory_search_ms: 0,
    knowledge_search_ms: 0,
    business_snapshot_ms: 0,
  };
  const counters = {
    embedding_calls: 0,
    memory_search_calls: 0,
    knowledge_search_calls: 0,
    business_snapshot_calls: 0,
    catalog_calls: 0,
  };

  const claim = await store.claimBatch({
    batch_id: input.batch_id,
    claimed_by: input.claimed_by,
    lease_ms: limits.leaseMs,
  });

  if (claim.outcome !== 'claimed') {
    log('orchestration.claim.not_owner', {
      trace_id: input.trace_id,
      batch_id: input.batch_id,
      outcome: claim.outcome,
    });
    return {
      outcome: claim.outcome,
      trace_id: input.trace_id,
      batch_id: claim.batch_id,
      retry_after_ms: claim.retry_after_ms,
    };
  }

  // Only the lease winner can indicate activity, before context loading.
  await deps.onClaimed?.();

  // One inward port call projects facts, current messages and call state from
  // one database snapshot. Claim/decision locks remain untouched; only the
  // read fan-out is consolidated.
  const coreStartedAt = monotonicNow();
  let core;
  try {
    core = await store.loadClaimedBatchContext({
      batch_id: claim.batch_id,
      recent_turns_limit: limits.recentTurns,
    });
  } finally {
    timings.core_db_ms = Math.max(0, monotonicNow() - coreStartedAt);
  }

  if (!core) throw new BatchFactsMissingError(claim.batch_id);
  const { facts, batch_messages: batchMessages, call_facts: callFacts } = core;
  const recentTurns = activeSessionRecentTurns(
    facts.recent_turns,
    batchMessages,
    loadConversationSessionConfig().sessionIdleMs,
  );
  const logicalRecentTurns = activeSessionRecentTurns(
    core.logical_recent_turns ?? recentTurns,
    batchMessages,
    loadConversationSessionConfig().sessionIdleMs,
  );

  const explicitOptOut = batchMessages.some(
    (message) => (
      message.message_type === 'text'
      && message.opt_out_ack_eligible === true
      && isExplicitOptOut(message.content)
    ),
  );
  const policy = evaluateTurnPolicy({
    contact_status: facts.contact.status,
    lifecycle_status: facts.contact.lifecycle_status,
    deleted_at: facts.contact.deleted_at,
    consent_status: facts.contact.consent_status,
    // Ingest has already persisted the revocation by claim time. Preserve the
    // current batch evidence as well: it is what authorizes the one legal
    // acknowledgement and must not be confused with an older revocation.
    explicit_opt_out: explicitOptOut,
    unsupported_message: facts.unsupported_message,
  });

  const query = retrievalQuery(batchMessages);

  const initialSalesContext = buildSalesContext({
    callFacts,
    // Each message is classified on its own, never joined into one string —
    // concatenation would blur an unambiguous short reply ("sí") into a
    // longer text the classifier must not guess at.
    batchMessageTexts: batchMessages.map((message) => message.content),
    consentRevoked: facts.contact.consent_status === 'revoked',
    blocked: policy.blocked,
    now: (deps.now ?? (() => new Date().toISOString()))(),
  });
  let deterministic_route = deterministicRoute({
    batchMessages,
    policy,
    salesContext: initialSalesContext,
  });
  const optOutAcknowledgementOnly =
    policy.allowed_response_types.length === 1
    && policy.allowed_response_types[0] === 'opt_out_ack';

  // Commercial data is independent from vector retrieval, so start its one
  // bounded statement immediately and join it only before returning the claim.
  let business_context: BusinessContextView | null = null;
  let business_context_available = false;
  let catalog_index: CatalogIndexView | null = null;
  let persisted_sales_context: SalesContextState | null = null;
  let persisted_conversation_state: ConversationStateV1 | null = null;
  let agentLoopMode: AgentLoopModeV3 = 'off';
  const businessTask = (async () => {
    if (!policy.may_respond || optOutAcknowledgementOnly || !deps.business) return;
    counters.business_snapshot_calls += 1;
    const businessStartedAt = monotonicNow();
    try {
      const [contextResult, indexResult, salesContextResult] = await Promise.all([
        deps.business.load(),
        deps.business.loadCompleteIndex
          ? (counters.catalog_calls += 1, deps.business.loadCompleteIndex())
          : Promise.resolve(null),
        deps.sales ? deps.sales.load(facts.contact.id) : Promise.resolve(null),
      ]);
      business_context = contextResult;
      // Compatibility fallback preserves the old producer's explicit
      // truncation signal. A truncated fallback remains unavailable; a full
      // index is never fabricated from a partial detail payload.
      catalog_index = indexResult ?? (
        contextResult !== null ? indexFromBusinessContext(contextResult) : null
      );
      persisted_sales_context = salesContextResult;
      business_context_available = business_context !== null;
      if (business_context === null) {
        log('orchestration.claim.business_context_missing', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
        });
      } else if (business_context.offerings_truncated > 0) {
        log('orchestration.claim.business_context_truncated', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
          offerings_truncated: business_context.offerings_truncated,
        });
      }
      if (catalog_index === null) {
        log('orchestration.claim.catalog_index_missing', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
        });
      } else if (catalog_index.offerings_total !== catalog_index.offerings.length) {
        log('orchestration.claim.catalog_index_incomplete', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
          offerings_total: catalog_index.offerings_total,
          offerings_loaded: catalog_index.offerings.length,
        });
        // Preserve the explicit count mismatch for the resolver. It returns
        // `snapshot_truncated` rather than collapsing useful diagnostics into
        // the less actionable `snapshot_missing`.
      }
    } catch (error) {
      log('orchestration.claim.business_context_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: String(error),
      });
    } finally {
      timings.business_snapshot_ms = Math.max(0, monotonicNow() - businessStartedAt);
    }
  })();
  const conversationStateEnabled = deps.conversationPipelineEnabled === true
    || deps.agentABrainEnabled === true
    || deps.agentABrainShadow === true;
  const continuity: { value: SaleContinuityV1 } = { value: { kind: 'none' } };
  const conversationStateTask = (async () => {
    if (!conversationStateEnabled || !deps.conversationState) return;
    try {
      if (deps.saleContinuity) {
        try {
          continuity.value = await deps.saleContinuity({ conversationId: claim.conversation_id!, contactId: facts.contact.id,
            // The shadow run never mutates durable state: it only reads the resolution.
            materialize: deps.agentABrainShadow !== true });
        } catch (error) {
          log('orchestration.claim.sale_continuity_unavailable', { trace_id: input.trace_id, batch_id: claim.batch_id,
            error: error instanceof Error ? error.name : 'UNKNOWN' });
        }
      }
      persisted_conversation_state = await deps.conversationState.load(
        claim.conversation_id!,
        facts.contact.id,
      );
    } catch (error) {
      log('orchestration.claim.conversation_state_v1_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: String(error),
      });
    }
  })();
  const agentLoopRolloutTask = (async () => {
    if (!deps.agentLoopRollout) return;
    try {
      const rows = await deps.agentLoopRollout.load(facts.contact.id);
      agentLoopMode = resolveAgentLoopModeV3(rows, facts.contact.id);
    } catch (error) {
      log('orchestration.claim.agent_loop_rollout_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: String(error),
      });
    }
  })();

  // A suppressed turn produces no answer, so paying for retrieval would be pure
  // waste — and running a vector search for a blocked contact is exactly the
  // kind of work that should never happen.
  const shouldRetrieve =
    policy.may_respond
    && !optOutAcknowledgementOnly
    && query.length > 0
    && deterministic_route === null
    && !isTrivial(query)
    && facts.existing_decision === null;

  let selected_memories: RetrievedMemory[] = [];
  let long_term_memory_available = true;
  let knowledge_base: RetrievedKnowledge[] = [];
  let knowledge_base_available = true;
  let knowledge_base_dropped = 0;
  let injection_suspected_count = 0;

  if (shouldRetrieve) {
    let queryEmbedding: readonly number[];
    counters.embedding_calls += 1;
    const embeddingStartedAt = monotonicNow();
    try {
      queryEmbedding = await embedding.embed(query);
    } catch (error) {
      long_term_memory_available = false;
      knowledge_base_available = false;
      log('orchestration.claim.embedding_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: String(error),
      });
      queryEmbedding = [];
    } finally {
      timings.shared_embedding_ms = Math.max(0, monotonicNow() - embeddingStartedAt);
    }

    if (
      queryEmbedding.length === 0
      && long_term_memory_available
      && knowledge_base_available
    ) {
      long_term_memory_available = false;
      knowledge_base_available = false;
      log('orchestration.claim.embedding_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: 'EMPTY_EMBEDDING',
      });
    }

    if (queryEmbedding.length > 0) {
      counters.memory_search_calls += 1;
      counters.knowledge_search_calls += 1;
      const measuredMemorySearch = async () => {
        const startedAt = monotonicNow();
        try {
          return await memory.search({
            contact_id: facts.contact.id,
            embedding: queryEmbedding,
            limit: limits.memoryResults,
            min_similarity: limits.memoryMinSimilarity,
          });
        } finally {
          timings.memory_search_ms = Math.max(0, monotonicNow() - startedAt);
        }
      };
      const measuredKnowledgeSearch = async () => {
        const startedAt = monotonicNow();
        try {
          return await knowledge.search({
            embedding: queryEmbedding,
            limit: limits.knowledgeResults,
            min_similarity: limits.knowledgeMinSimilarity,
          });
        } finally {
          timings.knowledge_search_ms = Math.max(0, monotonicNow() - startedAt);
        }
      };
      const [memoryResult, knowledgeResult] = await Promise.allSettled([
        measuredMemorySearch(),
        measuredKnowledgeSearch(),
      ]);

      if (memoryResult.status === 'fulfilled') {
        // Memories were already validated structurally at write time, so the cap
        // here is purely a budget: a long recalled value must not crowd out the
        // structured facts that outrank it.
        selected_memories = memoryResult.value
          .slice(0, limits.memoryResults)
          .map((memory) => ({
            ...memory,
            value: memory.value.slice(0, limits.memoryMaxChars),
            source_quote: memory.source_quote.slice(0, limits.memoryMaxChars),
          }));
      } else {
        long_term_memory_available = false;
        log('orchestration.claim.memory_unavailable', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
          error: String(memoryResult.reason),
        });
      }

      if (knowledgeResult.status === 'fulfilled') {
        // A knowledge chunk is authored third-party text. It gets a hard budget
        // and its structural injection tricks removed before it can reach a
        // prompt; what survives stays data, never an instruction.
        const capped = capRetrievedItems(knowledgeResult.value, (item) => item.content, {
          maxItems: limits.knowledgeResults,
          maxCharsPerItem: limits.knowledgeMaxCharsPerItem,
          maxTotalChars: limits.knowledgeMaxTotalChars,
        });
        knowledge_base = capped.kept.map((entry) => ({ ...entry.item, content: entry.text }));
        knowledge_base_dropped = capped.dropped;
        injection_suspected_count = capped.injection_suspected_count;
        if (capped.injection_suspected_count > 0) {
          log('orchestration.claim.knowledge_injection_suspected', {
            trace_id: input.trace_id,
            batch_id: claim.batch_id,
            suspected: capped.injection_suspected_count,
            sources: capped.kept
              .filter((entry) => entry.injection_suspected)
              .map((entry) => entry.item.source_uri),
          });
        }
      } else {
        knowledge_base_available = false;
        log('orchestration.claim.knowledge_unavailable', {
          trace_id: input.trace_id,
          batch_id: claim.batch_id,
          error: String(knowledgeResult.reason),
        });
      }
    }
  }

  await Promise.all([businessTask, conversationStateTask, agentLoopRolloutTask]);
  const currentMessageTexts = batchMessages
    .filter((message) => message.message_type === 'text')
    .map((message) => message.content);
  const catalog_resolution = resolveCatalogFromSnapshot(
    currentMessageTexts,
    catalog_index,
    latestAgentTurnMessages(logicalRecentTurns),
  );
  const currentSelection = deriveCourseSelection({
    current: catalog_resolution,
    currentMessageTexts,
    recentTurns: logicalRecentTurns,
    catalogIndex: catalog_index,
  });
  // Assigned in the joined commercial-context task; make that async boundary
  // explicit to TypeScript without changing the runtime ordering.
  const loadedSalesState = persisted_sales_context as SalesContextState | null;
  const persistedDetailOffering = loadedSalesState?.conversation_id === claim.conversation_id
    ? loadedSalesState.selected_offering_code
    : null;
  const detailRequest = isCatalogDetailRequest(currentMessageTexts);
  const detailRequestOmitsSubject = catalogDetailRequestOmitsSubject(currentMessageTexts);
  const resolvedDetailOfferingCode = catalog_resolution.kind === 'exact'
    ? catalog_resolution.offeringCode
    : detailRequest
      && detailRequestOmitsSubject
      && catalog_resolution.kind === 'no_catalog_intent'
      && isCatalogRequestNeutral(currentMessageTexts)
      ? currentSelection.offering_code ?? persistedDetailOffering
      : null;

  const factualReferences = catalog_resolution.kind === 'no_catalog_intent' || catalog_resolution.kind === 'not_found'
    ? currentFactualCourseReferencesV1(currentMessageTexts, catalog_index, latestAgentTurnMessages(logicalRecentTurns)) : [];
  const detailOfferingCodes = [...new Set([
    ...(resolvedDetailOfferingCode ? [resolvedDetailOfferingCode] : []),
    ...factualReferences.map(reference => reference.offeringCode),
    ...(catalog_resolution.kind === 'ambiguous' ? catalog_resolution.candidateCodes : []),
  ])].slice(0, 3);
  // The index identifies every real offering without bringing every detailed
  // payload into the prompt. Once a course is exact, load only that detail and
  // merge it into the bounded snapshot for factual answers and protected facts.
  for (const detailOfferingCode of detailOfferingCodes) {
  if (deps.business?.loadByCode) {
    counters.catalog_calls += 1;
    try {
      const detailContext = await deps.business.loadByCode(detailOfferingCode);
      const detail = detailContext?.offerings[0] ?? null;
      if (detail !== null) {
        // TypeScript cannot see the write performed by the joined async task;
        // preserve the runtime value explicitly before choosing the merge path.
        const currentContext = business_context as BusinessContextView | null;
        if (currentContext === null) {
          business_context = detailContext;
          business_context_available = business_context !== null;
        } else if (!currentContext.offerings.some((offering) => offering.code === detail.code)) {
          business_context = {
            ...currentContext,
            offerings: [...currentContext.offerings, detail],
          };
        }
      }
    } catch (error) {
      log('orchestration.claim.catalog_detail_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        error: String(error),
      });
    }
  }
  if (
    deps.knowledge.searchByOfferingCode
  ) {
    counters.knowledge_search_calls += 1;
    const startedAt = monotonicNow();
    try {
      const canonicalKnowledge = await deps.knowledge.searchByOfferingCode({
        offering_code: detailOfferingCode,
        limit: limits.knowledgeResults,
      });
      const previouslyRetrievedUris = new Set(knowledge_base.map((item) => item.source_uri));
      const canonicalUris = new Set(canonicalKnowledge.map((item) => item.source_uri));
      const mergedKnowledge = [
        ...canonicalKnowledge,
        ...knowledge_base.filter((item) => !canonicalUris.has(item.source_uri)),
      ];
      const capped = capRetrievedItems(mergedKnowledge, (item) => item.content, {
        maxItems: limits.knowledgeResults,
        maxCharsPerItem: limits.knowledgeMaxCharsPerItem,
        maxTotalChars: limits.knowledgeMaxTotalChars,
      });
      knowledge_base = capped.kept.map((entry) => ({ ...entry.item, content: entry.text }));
      knowledge_base_dropped += capped.dropped;
      injection_suspected_count += capped.kept.filter((entry) => (
        entry.injection_suspected
        && canonicalUris.has(entry.item.source_uri)
        && !previouslyRetrievedUris.has(entry.item.source_uri)
      )).length;
      knowledge_base_available = true;
    } catch (error) {
      log('orchestration.claim.course_knowledge_unavailable', {
        trace_id: input.trace_id,
        batch_id: claim.batch_id,
        offering_code: detailOfferingCode,
        error: String(error),
      });
    } finally {
      timings.knowledge_search_ms += Math.max(0, monotonicNow() - startedAt);
    }
  }
  }
  // This legacy projection is contact-scoped. A fresh conversation must not
  // inherit a selection made in an older conversation on the same contact.
  const persistedState = loadedSalesState?.conversation_id === claim.conversation_id
    ? loadedSalesState : null;
  const persistedOffering = persistedState?.selected_offering_code ?? null;
  const resolvedCatalogIndex = catalog_index as CatalogIndexView | null;
  const persistedDisplayName = persistedOffering === null
    ? null
    : resolvedCatalogIndex?.offerings.find((offering) => offering.code === persistedOffering)?.display_name ?? null;
  // Owner rule: asking about or mentioning another course never changes the selected course;
  // only an explicit select_course does. While the batch resolves no concrete course (no
  // catalog intent, an ambiguous family, not found or unavailable) the persisted selection
  // (course, plan, stage, awaiting_reply, payment_link_request) stays. An exact different
  // course is the only case that does not inherit.
  const mayInheritPersistedSelection = currentSelection.offering_code === null;
  const selection = currentSelection.offering_code === null
    && persistedOffering !== null
    && mayInheritPersistedSelection
    ? { course_of_interest: persistedDisplayName, offering_code: persistedOffering }
    : currentSelection;
  const selectionKeepsPersistedCourse = selection.offering_code !== null
    && selection.offering_code === persistedOffering;
  let salesContext: ClaimedSalesContext = {
    ...initialSalesContext,
    stage: selection.offering_code === null
      ? initialSalesContext.stage
      : persistedState?.stage ?? initialSalesContext.stage,
    selected_payment_plan: selectionKeepsPersistedCourse
      ? persistedState?.selected_payment_plan ?? null
      : null,
    ...selection,
  };
  const rawPersistedConversationState = persisted_conversation_state as ConversationStateV1 | null;
  const effectivePersistedConversationState = rawPersistedConversationState
    ? effectiveConversationStateV1(
        rawPersistedConversationState,
        Date.parse((deps.now ?? (() => new Date().toISOString()))()),
        loadConversationSessionConfig().sessionIdleMs,
      )
    : null;
  const appointmentScope = { turn_id: facts.representative_turn_id,
    conversation_id: claim.conversation_id!, contact_id: facts.contact.id };
  const [liveAppointment, chatFollowup] = await Promise.all([
    deps.liveCallAppointment?.(appointmentScope).catch(() => false) ?? false,
    policy.may_respond && !policy.blocked
      ? deps.chatFollowup?.(appointmentScope).catch(() => null) ?? null : null,
  ]);
  const currentSalesSignal = classifyBatchSalesSignal(
    batchMessages.map((message) => message.content),
    { pendingCallReply: !chatFollowup?.reply_is_chat_only && (liveAppointment || effectivePersistedConversationState?.awaiting_reply === 'call_or_chat') },
  );
  const confirmsAppointment = liveAppointment && !chatFollowup?.reply_is_chat_only && policy.may_respond && !policy.blocked
    && salesContext.active_call === null
    && isLiveAppointmentAcceptance(batchMessages.map((message) => message.content));
  const currentCustomerResumesCommercialFlow = customerResumesCommercialFlowAfterCallV1(
    batchMessages.map((message) => message.content),
  );
  const persistedConversationState = effectivePersistedConversationState
    ? reconcileTerminalCallStateV1(
        effectivePersistedConversationState,
        callFacts,
        {
          current_customer_signal: currentSalesSignal.type,
          current_customer_resumes_commercial_flow: currentCustomerResumesCommercialFlow,
        },
      )
    : null;
  const conversationStateV1 = conversationStateEnabled
    ? persistedConversationState
      ? {
          selected_offering_code: currentSelection.offering_code
            ?? (mayInheritPersistedSelection
              ? persistedConversationState.selected_offering_code
              : null),
          selected_payment_plan: (
            currentSelection.offering_code === null
            && !mayInheritPersistedSelection
          ) || (
            currentSelection.offering_code !== null
            && currentSelection.offering_code !== persistedConversationState.selected_offering_code
          ) ? null : persistedConversationState.selected_payment_plan,
          stage: currentSelection.offering_code === null && !mayInheritPersistedSelection
            ? 'exploring' as const
            : persistedConversationState.stage,
          call_preference: confirmsAppointment ? 'call' as const : persistedConversationState.call_preference,
          call_offer_status: confirmsAppointment ? 'accepted' as const : persistedConversationState.call_offer_status,
          call_offer_count: persistedConversationState.call_offer_count,
          awaiting_reply: confirmsAppointment ? 'call_or_chat' as const
            : currentSelection.offering_code === null && !mayInheritPersistedSelection
            ? 'none' as const
            : persistedConversationState.awaiting_reply,
          payment_link_request: currentSelection.offering_code === null && !mayInheritPersistedSelection
            ? null
            : persistedConversationState.payment_link_request,
          payment_reported: persistedConversationState.payment_reported_at !== null,
          version: persistedConversationState.version,
        }
      : {
          selected_offering_code: salesContext.offering_code,
          selected_payment_plan: salesContext.selected_payment_plan,
          stage: salesContext.stage,
          call_preference: confirmsAppointment ? 'call' as const : 'unknown' as const,
          call_offer_status: confirmsAppointment ? 'accepted' as const
            : salesContext.open_call_offer ? 'offered' as const : 'not_offered' as const,
          call_offer_count: salesContext.open_call_offer ? 1 as const : 0 as const,
          awaiting_reply: confirmsAppointment || salesContext.open_call_offer ? 'call_or_chat' as const : 'none' as const,
          payment_link_request: null,
          payment_reported: false,
          version: 0,
        }
    : null;
  timings.claim_total_ms = Math.max(0, monotonicNow() - claimStartedAt);

  log('orchestration.claim.timings', {
    trace_id: input.trace_id,
    batch_id: claim.batch_id,
    ...timings,
    ...counters,
  });

  log('orchestration.claim.claimed', {
    trace_id: input.trace_id,
    batch_id: claim.batch_id,
    contact_id: facts.contact.id,
    message_count: batchMessages.length,
    stolen: claim.stolen,
    may_respond: policy.may_respond,
    long_term_memory_available,
    knowledge_base_available,
    knowledge_base_dropped,
    injection_suspected_count,
    business_context_available,
    catalog_resolution: catalog_resolution.kind,
  });

  // Se computa en el backend. Los valores canónicos viajan en un bloque
  // separado porque el producto exige confirmarlos antes de enviar el link;
  // nunca se reconstruyen desde texto histórico ni se usan como autoridad.
  // Import perezoso: el repositorio construye el cliente de base al cargarse,
  // y este módulo tiene tests unitarios que no deben necesitar una conexión.
  const readIntake = deps.contactIntake
    ?? (await import('@/lib/repositories/contact-intake.repository')).loadContactIntakeV1;
  const readCallIntakeReadiness = deps.callIntakeReadiness
    ?? (deps.contactIntake
      ? async (contactId: string) => unknownCallIntakeReadinessV1(await readIntake(contactId))
      : (await import('@/lib/repositories/call-intake-readiness.repository')).loadCallIntakeReadinessV1);
  const readPaymentVerification = deps.paymentVerification ?? (async () => null);
  const courseBonusTask = deps.courseBonusCapability?.({
    source_turn_id: facts.representative_turn_id,
    contact_id: facts.contact.id,
    conversation_id: claim.conversation_id!,
    channel: 'text',
    selected_offering_code: conversationStateV1?.selected_offering_code ?? null,
  }).catch((error) => {
    log('orchestration.claim.course_bonus_unavailable', {
      trace_id: input.trace_id,
      batch_id: claim.batch_id,
      error: String(error),
    });
    return null;
  }) ?? Promise.resolve(null);
  const courseProgramsTask = deps.courseProgramsCapability?.({ conversation_id: claim.conversation_id! })
    .catch(() => null) ?? Promise.resolve(null);
  // A failed lookup must not break the claim: the backend gates re-check the hold on every effect.
  const supportHold = await deps.supportHold?.(facts.contact.id).catch(() => null) ?? null;
  const [callIntakeReadiness, paymentVerification, contactProfile, courseBonusCapability, negotiationFacts, salesProfile, courseProgramsCapability, priorAlreadySaid, openPurchases] = await Promise.all([
    readCallIntakeReadiness(facts.contact.id, claim.conversation_id!),
    readPaymentVerification(facts.contact.id, {
      ...(conversationStateV1?.stage === 'payment_link_sent' ? {call_offer_conversation_id: claim.conversation_id!} : {}),
      offering_code: conversationStateV1?.selected_offering_code ?? null,
      plan_code: conversationStateV1?.selected_payment_plan ?? null,
    }),
    deps.contactProfileContext?.({ contactId: facts.contact.id, conversationId: claim.conversation_id!, batchId: claim.batch_id }) ?? null,
    courseBonusTask,
    deps.negotiationFacts?.({ source_turn_id: facts.representative_turn_id, contact_id: facts.contact.id,
      conversation_id: claim.conversation_id!, selected_offering_code: conversationStateV1?.selected_offering_code ?? null,
    }).catch((error) => {
      log('orchestration.claim.negotiation_facts_unavailable', { trace_id: input.trace_id,
        error: error instanceof Error ? error.name : 'UNKNOWN' });
      return null;
    }) ?? null,
    deps.salesProfile?.({ source_turn_id: facts.representative_turn_id, contact_id: facts.contact.id,
      conversation_id: claim.conversation_id! }).catch((error) => {
      log('orchestration.claim.sales_profile_unavailable', { trace_id: input.trace_id,
        error: error instanceof Error ? error.name : 'UNKNOWN' });
      return null;
    }) ?? null,
    courseProgramsTask,
    deps.priorAlreadySaid?.({ conversationId: claim.conversation_id!, contactId: facts.contact.id,
      sourceTurnId: facts.representative_turn_id }).catch(() => [] as readonly string[]) ?? [],
    boundedOpenPurchases(deps.openPurchases?.({ contactId: facts.contact.id, conversationId: claim.conversation_id! }), input.trace_id, log),
  ]);
  const contactIntake = callIntakeReadiness.intake;
  const contactIntakeMissing = paymentMissingFieldsV1(contactIntake, callIntakeReadiness.payment_requirements);
  const resumesCustomerRequestedCall =
    currentSalesSignal.type === 'call_acceptance'
    && conversationStateV1?.call_preference === 'call'
    && conversationStateV1.call_offer_status === 'accepted'
    && conversationStateV1.call_offer_count === 0
    && conversationStateV1.awaiting_reply === 'call_or_chat'
    && callIntakeReadiness.status === 'ready'
    && salesContext.open_call_offer === null
    && salesContext.accepted_call_offer === null
    && salesContext.active_call === null
    && policy.may_respond
    && !policy.blocked;
  if (resumesCustomerRequestedCall || (confirmsAppointment && callIntakeReadiness.status === 'ready')) {
    salesContext = {
      ...salesContext,
      allowed_actions: [...new Set([...salesContext.allowed_actions, 'request_call_now' as const])],
    };
    deterministic_route = 'call_direct_request';
  }
  // Owner rule 2026-12-16: once the one proactive invitation was made, the agent
  // never offers again; only the customer's own request opens a call.
  if ((conversationStateV1?.call_offer_count ?? 0) >= PROACTIVE_CALL_OFFER_LIMIT_V1) {
    salesContext = { ...salesContext,
      allowed_actions: salesContext.allowed_actions.filter((action) => action !== 'offer_call') };
  }
  // A call fast path has no conversational recovery. Preserve the customer's
  // call intent as structured context while Agent A asks naturally for an
  // internationally callable number. This also gives provider-failure
  // recovery enough information to avoid a generic technical error.
  if (
    contactIntakeMissing.includes('telefono')
    && (deterministic_route === 'call_direct_request'
      || deterministic_route === 'call_accepted_offer')
  ) {
    deterministic_route = 'call_phone_required';
  }
  // A pending profile-phone correction is still enforced atomically by the
  // call reservation. Keeping the semantic action available here lets Agent A
  // distinguish an evidence-backed one-call destination from a contact
  // correction; neither path can dial before the reservation revalidates it.

  return {
    outcome: 'claimed',
    trace_id: input.trace_id,
    batch: {
      id: claim.batch_id,
      claim_token: claim.claim_token!,
      conversation_id: claim.conversation_id!,
      contact_id: claim.contact_id!,
      lease_until: claim.lease_until!,
      hard_deadline_at: claim.hard_deadline_at!,
      message_count: batchMessages.length,
      stolen: claim.stolen,
    },
    turn_id: facts.representative_turn_id,
    policy,
    zelle_payment_enabled: !supportHold && isZelleEnabled(),
    contact_intake_missing: contactIntakeMissing,
    contact_intake: contactIntake,
    call_intake_readiness: {
      status: callIntakeReadiness.status,
      requirements: callIntakeReadiness.requirements,
      ...(callIntakeReadiness.payment_requirements
        ? { payment_requirements: callIntakeReadiness.payment_requirements } : {}),
    },
    ...(contactProfile ? { contact_profile: contactProfile } : {}),
    ...(supportHold ? { support_hold: { status: 'open' as const, kind: supportHold.kind, opened_at: supportHold.opened_at } } : {}),
    payment_verification: paymentVerification,
    ...(openPurchases.length > 0 ? { open_purchases: openPurchases } : {}),
    course_bonus_capability: courseBonusCapability,
    ...(courseProgramsCapability ? { course_programs: courseProgramsCapability } : {}),
    ...(chatFollowup ? { chat_followup: chatFollowup } : {}),
    negotiation_facts: negotiationFacts,
    sales_profile: salesProfile,
    action_requirements: computeActionRequirementsV1({
      selected_offering_code: conversationStateV1?.selected_offering_code ?? null,
      selected_payment_plan: conversationStateV1?.selected_payment_plan ?? null,
      ...((family) => ({ family_kind: family.kind, family_offerings: family.offerings }))(deriveCourseFamilyOfferingsV1({
        current: catalog_resolution, currentMessageTexts, recentTurns: logicalRecentTurns, catalogIndex: catalog_index,
      })),
      payment_plan_codes: business_context?.workspace.payment_options.map(option => option.code) ?? [],
    }),
    ...(priorAlreadySaid.length > 0 ? { continuity: { prior_already_said: priorAlreadySaid } } : {}),
    ...(continuity.value.kind === 'none' ? {} : { sale_continuity: continuity.value.kind === 'ambiguous'
      ? { status: 'ambiguous' as const, candidate_offering_codes: continuity.value.candidate_offering_codes }
      : { status: 'single' as const } }),
    catalog_fichas: claimFichasV1({
      focusCode: catalog_resolution.kind === 'exact'
        ? catalog_resolution.offeringCode : conversationStateV1?.selected_offering_code ?? null,
      bonusCandidateCodes: courseBonusCapability?.bonus_candidates?.map((candidate) => candidate.code) ?? [],
      activeCodes: new Set((resolvedCatalogIndex?.offerings ?? []).map((offering) => offering.code)),
    }),
    contact: {
      id: facts.contact.id,
      status: facts.contact.status,
      name: facts.contact.name,
      blocked: policy.blocked,
      consent_status:
        facts.contact.consent_status === 'granted' ? 'allowed' : facts.contact.consent_status,
      opted_in_at: facts.contact.opted_in_at,
    },
    context: {
      batch_messages: batchMessages,
      recent_turns: recentTurns,
      logical_recent_turns: logicalRecentTurns,
      prior_lead_replies: core.prior_lead_replies,
      prior_agent_replies: core.prior_agent_replies,
      silence_offer_reserved: core.silence_offer_reserved,
      summary: facts.summary,
      selected_memories,
      long_term_memory_available,
      knowledge_base,
      knowledge_base_available,
      knowledge_base_dropped,
      injection_suspected_count,
    },
    sales_context: salesContext,
    features: {
      agent_loop_v3_mode: agentLoopMode,
      conversation_pipeline_v1_enabled: deps.conversationPipelineEnabled === true,
      agent_a_brain_v1_enabled: deps.agentABrainEnabled === true,
      agent_a_context_scoping: deps.agentAContextScoping === true,
      agent_a_repair_enabled: deps.agentARepairEnabled === true,
      agent_a_state_assertions: deps.agentAStateAssertions === true,
      agent_a_single_route: deps.agentASingleRoute === true,
      agent_a_brain_v1_shadow: deps.agentABrainShadow === true,
    },
    conversation_state_v1: conversationStateV1,
    catalog_resolution,
    catalog_index,
    deterministic_route,
    diagnostics: { timings, counters },
    business_context,
    business_context_available,
    existing_result: facts.existing_decision
      ? {
          decision_id: facts.existing_decision.decision_id,
          outbound_id: facts.existing_decision.outbound_id,
          delivery_status: mapDeliveryStatus(facts.existing_decision.delivery_state),
          next_state: facts.existing_decision.next_state,
        }
      : null,
  };
}
