import { dueEveryMinutes } from '@/lib/cron/interval-gate';
import { logger } from '@/lib/observability/structured-log';
import type { SandboxReconcileResult } from '@/features/payments/application/reconcile-sandbox-payments';
import type { EnrollmentWorkerResult } from '@/features/fulfillment/central-carga/worker';

const EVERY_MINUTES = 5;
/** No new background work starts once less than this remains of the route's maxDuration. */
export const BACKGROUND_RESERVE_MS = 15_000;
const ENROLLMENT_MAX_DEADLINE_MS = 55_000;

export interface BackgroundJobDeps {
  now?: () => Date;
  /** Epoch ms at which the hosting function is killed. Unbounded when absent. */
  deadlineAt?: number;
  clock?: () => number;
  enrollment?: (budget: { deadline_ms: number }) => Promise<EnrollmentWorkerResult>;
  /** Null when STRIPE_SANDBOX_SECRET_KEY is absent or not a test key. */
  sandboxReconciler?: (budget: { hasBudget: () => boolean }) => Promise<SandboxReconcileResult | null>;
}

// Loaded lazily: the worker needs DATABASE_URL at import time.
async function defaultEnrollment({ deadline_ms }: { deadline_ms: number }) {
  const { runEnrollmentWorker } = await import('@/features/fulfillment/central-carga/worker');
  return runEnrollmentWorker({
    worker_id: `central-carga-minute-cron:${crypto.randomUUID()}`, limit: 10, lease_seconds: 120, deadline_ms, scoped: true,
  });
}

async function defaultSandboxReconciler({ hasBudget }: { hasBudget: () => boolean }) {
  const { loadSandboxReconcilerStripe, reconcileSandboxPayments } = await import('@/features/payments/application/reconcile-sandbox-payments');
  const stripe = loadSandboxReconcilerStripe();
  if (!stripe) return null;
  const { sql } = await import('@/lib/db/orchestrator');
  return reconcileSandboxPayments({
    db: sql, stripe, hasBudget,
    // Only the Sheets projection runs inline. The post-sale pipeline retries Central for minutes, which
    // does not fit this 60 s function: the recovered payment already has its fulfillment job, which the
    // 5-minute enrollment above and the central-carga-enrollment cron (runPostSalePipeline) pick up.
    onRecovered: async (paymentId) => {
      const traceId = crypto.randomUUID();
      const [{ upsertVerifiedPaymentProjection }, { flushSheetProjectionsAfterMutation }] = await Promise.all([
        import('@/lib/services/projection.service'),
        import('@/lib/services/sheet-projection-trigger'),
      ]);
      await upsertVerifiedPaymentProjection({ paymentId, traceId }).then(() => flushSheetProjectionsAfterMutation({ traceId, source: 'payment' }));
    },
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
  const clock = deps.clock ?? Date.now;
  const remaining = () => (deps.deadlineAt === undefined ? Infinity : deps.deadlineAt - clock());
  const hasBudget = () => remaining() >= BACKGROUND_RESERVE_MS;
  try {
    if (!hasBudget()) {
      logger.warn({ event: 'cron.call_appointments.background_skipped', job: 'central_enrollment' });
    } else {
      const enrollment = await (deps.enrollment ?? defaultEnrollment)({ deadline_ms: Math.min(ENROLLMENT_MAX_DEADLINE_MS, remaining()) });
      if (enrollment.enabled) out.central_enrollment = enrollment;
    }
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.central_enrollment_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  try {
    if (!hasBudget()) {
      logger.warn({ event: 'cron.call_appointments.background_skipped', job: 'sandbox_reconciler' });
    } else {
      const reconciled = await (deps.sandboxReconciler ?? defaultSandboxReconciler)({ hasBudget });
      if (reconciled) out.sandbox_payment_reconciler = reconciled;
    }
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.sandbox_reconciler_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  return out;
}
