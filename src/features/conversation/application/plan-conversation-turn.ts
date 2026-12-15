import { createHash } from 'node:crypto';
import type { BusinessContextView, CatalogIndexView } from '@/features/orchestration/domain/business-context';
import type { ConversationStateStoreV1 } from '../ports/conversation-state-store';
import type { OrchestrationStore } from '@/features/orchestration/ports/orchestration-store';
import type {
  CanonicalFactRefV1,
  ConversationMoveV1,
  TurnPlanV1,
} from '../domain/conversation-pipeline';
import {
  canonicalReferenceKey,
  createDefaultConversationStateV1,
  effectiveConversationStateV1,
  isConversationSessionDormantV1,
  planConversationTurn,
  type ContactIntakeV1,
  type PlanningBusinessContextV1,
} from '../domain/conversation-planner';
import {
  materializeStateFactsV1,
  type StateFactIdV1,
} from '../domain/state-fact-registry';
import {
  buildCanonicalFactRegistry,
  materializeCanonicalFactRequests,
} from '../domain/canonical-fact-registry';
import { loadConversationSessionConfig } from '@/lib/config';
import { paymentGateIntakeV1, type CallIntakeReadinessV1 } from '@/features/calls/domain/call-intake-readiness';

export interface AuthoritativeConversationPlanV1 {
  readonly plan: TurnPlanV1;
  readonly fact_refs: readonly CanonicalFactRefV1[];
  readonly state_version: number;
  readonly plan_hash: string;
  /**
   * V5. Qué puede afirmar este turno sobre el estado de la gestión (§ 05b).
   *
   * Se materializa acá porque es el único lugar que tiene las dos mitades: el
   * intake que acaba de cargar y la transición PLANIFICADA. Calcularlo en el
   * egress obligaría a releer el intake, y calcularlo en el planner de dominio
   * no serviría: ese no ve el intake persistido.
   */
  readonly state_facts: ReadonlySet<StateFactIdV1>;
}

export type ConversationPlanResponseV1 = Omit<AuthoritativeConversationPlanV1, 'state_facts'>;

/**
 * The state-fact capability is backend-only authority. Exposing the Set over
 * JSON both serializes it incorrectly and makes Botpress depend on an internal
 * validation detail it never needs: commit reloads and revalidates it.
 */
export function toConversationPlanResponseV1(
  input: AuthoritativeConversationPlanV1,
): ConversationPlanResponseV1 {
  return {
    plan: input.plan,
    fact_refs: input.fact_refs,
    state_version: input.state_version,
    plan_hash: input.plan_hash,
  };
}

export interface AuthoritativeConversationPlanInputV1 {
  readonly turn: {
    readonly workspace_id: string;
    readonly conversation_id: string;
    readonly contact_id: string;
  };
  readonly workspace_slug: string;
  readonly move: ConversationMoveV1;
  readonly business_context: BusinessContextView | null;
  readonly catalog_index: CatalogIndexView | null;
}

export interface AuthoritativeConversationPlanDependenciesV1 {
  readonly state_store: Pick<ConversationStateStoreV1, 'load'>;
  readonly call_facts?: Pick<OrchestrationStore, 'loadClaimedCallFacts'>;
  /**
   * Reads the durable identity that gates the payment link. Both the planning
   * route and the commit path must resolve it identically or their plan hashes
   * diverge, so it is one shared reader rather than two call-site queries.
   */
  readonly contact_intake?: (contactId: string) => Promise<ContactIntakeV1>;
  readonly call_intake_readiness?: (
    contactId: string,
    conversationId: string,
  ) => Promise<CallIntakeReadinessV1>;
  readonly now?: () => number;
}

export function buildPlanningBusinessContextV1(
  business: BusinessContextView | null,
  catalog: CatalogIndexView | null,
): PlanningBusinessContextV1 {
  const areas = new Map<string, string>();
  const offerings = (catalog?.offerings ?? []).map((offering) => {
    const areaCode = offering.academy
      ? canonicalReferenceKey(offering.academy).split(' ').join('-')
      : null;
    if (areaCode && offering.academy) areas.set(areaCode, offering.academy);
    return {
      code: offering.code,
      display_name: offering.display_name,
      area_code: areaCode,
      aliases: offering.aliases,
    };
  });
  return {
    catalog_available: business !== null && catalog !== null,
    areas: [...areas].map(([code, display_name]) => ({ code, display_name })),
    offerings,
    payment_plans: (business?.workspace.payment_options ?? []).map((option) => option.code),
  };
}

function planHash(input: {
  readonly turn: AuthoritativeConversationPlanInputV1['turn'];
  readonly state_version: number;
  readonly plan: TurnPlanV1;
  readonly fact_refs: readonly CanonicalFactRefV1[];
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

/**
 * Backend authority boundary. The interpreter contributes meaning only; this
 * function reloads state and resolves all commercial references from canonical
 * snapshots. Planning is read-only: state is persisted atomically with commit.
 */
export async function authoritativelyPlanConversationTurnV1(
  input: AuthoritativeConversationPlanInputV1,
  deps: AuthoritativeConversationPlanDependenciesV1,
): Promise<AuthoritativeConversationPlanV1> {
  const [loaded, callFacts, legacyContactIntake, callIntakeReadiness] = await Promise.all([
    deps.state_store.load(
      input.workspace_slug,
      input.turn.conversation_id,
      input.turn.contact_id,
    ),
    deps.call_facts?.loadClaimedCallFacts({
      conversation_id: input.turn.conversation_id,
      contact_id: input.turn.contact_id,
    }) ?? Promise.resolve(null),
    deps.contact_intake?.(input.turn.contact_id) ?? Promise.resolve(undefined),
    deps.call_intake_readiness?.(input.turn.contact_id, input.turn.conversation_id)
      ?? Promise.resolve(undefined),
  ]);
  const contactIntake = paymentGateIntakeV1(
    callIntakeReadiness?.intake ?? legacyContactIntake,
    callIntakeReadiness?.payment_requirements,
  );
  const state = loaded
    ? effectiveConversationStateV1(
        loaded,
        deps.now?.() ?? Date.now(),
        loadConversationSessionConfig().sessionIdleMs,
      )
    : createDefaultConversationStateV1(input.turn);
  // An unresolved first offer is the evidence that makes a later, final
  // reminder meaningful. The conversation-local counter owns that two-offer
  // budget; only an active call or durable decline disables it outright.
  const proactiveCallOfferAllowed = callFacts === null
    || (callFacts.active_call === null
      && callFacts.last_decline_at === null);
  const plan = planConversationTurn({
    move: input.move,
    sales_context: state,
    business_context: buildPlanningBusinessContextV1(input.business_context, input.catalog_index),
    proactive_call_offer_allowed: proactiveCallOfferAllowed,
    contact_intake: contactIntake,
    call_intake_ready: callIntakeReadiness
      ? callIntakeReadiness.status === 'ready'
      : undefined,
    // Measured against the state as persisted, not the effective one: the
    // effective copy already had its pending question expired by the same
    // window, so reading dormancy from it would always come back false.
    session_dormant: loaded !== null && isConversationSessionDormantV1(
      loaded,
      deps.now?.() ?? Date.now(),
      loadConversationSessionConfig().sessionIdleMs,
    ),
  });
  const registry = buildCanonicalFactRegistry({
    business_context: input.business_context,
    catalog_index: input.catalog_index,
  });
  const { refs } = materializeCanonicalFactRequests({
    requests: plan.canonical_fact_requests,
    registry,
  });
  const hashInput = {
    turn: input.turn,
    state_version: state.version,
    plan,
    fact_refs: refs,
  };
  return {
    plan,
    fact_refs: refs,
    state_version: state.version,
    plan_hash: planHash(hashInput),
    state_facts: materializeStateFactsV1({
      intake: contactIntake,
      planned_payment_reported: plan.payment_reported,
    }),
  };
}
