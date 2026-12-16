import { chatFollowupsEnabled } from '@/shared/conversation/chat-followup'

import { loadContactProfileContextV1 } from '@/lib/repositories/contact-profile-context.repository'

import { callAppointmentsEnabled } from '@/features/calls/domain/call-appointments'

import { claimBatch, DEFAULT_CONTEXT_LIMITS } from '@/features/orchestration/application/claim-batch'

import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store'

import { knowledgeRetriever, memoryRetriever, queryEmbedder } from '@/features/orchestration/adapters/postgres-retrievers'

import { businessContextStore } from '@/features/orchestration/adapters/postgres-business-context'

import { salesContextStore } from '@/features/sales/adapters/postgres-sales-context-store'

import { PostgresConversationStateStoreV1 } from '@/features/conversation/adapters/postgres-conversation-state-store'

import { PostgresAgentLoopRolloutReaderV3 } from '@/features/orchestration/adapters/postgres-agent-loop-rollout'

import { buildBusinessContextView, buildCatalogIndexView } from '@/features/orchestration/domain/business-context'

import { config, loadAgentACommercialConfig, loadAgentABrainConfig, loadAgentARolloutConfig, loadConversationPipelineConfig } from '@/lib/config'

import { logger, timedStage } from '@/lib/observability/structured-log'



function businessContextLoader(workspaceSlug: string) {
  return {
    async load() {
      const raw = await businessContextStore.loadBusinessContext(workspaceSlug);
      return raw ? buildBusinessContextView(raw) : null;
    },
    async loadCompleteIndex() {
      const raw = await businessContextStore.loadCompleteIndex(workspaceSlug);
      return raw ? buildCatalogIndexView(raw) : null;
    },
    async loadByCode(code: string) {
      const raw = await businessContextStore.loadByCode(workspaceSlug, code);
      return raw ? buildBusinessContextView(raw) : null;
    },
  };
}

/** The HTTP and direct transports claim with the identical configured business context. */
export async function claimConfiguredBatch(input: { batch_id: string; trace_id: string; claimed_by: string; lease_ms?: number }, onClaimed?: () => Promise<void>) {
  const { batch_id } = input;
  const workspaceSlug = loadAgentACommercialConfig().workspaceSlug;
    const brainConfig = loadAgentABrainConfig();
    const rolloutConfig = loadAgentARolloutConfig();
    if (!brainConfig.ready) {
      throw new Error('AGENT_A_BRAIN_CONFIGURATION_INVALID');
    }
    const conversationStateStore = new PostgresConversationStateStoreV1();
    const agentLoopRollout = new PostgresAgentLoopRolloutReaderV3(workspaceSlug);
    const result = await timedStage(
      'orchestration.claim',
      { trace_id: input.trace_id, batch_id },
      () => claimBatch(
      { batch_id, claimed_by: input.claimed_by, trace_id: input.trace_id },
      {
        store: orchestrationStore,
        onClaimed,
        contactProfileContext: loadContactProfileContextV1,
        supportHold: async (contactId) => {
          const [{ loadOpenSupportHoldV1 }, { sql }] = await Promise.all([
            import('@/lib/repositories/contact-support-hold.repository'), import('@/lib/db/orchestrator'),
          ]);
          return loadOpenSupportHoldV1(sql, contactId);
        },
        ...(chatFollowupsEnabled() ? { chatFollowup: async (turn) => {
          const [{ loadChatFollowupCapability }, { sql }] = await Promise.all([
            import('@/features/conversation/adapters/postgres-chat-followups'), import('@/lib/db/orchestrator'),
          ]);
          return loadChatFollowupCapability(sql, { ...turn, workspace_slug: workspaceSlug });
        } } : {}),
        ...(callAppointmentsEnabled() ? { liveCallAppointment: async (turn) => {
          const [{ findLiveCallAppointment }, { sql }] = await Promise.all([
            import('@/features/calls/adapters/postgres-call-appointments'), import('@/lib/db/orchestrator'),
          ]);
          return (await findLiveCallAppointment(sql, turn)) !== null;
        } } : {}),
        embedding: queryEmbedder,
        memory: memoryRetriever,
        knowledge: knowledgeRetriever,
        limits: {
          ...DEFAULT_CONTEXT_LIMITS,
          recentTurns: config.recentTurnsLimit,
          memoryResults: config.ltmResultsLimit,
          knowledgeResults: config.kbResultsLimit,
          knowledgeMinSimilarity: config.kbMinSimilarity,
          ...(input.lease_ms ? { leaseMs: input.lease_ms } : {}),
        },
        log: (event, fields) => logger.info({ event, ...fields }),
        business: businessContextLoader(workspaceSlug),
        sales: { load: (contactId) => salesContextStore.load(workspaceSlug, contactId) },
        conversationState: {
          load: (conversationId, contactId) => conversationStateStore.load(
            workspaceSlug,
            conversationId,
            contactId,
          ),
        },
        saleContinuity: async (input) => {
          const [{ materializeSaleContinuityV1, resolveSaleContinuityV1 }, { sql }] = await Promise.all([
            import('@/features/payments/application/resolve-sale-continuity'), import('@/lib/db/orchestrator'),
          ]);
          const [workspace] = await sql<Array<{ id: string }>>`SELECT id FROM workspaces WHERE slug=${workspaceSlug} AND status='active'`;
          if (!workspace) return { kind: 'none' as const };
          const scope = { workspace_id: workspace.id, contact_id: input.contactId, conversation_id: input.conversationId };
          return input.materialize ? materializeSaleContinuityV1(sql, scope) : resolveSaleContinuityV1(sql, scope);
        },
        conversationPipelineEnabled: loadConversationPipelineConfig().enabled,
        agentABrainEnabled: brainConfig.enabled,
        agentAContextScoping: rolloutConfig.contextScoping,
        agentARepairEnabled: rolloutConfig.repairEnabled,
        agentAStateAssertions: rolloutConfig.stateAssertions,
        agentASingleRoute: rolloutConfig.singleRoute,
        agentABrainShadow: brainConfig.shadow,
        paymentVerification: async (contactId, purchase) => {
          // Keep the database-owning adapter behind the request boundary so
          // importing the route for schema/unit checks needs no DATABASE_URL.
          const { loadLatestPaymentVerificationV1 } = await import(
            '@/features/payments/application/read-payment-verification'
          );
          return loadLatestPaymentVerificationV1({
            workspace_slug: workspaceSlug,
            contact_id: contactId,
            ...purchase,
          });
        },
        openPurchases: async (purchase) => {
          const { readOpenPurchasesV1 } = await import('@/features/payments/application/read-open-purchases');
          return readOpenPurchasesV1({
            workspace_slug: workspaceSlug,
            contact_id: purchase.contactId,
            conversation_id: purchase.conversationId,
          });
        },
        courseBonusCapability: async (input) => {
          const [{ readCourseBonusCapabilityV1 }, { sql }] = await Promise.all([
            import('@/features/promotions/application/read-course-bonus-capability'),
            import('@/lib/db/orchestrator'),
          ]);
          return readCourseBonusCapabilityV1({
            workspace_slug: workspaceSlug,
            ...input,
          }, { db: sql });
        },
        courseProgramsCapability: async (input) => {
          const [{ readCourseProgramsCapabilityV1 }, { sql }] = await Promise.all([
            import('@/features/programs/application/read-course-programs-capability'), import('@/lib/db/orchestrator'),
          ]);
          return readCourseProgramsCapabilityV1({ workspace_slug: workspaceSlug, conversation_id: input.conversation_id }, { db: sql });
        },
        negotiationFacts: async (input) => {
          const [{ readNegotiationFactsV1 }, { sql }] = await Promise.all([
            import('@/features/conversation/application/read-negotiation-facts'), import('@/lib/db/orchestrator'),
          ]);
          return readNegotiationFactsV1({ workspace_slug: workspaceSlug, ...input }, { db: sql });
        },
        salesProfile: async (input) => {
          const [{ readSalesProfileMemoriesV1 }, { sql }] = await Promise.all([
            import('@/features/conversation/application/read-sales-profile'), import('@/lib/db/orchestrator'),
          ]);
          return readSalesProfileMemoriesV1({ workspace_slug: workspaceSlug, ...input }, { db: sql });
        },
        priorAlreadySaid: async (input) => {
          const [{ readPriorAlreadySaidV1 }, { sql }] = await Promise.all([
            import('@/features/conversation/application/read-prior-already-said'), import('@/lib/db/orchestrator'),
          ]);
          return readPriorAlreadySaidV1({ workspace_slug: workspaceSlug, contact_id: input.contactId,
            conversation_id: input.conversationId, source_turn_id: input.sourceTurnId }, { db: sql });
        },
        agentLoopRollout,
      }
    )
    );

  return result;
}
