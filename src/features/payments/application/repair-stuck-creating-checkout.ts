import type postgres from 'postgres';
import { logger } from '@/lib/observability/structured-log';
import type { DbClient } from '@/lib/db/types';
import { lockPaymentSaleV1, paymentSaleScopeV1 } from './negotiation-payment-state';
import { recordPaymentEventInTransaction } from './record-payment-event';

/**
 * X-01 repair for payments that are ALREADY stuck in `creating_checkout`.
 *
 * Their paid Stripe event was stored as `ignored` (the webhook died between the session UPDATE and
 * `checkout_created`), so re-sending it from Stripe is `duplicate` by (provider, provider_event_id) and
 * never reaches `paid`. This replays the same two transitions with synthetic ids of our own
 * (`repair:<event_id>:attach`, `repair:<event_id>`), through the same reducer, so fulfillment is enqueued once.
 *
 * Verification is against the evidence already persisted in the ignored event (no Stripe call): a Stripe
 * paid event whose payload session equals the payment's saved session and payment_status = 'paid'. The
 * webhook only emits a paid event type after the session amount/currency matched the canonical payment,
 * so an amount-mismatch session is stored as `checkout_amount_mismatch` and is never a candidate.
 * Never grants access by itself: it only drives the normal ledger path.
 */

const PAID_TYPES = ['checkout_completed_paid', 'async_payment_succeeded'];

export interface StuckRepairCandidate {
  payment_id: string;
  status: string;
  provider_session_id: string;
  source_event_id: string;
  source_event_type: string;
  action: 'repair' | 'skip';
  skip_reason?: 'SUPERSEDED_OR_RECONCILIATION_CASE' | 'ALREADY_PAID_ELSEWHERE';
}

export interface StuckRepairResult extends StuckRepairCandidate {
  applied: boolean;
  outcome?: string;
  final_status?: string;
}

export async function findStuckRepairCandidates(
  db: DbClient,
  options: { minutes?: number; paymentId?: string } = {},
): Promise<StuckRepairCandidate[]> {
  const minutes = options.minutes ?? 5;
  const rows = await db<Array<{
    payment_id: string; status: string; provider_session_id: string;
    source_event_id: string; source_event_type: string; blocked: boolean; paid_elsewhere: boolean;
  }>>`
    SELECT p.id AS payment_id, p.status, p.provider_session_id,
           e.provider_event_id AS source_event_id, e.event_type AS source_event_type,
           (EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id = p.id)
            OR EXISTS (SELECT 1 FROM payment_reconciliation_cases c WHERE c.payment_id = p.id)) AS blocked,
           EXISTS (SELECT 1 FROM payments o WHERE o.id <> p.id AND o.workspace_id = p.workspace_id
                   AND o.contact_id = p.contact_id AND o.offering_id = p.offering_id
                   AND o.status = 'paid') AS paid_elsewhere
    FROM payments p
    JOIN LATERAL (
      SELECT pe.provider_event_id, pe.event_type FROM payment_events pe
      WHERE pe.payment_id = p.id AND pe.provider = 'stripe'
        AND pe.event_type = ANY(${PAID_TYPES}::text[])
        AND pe.provider_event_id NOT LIKE 'repair:%'
        AND pe.payload->>'session_id' = p.provider_session_id
        AND pe.payload->>'payment_status' = 'paid'
      ORDER BY pe.occurred_at, pe.id LIMIT 1
    ) e ON true
    WHERE p.provider_session_id IS NOT NULL
      AND p.updated_at < now() - make_interval(mins => ${minutes})
      AND (${options.paymentId ?? null}::uuid IS NULL OR p.id = ${options.paymentId ?? null}::uuid)
      -- 'pending' covers a re-delivery that re-attached the session (the paid event stays a duplicate) and a
      -- half-applied repair: a stored paid event on a still-unpaid payment can only be a victim of this bug.
      AND p.status IN ('creating_checkout', 'pending')
    ORDER BY p.updated_at`;
  return rows.map(r => ({
    payment_id: r.payment_id,
    status: r.status,
    provider_session_id: r.provider_session_id,
    source_event_id: r.source_event_id,
    source_event_type: r.source_event_type,
    action: r.blocked || r.paid_elsewhere ? 'skip' : 'repair',
    ...(r.blocked ? { skip_reason: 'SUPERSEDED_OR_RECONCILIATION_CASE' as const }
      : r.paid_elsewhere ? { skip_reason: 'ALREADY_PAID_ELSEWHERE' as const } : {}),
  }));
}

export async function repairStuckCreatingCheckout(
  db: postgres.Sql,
  options: { apply: boolean; minutes?: number; paymentId?: string; operator?: string },
): Promise<StuckRepairResult[]> {
  const candidates = await findStuckRepairCandidates(db, options);
  const results: StuckRepairResult[] = [];
  for (const c of candidates) {
    if (!options.apply || c.action === 'skip') {
      results.push({ ...c, applied: false });
      continue;
    }
    const result: StuckRepairResult = await db.begin(async tx => {
      const scope = await paymentSaleScopeV1(tx, c.payment_id);
      if (!scope) return { ...c, applied: false };
      await tx`SELECT id FROM contacts WHERE id=${scope.contact_id}::uuid FOR UPDATE`;
      await lockPaymentSaleV1(tx, scope);
      // The initial candidate list can be stale while waiting for this sale.
      const [fresh] = await findStuckRepairCandidates(tx, { ...options, minutes: 0, paymentId: c.payment_id });
      if (!fresh || fresh.action === 'skip') return { ...(fresh ?? c), applied: false };
      const audit = {
        repair: 'X-01', source_event_id: fresh.source_event_id, source_event_type: fresh.source_event_type,
        operator: options.operator ?? 'unspecified', repaired_at: new Date().toISOString(),
      };
      await recordPaymentEventInTransaction(tx, {
        payment_id: fresh.payment_id, provider: 'internal',
        provider_event_id: `repair:${fresh.source_event_id}:attach`,
        event: { type: 'checkout_created' }, payload: { ...audit, session_id: fresh.provider_session_id },
      });
      const paid = await recordPaymentEventInTransaction(tx, {
        payment_id: fresh.payment_id, provider: 'stripe', provider_event_id: `repair:${fresh.source_event_id}`,
        event: { type: fresh.source_event_type === 'async_payment_succeeded' ? 'async_payment_succeeded' : 'checkout_completed_paid' },
        payload: { ...audit, session_id: fresh.provider_session_id, payment_status: 'paid' },
      });
      return { ...fresh, applied: paid.outcome === 'applied', outcome: paid.outcome, final_status: paid.status };
    });
    if (result.applied) logger.warn({ event: 'payments.repair.applied', payment_id: c.payment_id,
      source_event_id: c.source_event_id, outcome: result.outcome });
    results.push(result);
  }
  return results;
}
