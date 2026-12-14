import Stripe from 'stripe';
import type postgres from 'postgres';
import { logger } from '@/lib/observability/structured-log';
import { recoverSandboxCheckout } from './process-stripe-webhook';

/** Sandbox payments still 'reserved' after this long probably lost their webhook. */
const MIN_AGE_MINUTES = 15;
/** Older reservations are abandoned checkouts; Stripe also only keeps 30 days of events. */
const MAX_AGE_DAYS = 3;
const CANDIDATE_CAP = 200;
const BATCH_SIZE = 20;
const EVENT_PAGES = 5;

export interface SandboxReconcileResult {
  candidates: number;
  matched: number;
  recovered: number;
  email_mismatch: number;
  errors: number;
}

export interface SandboxReconcilerDeps {
  db: postgres.Sql;
  stripe: Stripe;
  /** Post-sale pipeline and projection for a recovered payment, as the sandbox webhook does. */
  onRecovered?: (paymentId: string) => Promise<void>;
  batchSize?: number;
  /** False once the hosting function has no time left to start another Stripe page or recovery. */
  hasBudget?: () => boolean;
}

let warnedUnconfigured = false;
export function resetSandboxReconcilerWarningForTests() { warnedUnconfigured = false; }

/** Null (and one log line per process) unless STRIPE_SANDBOX_SECRET_KEY is a test-mode key. */
export function loadSandboxReconcilerStripe(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Stripe | null {
  const key = env.STRIPE_SANDBOX_SECRET_KEY?.trim();
  if (key && /^(?:sk|rk)_test_\S+$/u.test(key)) return new Stripe(key);
  if (!warnedUnconfigured) {
    warnedUnconfigured = true;
    logger.warn({
      event: 'payments.sandbox_reconciler.disabled',
      reason: key ? 'STRIPE_SANDBOX_SECRET_KEY_NOT_TEST_MODE' : 'STRIPE_SANDBOX_SECRET_KEY_MISSING',
    });
  }
  return null;
}

type Candidate = {
  id: string; contact_id: string; registration_email: string | null; created_at: Date;
};

/**
 * Recovers sandbox payments whose `checkout.session.completed` webhook never arrived. The
 * payment link id is not stored, so instead of listing each link's sessions this lists the
 * recent completed-checkout events once and matches them to reserved payments by
 * client_reference_id. recoverSandboxCheckout then re-verifies everything against Stripe.
 */
export async function reconcileSandboxPayments(deps: SandboxReconcilerDeps): Promise<SandboxReconcileResult> {
  const result: SandboxReconcileResult = { candidates: 0, matched: 0, recovered: 0, email_mismatch: 0, errors: 0 };
  const candidates = await deps.db<Candidate[]>`
    SELECT id, contact_id, registration_email, created_at FROM payments
    WHERE status = 'reserved' AND environment = 'test' AND provider = 'stripe'
      AND pilot_quarantined_at IS NULL
      AND created_at < now() - make_interval(mins => ${MIN_AGE_MINUTES})
      AND created_at > now() - make_interval(days => ${MAX_AGE_DAYS})
    ORDER BY created_at DESC LIMIT ${CANDIDATE_CAP}
  `;
  result.candidates = candidates.length;
  if (candidates.length === 0) return result;

  const byPayment = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const oldest = Math.min(...candidates.map((candidate) => candidate.created_at.getTime()));
  const found = new Map<string, Stripe.Event>();
  let startingAfter: string | undefined;
  for (let page = 0; page < EVENT_PAGES; page += 1) {
    if (deps.hasBudget && !deps.hasBudget()) return result;
    const events = await deps.stripe.events.list({
      type: 'checkout.session.completed', created: { gte: Math.floor(oldest / 1000) },
      limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const event of events.data) {
      const session = event.data.object as { client_reference_id?: string | null };
      const reference = session.client_reference_id;
      if (reference && byPayment.has(reference) && !found.has(reference)) found.set(reference, event);
    }
    if (!events.has_more || events.data.length === 0) break;
    startingAfter = events.data[events.data.length - 1].id;
  }

  // Only real recovery attempts spend the batch limit; a persistent identity mismatch (retried every
  // sweep for days) must not starve payments that can be recovered.
  let attempted = 0;
  for (const [paymentId, event] of found) {
    if (attempted >= (deps.batchSize ?? BATCH_SIZE)) break;
    if (deps.hasBudget && !deps.hasBudget()) break;
    result.matched += 1;
    const payment = byPayment.get(paymentId)!;
    const session = event.data.object as { customer_details?: { email?: string | null } | null };
    const sessionEmail = session.customer_details?.email?.trim().toLowerCase() ?? null;
    if (sessionEmail !== (payment.registration_email?.trim().toLowerCase() ?? null)) {
      // recoverSandboxCheckout refuses a different identity; a human decides, the sweep continues.
      result.email_mismatch += 1;
      logger.warn({ event: 'payments.sandbox_reconciler.email_mismatch', payment_id: paymentId, event_id: event.id });
      continue;
    }
    attempted += 1;
    try {
      const recovered = await recoverSandboxCheckout(
        { db: deps.db, stripe: deps.stripe },
        { eventId: event.id, paymentId, contactId: payment.contact_id },
      );
      if (recovered.verifiedPaymentId) {
        result.recovered += 1;
        logger.info({ event: 'payments.sandbox_reconciler.recovered', payment_id: paymentId, event_id: event.id });
        await deps.onRecovered?.(paymentId);
      }
    } catch (error) {
      result.errors += 1;
      logger.error({
        event: 'payments.sandbox_reconciler.failed', payment_id: paymentId, event_id: event.id,
        code: error instanceof Error ? error.message.slice(0, 80) : 'unknown',
      });
    }
  }
  return result;
}
