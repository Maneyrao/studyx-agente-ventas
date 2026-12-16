import { contactChannelPhone7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { isPilotCaptureAllowed } from '../adapters/postgres-whatsapp-pilot-policy';
import type { WhatsAppInboxJob, WhatsAppInboxProcessors, WhatsAppInboxProcessResult } from '../ports/whatsapp-inbox-jobs';
import type { ClaimedTurn } from '../../../../botpress-agent/src/schemas/contracts';
import type { AgentATurnPorts } from '@/features/orchestration/application/run-agent-a-turn';
import { runAgentATurn } from '@/features/orchestration/application/run-agent-a-turn';
import { observeDirectWhatsApp } from './whatsapp-direct-observability';
import { logger } from '@/lib/observability/structured-log';

export type DirectConfirmedTurn = { decisionId: string; traceId: string; parts: { id: string; attempt: number }[]; callId: string | null };
export type DirectJobOwnership = boolean | { owned: boolean; reason?: string };
export interface DirectJobPorts {
  owns(job: WhatsAppInboxJob): Promise<DirectJobOwnership>;
  coalesce(job: WhatsAppInboxJob): Promise<{ batchId: string }>;
  confirmed(job: WhatsAppInboxJob, batchId: string): Promise<DirectConfirmedTurn | null>;
  claim(job: WhatsAppInboxJob, batchId: string, onClaimed: () => Promise<void>): Promise<{ outcome: string; retry_after_ms?: number } | ClaimedTurn>;
  run(job: WhatsAppInboxJob, claimed: ClaimedTurn): Promise<DirectConfirmedTurn | null>;
  deliver(job: WhatsAppInboxJob, confirmed: DirectConfirmedTurn): Promise<WhatsAppInboxProcessResult>;
  /** Idempotent: completes a still-claimed batch using its persisted decision as proof. */
  closeBatch?(job: WhatsAppInboxJob, batchId: string): Promise<void>;
  /** Lets the retry of a failed turn re-take its own batch at once; a no-op once a decision was committed. */
  releaseClaim?(job: WhatsAppInboxJob, batchId: string): Promise<void>;
  /** Best-effort persistence of this attempt's stage durations and rejection/failure codes; it must never throw into the turn. */
  recordAttempt?(job: WhatsAppInboxJob, attempt: DirectAttemptRecord): Promise<void>;
  receipt(job: WhatsAppInboxJob): Promise<void | WhatsAppInboxProcessResult>;
  typing?(job: WhatsAppInboxJob, batchId: string): Promise<() => void>;
  typingCapture?(job: WhatsAppInboxJob): Promise<() => void>;
}

export type DirectAttemptRecord = { batchId: string | null; outcome: string; reasonCode: string | null; stageMs: Record<string, number> };
const BATCH_LEASE_MARGIN_MS = 10_000;
/** The batch claim lives as long as the job lease (rest of the function plus a margin), never the old fixed 120 s. */
export function directBatchLeaseMs(job: Pick<WhatsAppInboxJob, 'deadlineAt'>, now = Date.now()): number {
  return job.deadlineAt ? Math.min(120_000, Math.max(5_000, job.deadlineAt - now + BATCH_LEASE_MARGIN_MS)) : 120_000;
}

/** Persisted decisions precede every generation, including a crash before job acknowledgement. */
export function createDirectWhatsAppProcessors(ports: DirectJobPorts): WhatsAppInboxProcessors {
  const ownershipHold = async (job: WhatsAppInboxJob, checkpoint: string): Promise<WhatsAppInboxProcessResult | null> => {
    const started = performance.now();
    const proof = await ports.owns(job);
    if (typeof proof === 'boolean' ? proof : proof.owned) {
      observeDirectWhatsApp(job, 'inbox_owner', { checkpoint, reason: 'OWNERSHIP_CONFIRMED', durationMs: performance.now() - started });
      return null;
    }
    const reason = typeof proof === 'boolean' ? 'OWNERSHIP_NOT_CONFIRMED' : proof.reason ?? 'OWNERSHIP_NOT_CONFIRMED';
    observeDirectWhatsApp(job, 'inbox_owner', { reason, checkpoint, durationMs: performance.now() - started, outcome: 'cancelled' });
    return { outcome: 'held', reason, classification: reason === 'PILOT_SCOPE_DENIED' ? 'quarantined' : 'held' };
  };
  const processCaptureTracked = async (job: WhatsAppInboxJob, attempt: DirectAttemptRecord): Promise<WhatsAppInboxProcessResult> => {
      const timed = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
        const at = performance.now();
        try { return await run(); } finally { attempt.stageMs[stage] = (attempt.stageMs[stage] ?? 0) + (performance.now() - at); }
      };
      let stopTyping: (() => void) | undefined;
      let claimedBatchId: string | undefined;
      let decisionCommitted = false;
      // The committed reply goes out first; the batch is closed afterwards from the persisted decision.
      // A failed close is logged and retried by the next job of the batch or by the stale-batch sweep.
      const deliver=async (confirmed:DirectConfirmedTurn,batchId:string)=>{
        stopTyping?.();stopTyping=undefined;
        try { return await timed('deliver_ms', () => ports.deliver(job,confirmed)); }
        finally {
          try { await ports.closeBatch?.(job,batchId); }
          catch (error) { logger.warn({ event: 'whatsapp.direct.batch_close_failed', capture_id: job.captureId, batch_id: batchId, error: String(error) }); }
        }
      };
      try {
        const initialHold = await ownershipHold(job, 'before_coalesce');
        if (initialHold) return initialHold;
        try { stopTyping=await ports.typingCapture?.(job); }
        catch { /* Signalling is independent from capture processing. */ }
        const coalesceStarted = performance.now();
        const { batchId } = await ports.coalesce(job);
        attempt.batchId = batchId; attempt.stageMs.coalesce_ms = performance.now() - coalesceStarted;
        observeDirectWhatsApp(job, 'inbox_coalesce', { batchId, durationMs: performance.now() - coalesceStarted });
        const existing = await ports.confirmed(job, batchId);
        if (existing) return await deliver(existing,batchId);
        const claimHold = await ownershipHold(job, 'before_claim');
        if (claimHold) return claimHold;
        const claimStarted = performance.now();
        const claimed = await timed('claim_context_ms', () => ports.claim(job, batchId, async () => {
          try { if(!stopTyping)stopTyping = await ports.typing?.(job, batchId); }
          catch { /* A typing failure must never cancel a claimed turn. */ }
        }));
        observeDirectWhatsApp(job, 'inbox_claim', { batchId, durationMs: performance.now() - claimStarted, reason: `BATCH_${claimed.outcome.toUpperCase()}` });
        if (claimed.outcome !== 'claimed') {
          // A concurrent owner may have committed between the read and claim.
          const committed = await ports.confirmed(job, batchId);
          if (committed) return await deliver(committed,batchId);
          return claimed.outcome === 'waiting' ? { outcome: 'waiting', retryAfterMs: claimed.retry_after_ms ?? 1000 }
            : claimed.outcome === 'abandoned' || claimed.outcome === 'not_found' ? { outcome: 'held', reason: claimed.outcome === 'abandoned' ? 'BATCH_ABANDONED' : 'BATCH_NOT_FOUND' }
            : { outcome: 'waiting', retryAfterMs: 1000, reason: 'BATCH_ABSORBED' };
        }
        claimedBatchId = batchId;
        const runHold = await ownershipHold(job, 'before_model');
        if (runHold) return runHold;
        const committed = await timed('run_ms', () => ports.run(job, claimed as ClaimedTurn));
        stopTyping?.();
        stopTyping = undefined;
        decisionCommitted = committed !== null;
        return committed ? await deliver(committed,batchId) : { outcome: 'waiting', retryAfterMs: 2000, reason: 'TURN_NOT_COMMITTED' };
      } catch (error) {
        if (error instanceof Error && error.message === 'WHATSAPP_DIRECT_CONFIGURATION_PENDING') return { outcome: 'waiting', retryAfterMs: 30_000 };
        if (error instanceof Error && (error.message === 'WHATSAPP_NEWER_INBOUND' || ('code' in error && error.code === 'WHATSAPP_NEWER_INBOUND'))) {
          observeDirectWhatsApp(job, 'inbox_processing', { reason: 'WHATSAPP_NEWER_INBOUND', outcome: 'cancelled' });
          return { outcome: 'held', reason: 'WHATSAPP_NEWER_INBOUND', classification: 'superseded' };
        }
        if (error instanceof Error && error.message === 'WHATSAPP_JOB_DEADLINE') return { outcome: 'waiting', retryAfterMs: 1000 };
        throw error;
      } finally {
        stopTyping?.();
        // Every exit without a committed decision frees the batch, so the next attempt (new job token, hence
        // a new claimed_by) is never answered `absorbed` until the lease expires. The release is idempotent and
        // the database only honours it for the exact claimer while no decision exists.
        if (claimedBatchId && !decisionCommitted) {
          try { await ports.releaseClaim?.(job, claimedBatchId); }
          catch (releaseError) { logger.warn({ event: 'whatsapp.direct.batch_release_failed', capture_id: job.captureId, batch_id: claimedBatchId, error: String(releaseError) }); }
        }
      }
  };
  return {
    async processCapture(job) {
      const started = performance.now();
      const attempt: DirectAttemptRecord = { batchId: null, outcome: 'error', reasonCode: null, stageMs: {} };
      try {
        const result = await processCaptureTracked(job, attempt);
        attempt.outcome = result.outcome; attempt.reasonCode = result.reason ?? null;
        return result;
      } catch (error) {
        attempt.reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message) ? error.message : 'WHATSAPP_PROCESSING_FAILED';
        throw error;
      } finally {
        attempt.stageMs.total_ms = performance.now() - started;
        try { await ports.recordAttempt?.(job, attempt); } catch { /* diagnostics never change the turn */ }
      }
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
  const { readDirectWhatsAppJobOwnership } = await import('../adapters/whatsapp-direct-job-ownership');
  const [{ sql }, delivery] = await Promise.all([
    import('@/lib/db/orchestrator'),
    import('../adapters/whatsapp-direct-delivery'),
  ]);
  const turnDiagnostics = new Map<string, { turnId: string; collected: NonNullable<AgentATurnPorts['attemptDiagnostics']>; timings: Record<string, number> }>();
  const owns = async (job: WhatsAppInboxJob) => {
    const proof = await readDirectWhatsAppJobOwnership(sql, job);
    if (!proof.owned) return proof;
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
  const typing = async (job:WhatsAppInboxJob,batchId?:string):Promise<()=>void> => {
      if(!await isPilotCaptureAllowed(sql,job.scope,job.captureId,'media')) return ()=>{};
      const [{ loadMessagingChannelsConfig }, { WhatsAppCloudChannel, startWhatsAppTyping }] = await Promise.all([
        import('@/lib/config'), import('../adapters/whatsapp-cloud.channel'),
      ]);
      const config = loadMessagingChannelsConfig().whatsapp;
      if (!config || config.phoneNumberId !== job.scope.phoneNumberId) return () => {};
      const s = job.scope;
      // The job can belong to the first fragment. Only signal the last
      // eligible inbound in this chat, never a newer turn or a replay.
      const [capture] = await sql<Array<{ message_id: string; remaining_ms: number; received_at: Date; queued_at: Date }>>`
        SELECT latest.message_id,latest.received_at,origin.received_at AS queued_at,
          greatest(0, ${5000}::integer -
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
          AND (${batchId??null}::uuid IS NULL OR latest.direct_batch_id=${batchId??null}::uuid)
          AND NOT EXISTS(SELECT 1 FROM agent_decisions decision JOIN messages turn ON turn.id=decision.turn_id
            WHERE turn.batch_id=latest.direct_batch_id)`;
      if (!capture) return () => {};
      const channel = new WhatsAppCloudChannel({ ...config, integrationId: `${s.wabaId}:${s.phoneNumberId}`,
        timeoutMs: Math.max(1, Math.min(config.requestTimeoutMs, (job.deadlineAt ?? Date.now() + config.requestTimeoutMs) - Date.now())) });
      const { isCurrentDirectWhatsAppTyping } = await import('../adapters/whatsapp-direct-typing-ownership');
      observeDirectWhatsApp(job,'queue',{durationMs:Math.max(0,Date.now()-new Date(capture.queued_at).getTime())});
      return startWhatsAppTyping(channel, capture.message_id, capture.remaining_ms,{
        isCurrent:()=>isCurrentDirectWhatsAppTyping(sql,job,capture.message_id),
        onRequest:()=>observeDirectWhatsApp(job,'typing_requested',{
          durationMs:Math.max(0,Date.now()-new Date(capture.received_at).getTime()),
        }),
        onSignal:(outcome,durationMs)=>observeDirectWhatsApp(job,'typing_accepted',{outcome,durationMs}),
      });
  };
  return {
    owns, confirmed,
    typing: (job,batchId)=>typing(job,batchId),
    typingCapture: job=>typing(job),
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
        ORDER BY sibling.received_at,sibling.id LIMIT 100`;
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
      const { loadWhatsAppStabilizationScope } = await import('../domain/whatsapp-stabilization-policy');
      if (loadWhatsAppStabilizationScope()?.blocks.includes('calls')) {
        const { retireUnattemptedCallOnInbound } = await import('./whatsapp-direct-call-dispatch');
        await retireUnattemptedCallOnInbound({scope:job.scope,revision:job.expectedRevision},job.captureId,batchId,sql);
      }
      const { claimConfiguredBatch } = await import('@/features/orchestration/application/claim-configured-batch');
      return claimConfiguredBatch({ batch_id: batchId, trace_id: job.captureId, claimed_by: `whatsapp-direct:${job.token}`, lease_ms: directBatchLeaseMs(job) }, onClaimed);
    },
    async closeBatch(_job, batchId) {
      const { orchestrationStore } = await import('@/features/orchestration/adapters/postgres-orchestration-store');
      await orchestrationStore.completeBatchByDecision(batchId);
    },
    async recordAttempt(job, attempt) {
      const { recordTurnAttemptDiagnostics } = await import('../adapters/turn-attempt-diagnostics');
      const turn = turnDiagnostics.get(job.token); turnDiagnostics.delete(job.token);
      await recordTurnAttemptDiagnostics(sql, { captureId: job.captureId, batchId: attempt.batchId, turnId: turn?.turnId ?? null,
        inboxAttempt: job.attempts, jobToken: job.token, outcome: attempt.outcome, reasonCode: attempt.reasonCode,
        stageMs: { ...attempt.stageMs, ...(turn?.timings ?? {}) },
        rejectionCodes: [...(turn?.collected.rejection_codes ?? [])], rejectionSubjects: [...(turn?.collected.rejection_subjects ?? [])],
        failureCodes: [...(turn?.collected.failure_codes ?? [])] });
    },
    async releaseClaim(job, batchId) {
      const { sql } = await import('@/lib/db/orchestrator');
      await sql`SELECT release_inbound_batch_claim(${batchId}::uuid, ${`whatsapp-direct:${job.token}`})`;
    },
    async run(job, owned) {
      const { createConfiguredDirectTurnPorts } = await import('./whatsapp-direct-turn-ports');
      const turnPorts = await createConfiguredDirectTurnPorts(job, owned);
      turnPorts.attemptDiagnostics = { rejection_codes: new Set(), rejection_subjects: new Set(), failure_codes: new Set() };
      let result: Awaited<ReturnType<typeof runAgentATurn>>;
      try { result = await runAgentATurn(turnPorts); }
      finally { turnDiagnostics.set(job.token, { turnId: owned.turn_id, collected: turnPorts.attemptDiagnostics, timings: turnPorts.timings }); }
      if (result.outcome !== 'committed') return null;
      const committed = result.committed;
      return { decisionId: committed.decision_id, traceId: committed.trace_id,
        parts: (committed.outbounds.length ? committed.outbounds : committed.outbound ? [committed.outbound] : [])
          .map(part => ({ id: part.id, attempt: part.delivery_attempt })),
        callId: committed.call_request?.call_id ?? null };
    },
    async deliver(job, turn) {
      const proof = await owns(job);
      if (proof !== true) {
        observeDirectWhatsApp(job, 'inbox_owner', { reason: proof.reason, checkpoint: 'before_delivery', outcome: 'cancelled', decisionId: turn.decisionId });
        return { outcome: 'held', reason: proof.reason, decisionId: turn.decisionId };
      }
      try {
        const { scheduleDirectPostTurnMaintenance } = await import('./whatsapp-direct-post-turn');
        await scheduleDirectPostTurnMaintenance(job,turn);
      } catch { /* Durable scoped queues retain the work; a maintenance failure cannot cancel delivery. */ }
      const results = await delivery.sendAuthorizedWhatsAppParts({ scope: job.scope, revision: job.expectedRevision,
        traceId: turn.traceId, parts: turn.parts, deadlineAt: job.deadlineAt });
      const spans=await sql<Array<{outbound_id:string;attempt:number;duration_ms:number|null;accepted:boolean;failed:boolean;turn_id:string;batch_id:string}>>`
        SELECT a.outbound_id,a.attempt,extract(epoch FROM (a.accepted_at-a.started_at))*1000 AS duration_ms,
          a.accepted_at IS NOT NULL AS accepted,a.failed_at IS NOT NULL AS failed,ad.turn_id,m.batch_id
        FROM agent_decision_outbound_parts p JOIN agent_decisions ad ON ad.id=p.decision_id
        JOIN messages m ON m.id=ad.turn_id JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=p.message_id
        WHERE p.decision_id=${turn.decisionId}::uuid AND a.trace_id=${turn.traceId}::uuid
          AND a.workspace_id=${job.scope.workspaceId}::uuid AND a.waba_id=${job.scope.wabaId}
          AND a.phone_number_id=${job.scope.phoneNumberId}`;
      for(const span of spans)observeDirectWhatsApp(job,'send_accepted',{decisionId:turn.decisionId,
        outboundId:span.outbound_id,deliveryAttempt:span.attempt,turnId:span.turn_id,batchId:span.batch_id,
        durationMs:span.duration_ms==null?undefined:Number(span.duration_ms),outcome:span.accepted?'ok':span.failed?'failed':'cancelled',
        ...(job.decisionId?{reason:'RECOVERED_EVIDENCE'}:{})});
      const { reconcileWhatsAppCourseMaterialDelivery } = await import('@/features/programs/application/reconcile-course-material-delivery');
      await reconcileWhatsAppCourseMaterialDelivery({scope:job.scope,revision:job.expectedRevision},{decisionId:turn.decisionId},sql);
      // Bounded in the database: past 15 minutes from capture the job is held with this reason.
      if (results.some(result => result.reason === 'WHATSAPP_CONTACT_SEND_UNCERTAIN')) {
        return { outcome: 'waiting', retryAfterMs: 15_000, decisionId: turn.decisionId, reason: 'WHATSAPP_CONTACT_SEND_UNCERTAIN' };
      }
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
        const started=performance.now();
        const call = await continueAcknowledgedWhatsAppEffects({ scope: job.scope, revision: job.expectedRevision }, { decisionId: turn.decisionId });
        observeDirectWhatsApp(job,'call_dispatch',{decisionId:turn.decisionId,durationMs:performance.now()-started});
        if(call.resumed)observeDirectWhatsApp(job,'call_accepted',{decisionId:turn.decisionId});
        if (call.retryAfterMs) return { outcome: 'waiting', retryAfterMs: call.retryAfterMs, decisionId: turn.decisionId };
        // Preserve the existing immediate path for the rest of the public line.
        // This exact decision was just sent here; it is never a history sweep.
        const [{ stabilizationOperationAllowed }, { dispatchAcknowledgedDirectCall }] = await Promise.all([
          import('../domain/whatsapp-stabilization-policy'), import('./whatsapp-direct-call-dispatch'),
        ]);
        const [request] = await sql<Array<{requested_at:Date;phone:string;contact_id:string}>>`SELECT cs.requested_at,c.phone,cs.contact_id FROM call_sessions cs
          JOIN contacts c ON c.id=cs.contact_id JOIN agent_decisions d ON d.turn_id=cs.source_turn_id
          WHERE cs.id=${turn.callId}::uuid AND d.id=${turn.decisionId}::uuid`;
        if(request && new Date(request.requested_at).getTime()>=Date.now()-3*60_000
          && !stabilizationOperationAllowed({scope:job.scope,participantPhoneE164:contactChannelPhone7602(request.contact_id,request.phone),block:'calls',operationCreatedAt:request.requested_at})) {
          const immediate=await dispatchAcknowledgedDirectCall(turn.callId,turn.traceId,{scope:job.scope,revision:job.expectedRevision});
          if(immediate.retryAfterMs)return {outcome:'waiting',retryAfterMs:immediate.retryAfterMs,decisionId:turn.decisionId};
        }
      }
      return { outcome: 'done', decisionId: turn.decisionId };
    },
    async receipt(job) {
      await delivery.reconcileDirectWhatsAppReceipt(job.scope, job.captureId);
      const receiptSpans=await sql<Array<{outbound_id:string;attempt:number;decision_id:string|null;duration_ms:number;status:string;turn_id:string|null;batch_id:string|null}>>`
        SELECT a.outbound_id,a.attempt,p.decision_id,extract(epoch FROM (e.received_at-a.accepted_at))*1000 AS duration_ms,
          e.status,d.turn_id,m.batch_id FROM studyx_private.whatsapp_webhook_inbox e
        JOIN studyx_private.whatsapp_direct_attempts a ON a.provider_message_id=e.message_id
          AND a.workspace_id=e.workspace_id AND a.waba_id=e.business_account_id AND a.phone_number_id=e.phone_number_id
          AND regexp_replace(a.destination,'^\\+','')=e.payload->>'recipient_id'
        LEFT JOIN agent_decision_outbound_parts p ON p.message_id=a.outbound_id LEFT JOIN agent_decisions d ON d.id=p.decision_id
        LEFT JOIN messages m ON m.id=d.turn_id
        WHERE e.id=${job.captureId}::uuid AND e.kind='status' AND e.workspace_id=${job.scope.workspaceId}::uuid
          AND e.business_account_id=${job.scope.wabaId} AND e.phone_number_id=${job.scope.phoneNumberId} AND a.accepted_at IS NOT NULL`;
      for(const span of receiptSpans)observeDirectWhatsApp(job,'receipt_applied',{decisionId:span.decision_id,
        outboundId:span.outbound_id,deliveryAttempt:span.attempt,turnId:span.turn_id??undefined,batchId:span.batch_id??undefined,
        durationMs:Math.max(0,Number(span.duration_ms)),reason:`STATUS_${span.status.toUpperCase()}`,outcome:span.status==='failed'?'failed':'ok'});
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
