
import { createDirectTurnTimingRecorder } from './whatsapp-direct-observability'
import { sql } from '@/lib/db/orchestrator'

import { withSerializableTransaction } from '@/lib/db/transaction'

import { loadAgentACommercialConfig } from '@/lib/config'


import { commitClaimedDecision, type CommitClaimedDecisionInput } from '@/features/orchestration/application/commit-claimed-decision'

import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store'

import { DecisionPolicyError } from '@/lib/services/decision.service'

import { recordTurnEvidence } from '@/lib/services/turn-evidence.service'

import { scheduleRejectedTurnRecovery } from '@/features/orchestration/adapters/postgres-turn-recovery'

import { ownsWhatsAppTurnRoute, assertFreshWhatsAppInbound } from '../adapters/whatsapp-turn-ownership'

import { createTurnEvidenceJournal } from '../../../../botpress-agent/src/lib/observability/turn-evidence'

import { AGENT_A_BRAIN_PROMPT_VERSION } from '../../../../botpress-agent/src/prompts/agent-a-brain-v1'

import { STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION } from '../../../../botpress-agent/src/prompts/studyx-agent-a-canonical.generated'

import { StudyxHttpError } from '../../../../botpress-agent/src/utils/http-portable'

import { CommitDecisionResponseSchema, type ClaimedTurn } from '../../../../botpress-agent/src/schemas/contracts'

import type { AgentATurnPorts } from '@/features/orchestration/application/run-agent-a-turn'

import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs'
import { persistDirectRecoveryFeedback, readDirectRecoveryFeedback } from './whatsapp-direct-recovery-feedback'


/** Channel adapter only: no commercial interpretation, reduced context or pilot restrictions. */
export async function createConfiguredDirectTurnPorts(job: WhatsAppInboxJob, owned: ClaimedTurn): Promise<AgentATurnPorts> {
  const workspaceSlug = loadAgentACommercialConfig().workspaceSlug;
  const transport_ownership = { scope: job.scope, revision: job.expectedRevision };
  const state: AgentATurnPorts['state'] = { phase: 'processing', errorCode: null };
  const journal = createTurnEvidenceJournal(event => recordTurnEvidence(sql, {
    subject_type: 'turn', subject_id: owned.turn_id, trace_id: job.captureId, ...event,
    botpress_version: 'studyx-portable-agent-a-turn-v1', brain_version: AGENT_A_BRAIN_PROMPT_VERSION,
    prompt_version: STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION,
  }));
  const signal = AbortSignal.timeout(Math.max(1, Math.min(40_000,
    (job.deadlineAt ?? Date.now() + 52_000) - Date.now() - 12_000)));
  const [ingress] = await sql<{latest_received_at:Date|null}[]>`SELECT max(received_at) AS latest_received_at
    FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${job.scope.workspaceId}::uuid
      AND business_account_id=${job.scope.wabaId} AND phone_number_id=${job.scope.phoneNumberId}
      AND direct_batch_id=${owned.batch.id}::uuid AND kind='message'`;
  const timings:Record<string,number> = ingress?.latest_received_at
    ? {ingress_to_turn_ms:Math.max(0,Date.now()-new Date(ingress.latest_received_at).getTime())} : {};
  const recorder=createDirectTurnTimingRecorder(job,timings);
  const step: AgentATurnPorts['step'] = Object.assign(
    async <T>(name: string, run: () => Promise<T>): Promise<T> => { signal.throwIfAborted();return recorder.step(name,run); },
    { sleep: async (_name: string, ms: number): Promise<void> => {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
        signal.addEventListener('abort', abort, { once: true });
      });
    } },
  );
  return {
    owned, state, journal, step, timings, occurredAtMs: Date.parse(owned.context.batch_messages[0]?.occurred_at ?? ''),
    input: { trace_id: job.captureId, recovery_feedback: await readDirectRecoveryFeedback(sql,job,owned) },
    configuration: {
      automationEnabled: true, requestTimeoutMs: 8000, agentAAdvisorName: process.env.AGENT_A_ADVISOR_NAME ?? 'Emma',
      agentAPlannerlessV2Enabled: process.env.AGENT_A_PLANNERLESS_V2 === 'true',
      agentACommercialPlanningEnabled: false, agentABrainDeepSeekModel: 'deepseek-v4-flash',
      agentAAgentLoopV3KillSwitch: process.env.AGENT_A_AGENT_LOOP_V3_KILL_SWITCH === 'true',
    },
    secrets: { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY },
    signal, client: undefined, workflow: { id: job.token },
    execute: async () => { throw new Error('MANAGED_PROVIDER_NOT_CONFIGURED'); },
    DecisionExit: undefined, ComposerExit: undefined,
    emitTimings: () => recorder.emit(),
    commitDecisionUnobserved: {
      async execute({ input }) {
        try {
          const result = await commitClaimedDecision({ ...input, transport_ownership } as CommitClaimedDecisionInput,
            { store: orchestrationStore, deferClose: true });
          return CommitDecisionResponseSchema.parse(result);
        } catch (error) {
          if (error instanceof DecisionPolicyError && error.reason === 'WHATSAPP_NEWER_INBOUND') throw Object.assign(new Error('WHATSAPP_NEWER_INBOUND'), { code: 'WHATSAPP_NEWER_INBOUND' });
          if (error instanceof DecisionPolicyError) throw new StudyxHttpError(error.code, false, 422, 1,
            { reason: error.reason, subjects: error.subjects, violations: error.violations });
          throw error;
        }
      },
    },
    captureContactProfile: {
      async execute({ input }) {
        const [{ applyContactProfileUpdatesV1, loadContactProfileV1, contactProfileValuesV1 },
          { loadCallIntakeReadinessV1 }] = await Promise.all([
          import('@/lib/repositories/contact-profile.repository'), import('@/lib/repositories/call-intake-readiness.repository'),
        ]);
        return withSerializableTransaction(async db => {
          if (!await ownsWhatsAppTurnRoute(db, { workspaceId: job.scope.workspaceId,
            phoneNumberId: job.scope.phoneNumberId, provider: 'whatsapp_cloud',
            integrationId: `${job.scope.wabaId}:${job.scope.phoneNumberId}`, expected: transport_ownership })) {
            throw new Error('WHATSAPP_ROUTE_NOT_OWNER');
          }
          await assertFreshWhatsAppInbound(db, { scope: job.scope, sourceTurnId: owned.turn_id });
          const receipt = await applyContactProfileUpdatesV1(db, input);
          const readiness = await loadCallIntakeReadinessV1(owned.batch.contact_id, owned.batch.conversation_id, db, { forUpdate: true });
          const profile = await loadContactProfileV1(owned.batch.contact_id, db);
          if (!profile) throw new Error('CONTACT_PROFILE_UNAVAILABLE');
          return { ...receipt, contact_profile_snapshot: { version: profile.version,
            values: contactProfileValuesV1(profile), call_intake_readiness: readiness } };
        });
      },
    },
    planConversation: { execute: async () => { throw new Error('PLANNERLESS_TURN_HAS_NO_LEGACY_PLAN'); } },
    scheduleTurnRecovery: { execute: async ({ input }) => scheduleRejectedTurnRecovery({
      batchId: input.batch_id, claimToken: input.claim_token, reasonCode: input.reason_code, workspaceSlug,
    }) },
    // A recovery is resumed by this signed capture's durable job, never a fabricated Botpress workflow.
    getOrCreateEvidenceWorkflow: async () => undefined,
    deferRecoveryToQueue: true,
    persistRecoveryFeedback: feedback => withSerializableTransaction(async db => {
      if (!await ownsWhatsAppTurnRoute(db,{workspaceId:job.scope.workspaceId,phoneNumberId:job.scope.phoneNumberId,
        provider:'whatsapp_cloud',integrationId:`${job.scope.wabaId}:${job.scope.phoneNumberId}`,expected:transport_ownership}))
        throw new Error('WHATSAPP_ROUTE_NOT_OWNER');
      await assertFreshWhatsAppInbound(db,{scope:job.scope,sourceTurnId:owned.turn_id});
      await persistDirectRecoveryFeedback(db,owned,feedback);
    }),
  };
}

export { dispatchAcknowledgedDirectCall } from './whatsapp-direct-call-dispatch';
