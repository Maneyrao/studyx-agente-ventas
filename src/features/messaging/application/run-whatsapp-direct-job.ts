import { DEFAULT_BATCH_WINDOW_POLICY } from '@/features/orchestration/domain/batch-window';
import { isPilotCaptureAllowed } from '../adapters/postgres-whatsapp-pilot-policy';
import type { WhatsAppInboxJob, WhatsAppInboxProcessors, WhatsAppInboxProcessResult } from '../ports/whatsapp-inbox-jobs';
import type { ClaimedTurn } from '../../../../botpress-agent/src/schemas/contracts';
import { runAgentATurn } from '@/features/orchestration/application/run-agent-a-turn';

export type DirectConfirmedTurn = { decisionId: string; traceId: string; parts: { id: string; attempt: number }[]; callId: string | null };
export interface DirectJobPorts {
  owns(job: WhatsAppInboxJob): Promise<boolean>;
  coalesce(job: WhatsAppInboxJob): Promise<{ batchId: string }>;
  confirmed(job: WhatsAppInboxJob, batchId: string): Promise<DirectConfirmedTurn | null>;
  claim(job: WhatsAppInboxJob, batchId: string, onClaimed: () => Promise<void>): Promise<{ outcome: string; retry_after_ms?: number } | ClaimedTurn>;
  run(job: WhatsAppInboxJob, claimed: ClaimedTurn): Promise<DirectConfirmedTurn | null>;
  deliver(job: WhatsAppInboxJob, confirmed: DirectConfirmedTurn): Promise<WhatsAppInboxProcessResult>;
  receipt(job: WhatsAppInboxJob): Promise<void | WhatsAppInboxProcessResult>;
  typing?(job: WhatsAppInboxJob, batchId: string): Promise<() => void>;
}

/** Persisted decisions precede every generation, including a crash before job acknowledgement. */
export function createDirectWhatsAppProcessors(ports: DirectJobPorts): WhatsAppInboxProcessors {
  return {
    async processCapture(job) {
      let stopTyping: (() => void) | undefined;
      try {
        if (!await ports.owns(job)) return { outcome: 'held' };
        const { batchId } = await ports.coalesce(job);
        const existing = await ports.confirmed(job, batchId);
        if (existing) return await ports.deliver(job, existing);
        if (!await ports.owns(job)) return { outcome: 'held' };
        const claimed = await ports.claim(job, batchId, async () => {
          try { stopTyping = await ports.typing?.(job, batchId); }
          catch { /* A typing failure must never cancel a claimed turn. */ }
        });
        if (claimed.outcome !== 'claimed') {
          // A concurrent owner may have committed between the read and claim.
          const committed = await ports.confirmed(job, batchId);
          if (committed) return await ports.deliver(job, committed);
          return claimed.outcome === 'waiting' ? { outcome: 'waiting', retryAfterMs: claimed.retry_after_ms ?? 1000 }
            : claimed.outcome === 'abandoned' || claimed.outcome === 'not_found' ? { outcome: 'held' }
            : { outcome: 'waiting', retryAfterMs: 1000 };
        }
        if (!await ports.owns(job)) return { outcome: 'held' };
        const committed = await ports.run(job, claimed as ClaimedTurn);
        stopTyping?.();
        stopTyping = undefined;
        return committed ? await ports.deliver(job, committed) : { outcome: 'waiting', retryAfterMs: 2000 };
      } catch (error) {
        if (error instanceof Error && error.message === 'WHATSAPP_DIRECT_CONFIGURATION_PENDING') return { outcome: 'waiting', retryAfterMs: 30_000 };
        if (error instanceof Error && (error.message === 'WHATSAPP_NEWER_INBOUND' || ('code' in error && error.code === 'WHATSAPP_NEWER_INBOUND'))) return { outcome: 'held' };
        if (error instanceof Error && error.message === 'WHATSAPP_JOB_DEADLINE') return { outcome: 'waiting', retryAfterMs: 1000 };
        throw error;
      } finally { stopTyping?.(); }
    },
    async processStatus(job) {
      // A receipt is historical evidence, and remains valid after an owner change.
      try {
        return await ports.receipt(job) ?? { outcome: 'done' };
      } catch (error) {
        if (error instanceof Error && error.message === 'WHATSAPP_DIRECT_CONFIGURATION_PENDING') return { outcome: 'waiting', retryAfterMs: 30_000 };
        throw error;
      }
    },
  };
}

export function directAgentAReadiness(environment: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (environment.AGENT_A_BRAIN_V1_ENABLED !== 'true' || environment.AGENT_A_BRAIN_V1_SHADOW === 'true') return 'DIRECT_AUTHORITATIVE_BRAIN_REQUIRED';
  if (environment.AGENT_A_PLANNERLESS_V2 !== 'true') return 'DIRECT_PLANNERLESS_REQUIRED';
  if (environment.DEEPSEEK_MODEL && environment.DEEPSEEK_MODEL !== 'deepseek-v4-flash') return 'DIRECT_MODEL_NOT_PINNED';
  if (!environment.DEEPSEEK_API_KEY?.trim()) return 'DIRECT_PROVIDER_UNCONFIGURED';
  return null;
}

async function configuredPorts(): Promise<DirectJobPorts> {
  const [{ sql }, { PostgresWhatsAppRouteStore }, delivery] = await Promise.all([
    import('@/lib/db/orchestrator'), import('../adapters/postgres-whatsapp-route-store'),
    import('../adapters/whatsapp-direct-delivery'),
  ]);
  const routes = new PostgresWhatsAppRouteStore(sql);
  const owns = async (job: WhatsAppInboxJob) => {
    const route = await routes.resolve(job.scope);
    if (route?.owner !== 'meta' || route.revision !== job.expectedRevision) return false;
    if (job.kind !== 'message' || !await isPilotCaptureAllowed(sql,job.scope,job.captureId)) return false;
    if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') throw new Error('WHATSAPP_DIRECT_CONFIGURATION_PENDING');
    const readiness = directAgentAReadiness();
    if (readiness) {
      const { logger } = await import('@/lib/observability/structured-log');
      logger.warn({ event: 'whatsapp.direct.not_ready', reason: readiness });
      throw new Error('WHATSAPP_DIRECT_CONFIGURATION_PENDING');
    }
    return true;
  };
  const confirmed: DirectJobPorts['confirmed'] = async (job, batchId) => {
    const s = job.scope;
    const [decision] = await sql<Array<{ id: string; trace_id: string; call_id: string | null }>>`
      SELECT ad.id,ad.trace_id,cs.id AS call_id FROM agent_decisions ad
      JOIN messages origin ON origin.id=ad.turn_id
      JOIN conversations c ON c.id=origin.conversation_id AND c.contact_id=origin.contact_id
      JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
        AND si.contact_id=c.contact_id AND si.workspace_id=${s.workspaceId}::uuid
        AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId}
      LEFT JOIN call_sessions cs ON cs.source_turn_id=ad.turn_id
      WHERE origin.batch_id=${batchId}::uuid LIMIT 1`;
    if (!decision) return null;
    const parts = await sql<Array<{ id: string; attempt: number }>>`SELECT p.message_id AS id,od.attempt_count AS attempt
      FROM agent_decision_outbound_parts p JOIN outbound_deliveries od ON od.message_id=p.message_id
      WHERE p.decision_id=${decision.id}::uuid ORDER BY p.part_index`;
    return { decisionId: decision.id, traceId: decision.trace_id, parts, callId: decision.call_id };
  };
  return {
    owns, confirmed,
    async typing(job, batchId) {
      if(!await isPilotCaptureAllowed(sql,job.scope,job.captureId,'media')) return ()=>{};
      const [{ loadMessagingChannelsConfig }, { WhatsAppCloudChannel, startWhatsAppTyping }] = await Promise.all([
        import('@/lib/config'), import('../adapters/whatsapp-cloud.channel'),
      ]);
      const config = loadMessagingChannelsConfig().whatsapp;
      if (!config || config.phoneNumberId !== job.scope.phoneNumberId) return () => {};
      const s = job.scope;
      // The job can belong to the first fragment. Only signal the last
      // eligible inbound in this chat, never a newer turn or a replay.
      const [capture] = await sql<Array<{ message_id: string; remaining_ms: number }>>`
        SELECT latest.message_id,
          greatest(0, ${DEFAULT_BATCH_WINDOW_POLICY.windowMs}::integer -
            floor(extract(epoch from (now()-latest.received_at))*1000))::integer AS remaining_ms
        FROM studyx_private.whatsapp_webhook_inbox origin
        CROSS JOIN LATERAL (
          SELECT i.message_id,i.direct_batch_id,i.received_at
          FROM studyx_private.whatsapp_webhook_inbox i
          WHERE i.workspace_id=origin.workspace_id AND i.business_account_id=origin.business_account_id
            AND i.phone_number_id=origin.phone_number_id AND i.kind='message'
            AND i.payload#>>'{message,from}'=origin.payload#>>'{message,from}'
            AND i.pilot_eligible_at IS NOT NULL AND i.pilot_quarantined_at IS NULL
          ORDER BY i.received_at DESC,i.occurred_at DESC,i.id DESC LIMIT 1
        ) latest
        WHERE origin.id=${job.captureId}::uuid AND origin.workspace_id=${s.workspaceId}::uuid
          AND origin.business_account_id=${s.wabaId} AND origin.phone_number_id=${s.phoneNumberId}
          AND latest.direct_batch_id=${batchId}::uuid`;
      if (!capture) return () => {};
      const channel = new WhatsAppCloudChannel({ ...config, integrationId: `${s.wabaId}:${s.phoneNumberId}`,
        timeoutMs: Math.max(1, Math.min(config.requestTimeoutMs, (job.deadlineAt ?? Date.now() + config.requestTimeoutMs) - Date.now())) });
      return startWhatsAppTyping(channel, capture.message_id, capture.remaining_ms);
    },
    async coalesce(job) {
      const { ingestDirectWhatsAppCapture, recoverDirectWhatsAppCaptureProjection } = await import('@/lib/services/ingestion.service');
      const s = job.scope;
      // Signed raw captures are the authority for sender and receiving number.
      // Include already leased siblings: ingest is idempotent per capture.
      const captures = await sql<Array<{ id: string }>>`SELECT sibling.id
        FROM studyx_private.whatsapp_webhook_inbox current_capture
        JOIN studyx_private.whatsapp_webhook_inbox sibling
          ON sibling.workspace_id=current_capture.workspace_id
          AND sibling.business_account_id=current_capture.business_account_id
          AND sibling.phone_number_id=current_capture.phone_number_id
          AND sibling.payload#>>'{message,from}'=current_capture.payload#>>'{message,from}'
        WHERE current_capture.id=${job.captureId}::uuid AND current_capture.workspace_id=${s.workspaceId}::uuid
          AND current_capture.business_account_id=${s.wabaId} AND current_capture.phone_number_id=${s.phoneNumberId}
          AND sibling.kind='message' AND sibling.pilot_quarantined_at IS NULL AND sibling.pilot_eligible_at IS NOT NULL AND sibling.direct_batch_id IS NULL
          AND studyx_private.whatsapp_capture_ingestible(sibling.id,${s.workspaceId}::uuid,${s.wabaId},${s.phoneNumberId})
        ORDER BY sibling.occurred_at,sibling.received_at,sibling.id LIMIT 100`;
      let current: { batchId: string } | undefined;
      for (const capture of captures) {
        if (job.deadlineAt && Date.now() >= job.deadlineAt - 12_000) throw new Error('WHATSAPP_JOB_DEADLINE');
        const { normalizeDirectWhatsAppMediaCapture } = await import('../adapters/whatsapp-direct-media-normalizer');
        const media = await normalizeDirectWhatsAppMediaCapture(s, capture.id, job.expectedRevision,
          { deadlineAt: job.deadlineAt ? job.deadlineAt - 20_000 : undefined });
        const ingested = await ingestDirectWhatsAppCapture(capture.id, s, job.expectedRevision, media ?? undefined);
        if (capture.id === job.captureId) current = ingested;
      }
      if (current) return current;
      const [persisted] = await sql<Array<{ batch_id: string | null }>>`SELECT direct_batch_id AS batch_id
        FROM studyx_private.whatsapp_webhook_inbox WHERE id=${job.captureId}::uuid AND kind='message'
          AND workspace_id=${s.workspaceId}::uuid AND business_account_id=${s.wabaId} AND phone_number_id=${s.phoneNumberId}`;
      if (!persisted?.batch_id) throw new Error('WHATSAPP_CAPTURE_NOT_INGESTED');
      await recoverDirectWhatsAppCaptureProjection(job.captureId, s, job.expectedRevision);
      return { batchId: persisted.batch_id };
    },
    async claim(job, batchId, onClaimed) {
      const { claimConfiguredBatch } = await import('@/features/orchestration/application/claim-configured-batch');
      return claimConfiguredBatch({ batch_id: batchId, trace_id: job.captureId, claimed_by: `whatsapp-direct:${job.token}` }, onClaimed);
    },
    async run(job, owned) {
      const { createConfiguredDirectTurnPorts } = await import('./whatsapp-direct-turn-ports');
      const result = await runAgentATurn(await createConfiguredDirectTurnPorts(job, owned));
      if (result.outcome !== 'committed') return null;
      const committed = result.committed;
      return { decisionId: committed.decision_id, traceId: committed.trace_id,
        parts: (committed.outbounds.length ? committed.outbounds : committed.outbound ? [committed.outbound] : [])
          .map(part => ({ id: part.id, attempt: part.delivery_attempt })),
        callId: committed.call_request?.call_id ?? null };
    },
    async deliver(job, turn) {
      if (!await owns(job)) return { outcome: 'held', decisionId: turn.decisionId };
      const results = await delivery.sendAuthorizedWhatsAppParts({ scope: job.scope, revision: job.expectedRevision,
        traceId: turn.traceId, parts: turn.parts, deadlineAt: job.deadlineAt });
      if (results.some(result => result.reason === 'SEND_DEADLINE_PENDING' || result.reason === 'WHATSAPP_NUMBER_BUSY')) {
        return { outcome: 'waiting', retryAfterMs: 1000, decisionId: turn.decisionId,reason:'SEND_TEMPORARILY_PENDING' };
      }
      if (results.some(result => result.outcome === 'held' || result.outcome === 'uncertain')) {
        const reason=results.find(result=>result.outcome==='held'||result.outcome==='uncertain')?.reason??'SEND_HELD';
        return { outcome: 'held', decisionId: turn.decisionId,reason,
          classification:reason==='NEWER_INBOUND'?'superseded':reason==='PILOT_SCOPE_DENIED'?'quarantined':'held' };
      }
      if (results.some(result => result.outcome === 'failed')) return { outcome: 'held', decisionId: turn.decisionId,
        reason:results.find(result=>result.outcome==='failed')?.reason??'SEND_FAILED',classification:'failed_final' };
      if (turn.callId && turn.parts.length > 0 && results.length === turn.parts.length
        && results.every(result => result.outcome === 'delivered' || result.outcome === 'read')) {
        const { continueAcknowledgedWhatsAppEffects } = await import('./continue-whatsapp-direct-effects');
        const call = await continueAcknowledgedWhatsAppEffects({ scope: job.scope, revision: job.expectedRevision }, { decisionId: turn.decisionId });
        if (call.retryAfterMs) return { outcome: 'waiting', retryAfterMs: call.retryAfterMs, decisionId: turn.decisionId };
        // Preserve the existing immediate path for the rest of the public line.
        // This exact decision was just sent here; it is never a history sweep.
        const [{ stabilizationOperationAllowed }, { dispatchAcknowledgedDirectCall }] = await Promise.all([
          import('../domain/whatsapp-stabilization-policy'), import('./whatsapp-direct-call-dispatch'),
        ]);
        const [request] = await sql<Array<{requested_at:Date;phone:string}>>`SELECT cs.requested_at,c.phone FROM call_sessions cs
          JOIN contacts c ON c.id=cs.contact_id JOIN agent_decisions d ON d.turn_id=cs.source_turn_id
          WHERE cs.id=${turn.callId}::uuid AND d.id=${turn.decisionId}::uuid`;
        if(request && new Date(request.requested_at).getTime()>=Date.now()-3*60_000
          && !stabilizationOperationAllowed({scope:job.scope,participantPhoneE164:request.phone,block:'calls',operationCreatedAt:request.requested_at})) {
          const immediate=await dispatchAcknowledgedDirectCall(turn.callId,turn.traceId,{scope:job.scope,revision:job.expectedRevision});
          if(immediate.retryAfterMs)return {outcome:'waiting',retryAfterMs:immediate.retryAfterMs,decisionId:turn.decisionId};
        }
      }
      return { outcome: 'done', decisionId: turn.decisionId };
    },
    async receipt(job) {
      await delivery.reconcileDirectWhatsAppReceipt(job.scope, job.captureId);
      const { continueAcknowledgedWhatsAppEffects } = await import('./continue-whatsapp-direct-effects');
      const result=await continueAcknowledgedWhatsAppEffects({ scope: job.scope, revision: job.expectedRevision }, { captureId: job.captureId });
      const [decision]=await sql<Array<{decision_id:string}>>`SELECT DISTINCT p.decision_id
        FROM studyx_private.whatsapp_webhook_inbox e JOIN studyx_private.whatsapp_direct_attempts a
          ON a.workspace_id=e.workspace_id AND a.waba_id=e.business_account_id AND a.phone_number_id=e.phone_number_id
          AND a.provider_message_id=e.message_id AND regexp_replace(a.destination,'^\\+','')=e.payload->>'recipient_id'
        JOIN agent_decision_outbound_parts p ON p.message_id=a.outbound_id
        WHERE e.id=${job.captureId}::uuid AND e.workspace_id=${job.scope.workspaceId}::uuid
          AND e.business_account_id=${job.scope.wabaId} AND e.phone_number_id=${job.scope.phoneNumberId} AND e.kind='status' LIMIT 1`;
      return {...result,...(decision?{decisionId:decision.decision_id}:{}),reason:result.outcome==='waiting'?'CALL_CONTINUATION_PENDING':'RECEIPT_RECONCILED'};
    },
  };
}

export async function processCapture(job: WhatsAppInboxJob) {
  return createDirectWhatsAppProcessors(await configuredPorts()).processCapture(job);
}
export async function processStatus(job: WhatsAppInboxJob) {
  return createDirectWhatsAppProcessors(await configuredPorts()).processStatus(job);
}
