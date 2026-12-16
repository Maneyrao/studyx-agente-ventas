import { pilotDeployment, pilotConfigurationErrors } from '../domain/pilot-7602';
import { observeDirectWhatsApp } from './whatsapp-direct-observability';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { metric } from '@vercel/functions';
import { logger } from '@/lib/observability/structured-log';
import type { SystemJobSettler } from './run-whatsapp-system-job';
import { isWhatsAppSystemJob, type WhatsAppInboxJobs, type WhatsAppInboxProcessors, type WhatsAppSystemJob,
  type WhatsAppSystemJobKind, type WhatsAppSystemLane, type WhatsAppSystemProcessors, type WhatsAppSystemSettlement } from '../ports/whatsapp-inbox-jobs';

/** A turn needs model + send time after waking; past this point the sweep owns the job. */
export const WHATSAPP_DRAIN_MIN_PROCESSING_MS = 25_000;
const MAX_ITERATIONS = 100;
/** A job (turn or system) holds its chat while leased, so its lease is short: the rest of this invocation plus a margin, at most 60 s.
 * Never longer than the function's own life (60 s), so a killed invocation is recovered right after it. */
const SYSTEM_LEASE_MARGIN_MS = 10_000;
const SYSTEM_LEASE_MAX_MS = 60_000;
const SETTLER_ATTEMPTS = 3;
const SETTLER_SWEEP_LIMIT = 20;
/** Our own deadline and a database outage say nothing about the job: it waits instead of burning one of its 8 failures.
 * The database bounds this by capture age (whatsapp_inbox_settle_result), after which it counts like any failure. */
const TRANSIENT_WAIT_REASONS = new Set(['WHATSAPP_JOB_DEADLINE', 'ORCHESTRATOR_DATABASE_UNAVAILABLE']);
const TRANSIENT_WAIT_MS = 5_000;

type Options = { limit?: number; deadlineMs?: number; workerId?: string; enabled?: boolean;
  jobs?: WhatsAppInboxJobs & Partial<WhatsAppSystemLane>; settlers?: Partial<Record<WhatsAppSystemJobKind, SystemJobSettler>>; now?: () => number; sleep?: (ms: number) => Promise<void> } & Partial<WhatsAppInboxProcessors> & Partial<WhatsAppSystemProcessors>;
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
    const pilot = pilotDeployment();
    if (pilot && pilotConfigurationErrors().length) throw new Error('PILOT_NOT_READY');
    if (pilot) {
      const { pilotOwnershipReady } = await import('../adapters/pilot-7602-ownership');
      if (!await pilotOwnershipReady((await import('@/lib/db/orchestrator')).sql)) throw new Error('PILOT_CONTACT_NOT_EXCLUSIVE');
    }
    const store = options.jobs ?? new (await import('../adapters/postgres-whatsapp-inbox-jobs')).PostgresWhatsAppInboxJobs();
    // The pilot only leases inbound work on its own line, never global system jobs.
    const jobs: WhatsAppInboxJobs & Partial<WhatsAppSystemLane> = pilot ? {
      claim: store.claim.bind(store), nextDueInMs: store.nextDueInMs.bind(store),
      retry: store.retry.bind(store), finish: store.finish.bind(store),
    } : store;
    // `limit` bounds real work; a job that only reports `waiting` (batch window still open) does not consume it.
    // Ledgers of terminal jobs whose settler gave up earlier are closed before new work starts.
    await sweepPendingSettlers(jobs, options, sleep).catch(error => logger.error({ event: 'whatsapp.system_job.settler_sweep_failed',
      reason: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN' }));
    let worked = 0;
    let recheckedDue = false;
    for (let iteration = 0; iteration < MAX_ITERATIONS && worked < limit && now() < deadline; iteration++) {
      // Lease exceeds the function's bounded lifetime. A killed invocation can be reclaimed.
      const systemLeaseMs = Math.min(SYSTEM_LEASE_MAX_MS, Math.max(1_000, deadline - now() + SYSTEM_LEASE_MARGIN_MS));
      const turnLeaseMs = systemLeaseMs;
      let job: Awaited<ReturnType<typeof jobs.claim>> | WhatsAppSystemJob;
      try { job = await (jobs.claimWork ? jobs.claimWork(workerId, turnLeaseMs, systemLeaseMs) : jobs.claim(workerId, turnLeaseMs)); }
      catch (error) {
        // Nothing was leased: end this drain and let the next wake-up or sweep retry, instead of throwing it away unannounced.
        counts.failed++;
        logger.error({ event: 'whatsapp.inbox.claim_failed', reason: error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message)
          ? error.message : 'WHATSAPP_CLAIM_FAILED' });
        break;
      }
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
        const outcome = await drainSystemJob(job, jobs as WhatsAppSystemLane, options, deadline, sleep);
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
        const code = error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message)
          ? error.message : 'WHATSAPP_PROCESSING_FAILED';
        const transient = TRANSIENT_WAIT_REASONS.has(code);
        if (!transient) counts.failed++;
        const changed = await jobs.retry({ ...job, resultReason: code }, transient ? TRANSIENT_WAIT_MS : undefined);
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

/**
 * A system job never reaches a turn processor: it settles through its own registry. The job is settled first and the
 * writer's ledger is told only if this worker still held the lease, so a stale worker never writes the ledger.
 * A thrown handler error retries the job; on its last allowed attempt the job dies and the ledger is told.
 */
async function drainSystemJob(job: WhatsAppSystemJob, jobs: WhatsAppSystemLane, options: Options, deadlineAt: number,
  sleep: (ms: number) => Promise<void>) {
  // Registers every system-lane handler/settler on first use: their adapters need the database at import time.
  await import('./system-jobs');
  const run = await import('./run-whatsapp-system-job');
  let settlement: WhatsAppSystemSettlement;
  let failed = false;
  try {
    settlement = await (options.processSystem ?? run.processSystem)({ ...job, deadlineAt });
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(error.message) ? error.message : 'WHATSAPP_SYSTEM_JOB_FAILED';
    settlement = { state: 'pending', reason: code, classification: 'failed_transient',
      retryAt: new Date(Date.now() + Math.min(300, 2 ** Math.min(job.failureCount + 1, 8)) * 1000) };
    failed = true;
    logger.warn({ event: 'whatsapp.system_job.failed', system_job_id: job.systemJobId, kind: job.kind, reason: code });
  }
  const stored = run.storedSettlement(job, settlement);
  const changed = await jobs.settleSystem(job, settlement);
  logger.info({ event: 'whatsapp.system_job.settled', system_job_id: job.systemJobId, kind: job.kind, state: stored.state,
    reason: stored.reason, settlement_changed: changed });
  if (changed && stored.state !== 'held' && !await runSettler(job, stored, options, run.systemJobSettlers, sleep)) {
    failed = true;
    // The job is final but its ledger is not: flag it so a later drain re-runs the settler instead of leaving it queued forever.
    await jobs.markSettlerPending?.(job, true).catch(error => logger.error({ event: 'whatsapp.system_job.settler_flag_failed',
      system_job_id: job.systemJobId, reason: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN' }));
  }
  return { changed, completed: stored.state === 'completed', failed, worked: failed || settlement.classification !== 'waiting' };
}

/**
 * The ledger must hear the job's final word. A failing settler is retried, and an exhausted one is loud, never silent.
 * Returns whether the settler finished (or there is none).
 */
async function runSettler(job: WhatsAppSystemJob, stored: WhatsAppSystemSettlement, options: Pick<Options, 'settlers'>,
  registry: Partial<Record<WhatsAppSystemJobKind, SystemJobSettler>>, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  const settler = (options.settlers ?? registry)[job.kind];
  for (let attempt = 1; settler; attempt++) {
    try { await settler(job, stored); return true; } catch (error) {
      const last = attempt >= SETTLER_ATTEMPTS;
      (last ? logger.error : logger.warn)({ event: 'whatsapp.system_job.settler_failed', system_job_id: job.systemJobId, kind: job.kind,
        state: stored.state, attempt, reason: error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN' });
      if (last) return false;
      await sleep(250 * attempt);
    }
  }
  return true;
}

/** Re-runs the settlers of terminal jobs whose earlier settler gave up. Settlers are idempotent; the sweep claims each job once. */
async function sweepPendingSettlers(jobs: Partial<WhatsAppSystemLane>, options: Options, sleep: (ms: number) => Promise<void>) {
  if (!jobs.settlerPendingJobs || !jobs.markSettlerPending) return 0;
  const pending = await jobs.settlerPendingJobs(SETTLER_SWEEP_LIMIT);
  if (!pending.length) return 0;
  await import('./system-jobs');
  const run = await import('./run-whatsapp-system-job');
  let settled = 0;
  for (const { job, settlement } of pending) {
    // The sweep already cleared the flag when it claimed the job; a settler that still fails flags it again.
    if (await runSettler(job, settlement, options, run.systemJobSettlers, sleep)) settled++; else await jobs.markSettlerPending(job, true);
  }
  return settled;
}
