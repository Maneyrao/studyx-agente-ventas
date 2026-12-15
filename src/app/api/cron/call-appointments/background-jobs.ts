import { dueEveryMinutes } from '@/lib/cron/interval-gate';
import { logger } from '@/lib/observability/structured-log';
import type { SandboxReconcileResult } from '@/features/payments/application/reconcile-sandbox-payments';
import type { EnrollmentWorkerResult } from '@/features/fulfillment/central-carga/worker';

const EVERY_MINUTES = 5;
/** No new background work starts once less than this remains of the route's maxDuration. */
export const BACKGROUND_RESERVE_MS = 15_000;
/** Post-sale dispatch may compose a narrative and call Meta per notification, so it needs more room. */
export const POST_SALE_DISPATCH_RESERVE_MS = 30_000;
/** Each post-sale notification may compose a narrative and call Meta: none starts with less than this left. */
export const POST_SALE_NOTIFICATION_RESERVE_MS = 20_000;
const ENROLLMENT_MAX_DEADLINE_MS = 55_000;

export interface BackgroundJobDeps {
  now?: () => Date;
  /** Epoch ms at which the hosting function is killed. Unbounded when absent. */
  deadlineAt?: number;
  clock?: () => number;
  enrollment?: (budget: { deadline_ms: number }) => Promise<EnrollmentWorkerResult>;
  /** Null when STRIPE_SANDBOX_SECRET_KEY is absent or not a test key. */
  sandboxReconciler?: (budget: { hasBudget: () => boolean }) => Promise<SandboxReconcileResult | null>;
  /** Re-projects recent verified sales whose `after()` projection never landed (C-22). */
  paymentProjectionSweep?: (budget: { hasBudget: () => boolean }) => Promise<unknown>;
  /** Null when post-sale is disabled. */
  postSaleDispatch?: (budget: { hasBudget: () => boolean }) => Promise<unknown>;
}

async function defaultPaymentProjectionSweep({ hasBudget }: { hasBudget: () => boolean }) {
  const [{ sweepPaymentProjections }, { sql }, { upsertVerifiedPaymentProjection }, { flushSheetProjectionsAfterMutation }] = await Promise.all([
    import('@/features/payments/application/sweep-payment-projections'),
    import('@/lib/db/orchestrator'),
    import('@/lib/services/projection.service'),
    import('@/lib/services/sheet-projection-trigger'),
  ]);
  const result = await sweepPaymentProjections({ db: sql, hasBudget, project: upsertVerifiedPaymentProjection });
  if (result.projected > 0) await flushSheetProjectionsAfterMutation({ traceId: crypto.randomUUID(), source: 'payment' });
  return result;
}

// Held notifications (e.g. CONTACT_INBOUND_PENDING) and payments recovered by the reconciler
// would otherwise wait for a webhook or a daily cron to be dispatched.
async function defaultPostSaleDispatch({ hasBudget }: { hasBudget: () => boolean }) {
  if (process.env.POST_SALE_ENABLED !== 'true') return null;
  const { dispatchNotifications } = await import('@/features/fulfillment/post-sale/service');
  return dispatchNotifications(undefined, { hasBudget });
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
    // 5-minute enrollment picks up; its notifications go out with the post-sale dispatch below.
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
  try {
    if (!hasBudget()) {
      logger.warn({ event: 'cron.call_appointments.background_skipped', job: 'payment_projection_sweep' });
    } else {
      const swept = await (deps.paymentProjectionSweep ?? defaultPaymentProjectionSweep)({ hasBudget });
      if (swept) out.payment_projection_sweep = swept;
    }
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.payment_projection_sweep_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  try {
    if (remaining() < POST_SALE_DISPATCH_RESERVE_MS) {
      logger.warn({ event: 'cron.call_appointments.background_skipped', job: 'post_sale_dispatch' });
    } else {
      const dispatched = await (deps.postSaleDispatch ?? defaultPostSaleDispatch)({ hasBudget: () => remaining() >= POST_SALE_NOTIFICATION_RESERVE_MS });
      if (dispatched) out.post_sale_dispatch = dispatched;
    }
  } catch (error) {
    logger.error({ event: 'cron.call_appointments.post_sale_dispatch_failed', error_name: error instanceof Error ? error.name : 'unknown' });
  }
  return out;
}
