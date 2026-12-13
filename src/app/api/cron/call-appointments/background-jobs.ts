import { dueEveryMinutes } from '@/lib/cron/interval-gate';
import { logger } from '@/lib/observability/structured-log';
import type { EnrollmentWorkerResult } from '@/features/fulfillment/central-carga/worker';

const EVERY_MINUTES = 5;

export interface BackgroundJobDeps {
  now?: () => Date;
  enrollment?: () => Promise<EnrollmentWorkerResult>;
}

// Loaded lazily: the worker needs DATABASE_URL at import time.
async function defaultEnrollment() {
  const { runEnrollmentWorker } = await import('@/features/fulfillment/central-carga/worker');
  return runEnrollmentWorker({
    worker_id: `central-carga-minute-cron:${crypto.randomUUID()}`, limit: 10, lease_seconds: 120, deadline_ms: 55_000, scoped: true,
  });
}

/**
 * Work that rides the minute cron but only needs to run every few minutes (the daily crons
 * are too slow for retries). Each job is isolated: a failure is logged and never reaches the
 * appointment work that shares the route.
 */
export async function runBackgroundJobs(deps: BackgroundJobDeps = {}): Promise<Record<string, unknown>> {
  if (!dueEveryMinutes((deps.now ?? (() => new Date()))(), EVERY_MINUTES)) return {};
  const out: Record<string, unknown> = {};
  try {
    const enrollment = await (deps.enrollment ?? defaultEnrollment)();
    if (enrollment.enabled) out.central_enrollment = enrollment;
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.central_enrollment_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  return out;
}
