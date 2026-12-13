import { dueEveryMinutes } from '@/lib/cron/interval-gate';
import { logger } from '@/lib/observability/structured-log';
import type { SandboxReconcileResult } from '@/features/payments/application/reconcile-sandbox-payments';
import type { EnrollmentWorkerResult } from '@/features/fulfillment/central-carga/worker';

const EVERY_MINUTES = 5;

export interface BackgroundJobDeps {
  now?: () => Date;
  enrollment?: () => Promise<EnrollmentWorkerResult>;
  /** Null when STRIPE_SANDBOX_SECRET_KEY is absent or not a test key. */
  sandboxReconciler?: () => Promise<SandboxReconcileResult | null>;
}

// Loaded lazily: the worker needs DATABASE_URL at import time.
async function defaultEnrollment() {
  const { runEnrollmentWorker } = await import('@/features/fulfillment/central-carga/worker');
  return runEnrollmentWorker({
    worker_id: `central-carga-minute-cron:${crypto.randomUUID()}`, limit: 10, lease_seconds: 120, deadline_ms: 55_000, scoped: true,
  });
}

async function defaultSandboxReconciler() {
  const { loadSandboxReconcilerStripe, reconcileSandboxPayments } = await import('@/features/payments/application/reconcile-sandbox-payments');
  const stripe = loadSandboxReconcilerStripe();
  if (!stripe) return null;
  const { sql } = await import('@/lib/db/orchestrator');
  return reconcileSandboxPayments({
    db: sql, stripe,
    // Same follow-through as the sandbox webhook: post-sale pipeline and Sheets projection.
    onRecovered: async (paymentId) => {
      const traceId = crypto.randomUUID();
      const [{ runPostSalePipeline }, { upsertVerifiedPaymentProjection }, { flushSheetProjectionsAfterMutation }] = await Promise.all([
        import('@/features/fulfillment/post-sale/service'),
        import('@/lib/services/projection.service'),
        import('@/lib/services/sheet-projection-trigger'),
      ]);
      await Promise.allSettled([
        runPostSalePipeline(paymentId),
        upsertVerifiedPaymentProjection({ paymentId, traceId }).then(() => flushSheetProjectionsAfterMutation({ traceId, source: 'payment' })),
      ]);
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
  try {
    const enrollment = await (deps.enrollment ?? defaultEnrollment)();
    if (enrollment.enabled) out.central_enrollment = enrollment;
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.central_enrollment_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  try {
    const reconciled = await (deps.sandboxReconciler ?? defaultSandboxReconciler)();
    if (reconciled) out.sandbox_payment_reconciler = reconciled;
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.sandbox_reconciler_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  return out;
}
