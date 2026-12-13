import { observeDirectWhatsApp } from './whatsapp-direct-observability';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { metric } from '@vercel/functions';
import { logger } from '@/lib/observability/structured-log';
// Registers every system-lane handler/settler.
import './system-jobs';
import { isWhatsAppSystemJob, type WhatsAppInboxJobs, type WhatsAppInboxProcessors, type WhatsAppSystemJob,
  type WhatsAppSystemLane, type WhatsAppSystemProcessors } from '../ports/whatsapp-inbox-jobs';

/** A turn needs model + send time after waking; past this point the sweep owns the job. */
export const WHATSAPP_DRAIN_MIN_PROCESSING_MS = 25_000;
const MAX_ITERATIONS = 100;

type Options = { limit?: number; deadlineMs?: number; workerId?: string; enabled?: boolean;
  jobs?: WhatsAppInboxJobs & Partial<WhatsAppSystemLane>; now?: () => number; sleep?: (ms: number) => Promise<void> } & Partial<WhatsAppInboxProcessors> & Partial<WhatsAppSystemProcessors>;
export async function drainWhatsAppInbox(options: Options = {}) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const started = now();
  const counts = { claimed: 0, completed: 0, failed: 0, stale: 0, waits: 0 };
  const enabled = options.enabled ?? process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true';
  try {
    if (!enabled) return counts;
    const budget = Math.max(1, Math.min(options.deadlineMs ?? 45_000, 50_000));
    const deadline = started + budget;
    const limit = Math.max(1, Math.min(options.limit ?? 8, 50));
    const workerId = options.workerId ?? randomUUID();
    const jobs = options.jobs ?? new (await import('../adapters/postgres-whatsapp-inbox-jobs')).PostgresWhatsAppInboxJobs();
    // `limit` bounds real work; a job that only reports `waiting` (batch window still open) does not consume it.
    let worked = 0;
    let recheckedDue = false;
    for (let iteration = 0; iteration < MAX_ITERATIONS && worked < limit && now() < deadline; iteration++) {
      // Lease exceeds the function's bounded lifetime. A killed invocation can be reclaimed.
      const job = await (jobs.claimWork ? jobs.claimWork(workerId, 120_000) : jobs.claim(workerId, 120_000));
      if (!job) {
        // Nothing claimable now. Without this wait a lone message whose batch window closes in
        // a few seconds would stay pending until another webhook or the sweep arrived.
        const dueMs = await jobs.nextDueInMs();
        if (dueMs === null) break;
        if (dueMs <= 0) {
          // Due but not claimable: either it just became due (re-claim once) or another
          // consumer holds that chat and will continue it within its own drain.
          if (recheckedDue) break;
          recheckedDue = true;
          continue;
        }
        const wakeAt = now() + dueMs;
        if (wakeAt > deadline - WHATSAPP_DRAIN_MIN_PROCESSING_MS) break; // the recovery sweep owns it
        counts.waits++;
        await sleep(dueMs);
        recheckedDue = false;
        continue;
      }
      recheckedDue = false;
      counts.claimed++;
      if (isWhatsAppSystemJob(job)) {
        const outcome = await drainSystemJob(job, jobs as WhatsAppSystemLane, options.processSystem, deadline);
        if (outcome.worked) worked++;
        if (outcome.failed) counts.failed++;
        if (!outcome.changed) counts.stale++; else if (outcome.completed) counts.completed++;
        continue;
      }
      try {
        const processors = options.processCapture && options.processStatus ? options as WhatsAppInboxProcessors
          : await import('./run-whatsapp-direct-job');
        const scheduledJob = { ...job, deadlineAt: deadline };
        const processingStarted = now();
        const result = await (job.kind === 'message' ? processors.processCapture(scheduledJob) : processors.processStatus(scheduledJob));
        if (result.outcome !== 'waiting') worked++;
        const reason = result.reason && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(result.reason) ? result.reason
          : result.outcome==='done'?'PROCESSING_COMPLETED':result.outcome==='waiting'?'PROCESSING_PENDING':'OWNER_OR_SCOPE_HELD';
        const settledJob = { ...job, decisionId: result.decisionId ?? job.decisionId,
          resultReason: reason, resultKind: result.classification };
        observeDirectWhatsApp(job, 'inbox_processing', { durationMs: now() - processingStarted, reason, decisionId: settledJob.decisionId, outcome: result.outcome === 'held' ? 'cancelled' : 'ok' });
        const settlingStarted = now();
        const changed = result.outcome === 'done' ? await jobs.finish(settledJob)
          : await jobs.retry(settledJob, result.retryAfterMs ?? (result.outcome === 'waiting' ? 1000 : 0), result.outcome === 'held');
        observeDirectWhatsApp(job, 'inbox_settlement', { durationMs: now() - settlingStarted, reason: changed ? reason : 'WHATSAPP_JOB_SETTLEMENT_STALE', decisionId: settledJob.decisionId, settlementChanged: changed, outcome: changed ? 'ok' : 'cancelled' });
        if (!changed) counts.stale++; else if (result.outcome === 'done') counts.completed++;
      } catch (error) {
        worked++;
        counts.failed++;
        const code = error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message)
          ? error.message : 'WHATSAPP_PROCESSING_FAILED';
        const changed = await jobs.retry({ ...job, resultReason: code });
        if (!changed) counts.stale++;
        observeDirectWhatsApp(job, 'inbox_settlement', { reason: changed ? code : 'WHATSAPP_JOB_SETTLEMENT_STALE', settlementChanged: changed, outcome: 'failed' });
        logger.warn({ event: 'whatsapp.inbox.job_failed', capture_id: job.captureId, reason: code });
      }
    }
    return counts;
  } finally {
    metric('whatsapp.inbox.drain_ms', now() - started, { mode: enabled ? 'direct' : 'disabled' });
    metric('whatsapp.inbox.completed', counts.completed, { result: counts.failed ? 'retry' : 'ok' });
  }
}

/** A system job never reaches a turn processor: it settles through its own registry, and a thrown error retries it. */
async function drainSystemJob(job: WhatsAppSystemJob, jobs: WhatsAppSystemLane,
  processSystem: WhatsAppSystemProcessors['processSystem'] | undefined, deadlineAt: number) {
  try {
    const run = processSystem ?? (await import('./run-whatsapp-system-job')).processSystem;
    const settlement = await run({ ...job, deadlineAt });
    const changed = await jobs.settleSystem(job, settlement);
    logger.info({ event: 'whatsapp.system_job.settled', system_job_id: job.systemJobId, kind: job.kind, state: settlement.state,
      reason: settlement.reason, settlement_changed: changed });
    return { changed, completed: settlement.state === 'completed', failed: false, worked: settlement.classification !== 'waiting' };
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message) ? error.message : 'WHATSAPP_SYSTEM_JOB_FAILED';
    const changed = await jobs.settleSystem(job, { state: 'pending', reason: code, classification: 'failed_transient',
      retryAt: new Date(Date.now() + Math.min(300, 2 ** Math.min(job.failureCount + 1, 8)) * 1000) });
    logger.warn({ event: 'whatsapp.system_job.failed', system_job_id: job.systemJobId, kind: job.kind, reason: code });
    return { changed, completed: false, failed: true, worked: true };
  }
}
