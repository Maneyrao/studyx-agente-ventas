import type postgres from 'postgres';
import { logger } from '@/lib/observability/structured-log';

/** Only recent sales are swept; older ones need a human, not a retry loop. */
const WINDOW_HOURS = 48;
const DEFAULT_LIMIT = 20;

export interface PaymentProjectionSweepResult {
  candidates: number;
  projected: number;
  skipped: number;
}

export interface PaymentProjectionSweepDeps {
  db: postgres.Sql;
  /** upsertVerifiedPaymentProjection; injected so the sweep stays testable without Sheets config. */
  project: (input: { paymentId: string; traceId: string }) => Promise<'created_or_updated' | 'skipped'>;
  limit?: number;
  hasBudget?: () => boolean;
}

/**
 * C-22: the webhook projects a verified sale to the operator sheet only inside `after()`. If that
 * work dies, nothing else retries it. This sweep finds recent `paid` payments whose lead row is
 * missing or not yet marked `pago = 'Sí'` and runs the same idempotent upsert. Payments that need
 * reconciliation (superseded intents) are excluded, exactly as the webhook excludes them
 * (`verifiedPaymentId` is withheld when `reconciliation_required`).
 * Rotation: per-payment attempts (payment_projection_sweep_attempts) order never-tried rows first and back off failing ones.
 */
export async function sweepPaymentProjections(deps: PaymentProjectionSweepDeps): Promise<PaymentProjectionSweepResult> {
  const rows = await deps.db<Array<{ id: string }>>`
    SELECT p.id
    FROM payments p
    LEFT JOIN sheet_projection_rows r
      ON r.projection_key = 'lead:' || p.workspace_id::text || ':' || p.contact_id::text
    LEFT JOIN studyx_private.payment_projection_sweep_attempts a ON a.payment_id = p.id
    WHERE p.status = 'paid'
      AND p.paid_at > now() - make_interval(hours => ${WINDOW_HOURS})
      AND p.pilot_quarantined_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id = p.id)
      AND NOT public.payment_requires_reconciliation_v1(p.id)
      AND (r.id IS NULL OR (r.pilot_quarantined_at IS NULL AND COALESCE(r.payload->>'pago', '') <> 'Sí'))
      -- Per-row backoff (5 min doubling per failed attempt, capped at 6 h): a payment that keeps failing yields its slot.
      AND (a.payment_id IS NULL OR a.last_attempt_at < clock_timestamp()
           - least(interval '5 minutes' * power(2, least(a.attempts, 10) - 1), interval '6 hours'))
    -- Never-tried first, then the least recently tried: 20 permanent failures cannot block new payments.
    ORDER BY (a.payment_id IS NOT NULL), a.last_attempt_at NULLS FIRST, p.paid_at
    LIMIT ${deps.limit ?? DEFAULT_LIMIT}
  `;
  const result: PaymentProjectionSweepResult = { candidates: rows.length, projected: 0, skipped: 0 };
  for (const row of rows) {
    if (deps.hasBudget && !deps.hasBudget()) break;
    // Recorded BEFORE the attempt so a crash or timeout in the middle also counts as an attempt.
    await deps.db`INSERT INTO studyx_private.payment_projection_sweep_attempts (payment_id) VALUES (${row.id}::uuid)
      ON CONFLICT (payment_id) DO UPDATE SET attempts = payment_projection_sweep_attempts.attempts + 1, last_attempt_at = clock_timestamp()`;
    // One payment that always fails must not starve the rest of the sweep.
    const outcome = await deps.project({ paymentId: row.id, traceId: crypto.randomUUID() }).catch(() => 'failed' as const);
    if (outcome === 'created_or_updated') {
      result.projected += 1;
      await deps.db`DELETE FROM studyx_private.payment_projection_sweep_attempts WHERE payment_id = ${row.id}::uuid`;
    } else result.skipped += 1;
  }
  if (result.candidates > 0) {
    logger.warn({ event: 'payments.projection_sweep.recovered', ...result });
  }
  return result;
}
