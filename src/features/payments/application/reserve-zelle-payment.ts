import type { DbClient } from '@/lib/db/types';
import {
  PaymentLinkReservationError,
  reservePaymentLink,
  type ReservePaymentLinkInput,
} from './reserve-payment-link';
import { replacePendingCheckoutV1 } from './replace-pending-checkout';

export interface ReserveZellePaymentInput {
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly conversation_id: string;
  readonly offering_id: string;
  /** Inbound turn that asked for Zelle; the provenance of a Stripe-to-Zelle switch. */
  readonly source_turn_id: string;
  readonly promotion_code?: string;
  readonly promotion_cycle_id?: string;
  readonly accepted_offer_version?: number;
  readonly validated_course_selection?: ReservePaymentLinkInput['validated_course_selection'];
}

export interface ReservedZellePayment {
  readonly payment_id: string;
  readonly status: string;
  readonly outcome: 'reserved' | 'reused' | 'switched';
}

/**
 * Reserves the manual Zelle payment of ONE sale (workspace, contact, course).
 *
 * - Idempotent per sale, not per turn: while a Zelle payment of the sale is
 *   open, asking again returns it. A rejected/failed one allows a new attempt.
 * - Same bonus snapshot as the Stripe link: a fresh reservation goes through
 *   reservePaymentLink (provider 'zelle'); an open Stripe checkout is replaced
 *   by replacePendingCheckoutV1, which supersedes it and moves the sealed
 *   package, so two payments of one sale can never both end paid.
 * - Never changes a payment status: it stays `reserved` until a human confirms.
 */
export async function reserveZellePayment(
  db: DbClient,
  input: ReserveZellePaymentInput,
): Promise<ReservedZellePayment> {
  const [contact] = await db<Array<{ email: string | null; name: string | null }>>`
    SELECT NULLIF(trim(email), '') AS email, NULLIF(trim(name), '') AS name
    FROM contacts WHERE id = ${input.contact_id}::uuid`;
  if (!contact?.email || !contact.name) throw new PaymentLinkReservationError('ZELLE_INTAKE_INCOMPLETE');

  const open = await db<Array<{ id: string; provider: string; status: string }>>`
    SELECT p.id, p.provider, p.status FROM payments p
    WHERE p.workspace_id = ${input.workspace_id}::uuid AND p.contact_id = ${input.contact_id}::uuid
      AND p.offering_id = ${input.offering_id}::uuid AND p.provider IN ('stripe', 'zelle')
      AND p.plan_code IS NOT NULL AND p.status = 'reserved' AND p.provider_session_id IS NULL
      AND sale_family_root_v1(p.workspace_id, p.contact_id, p.source_conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid, ${input.contact_id}::uuid, ${input.conversation_id}::uuid)
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id = p.id)
    ORDER BY p.created_at DESC, p.id DESC`;
  const openZelle = open.find((payment) => payment.provider === 'zelle');
  if (openZelle) return { payment_id: openZelle.id, status: openZelle.status, outcome: 'reused' };

  const [attempts] = await db<Array<{ n: number }>>`
    SELECT count(*)::integer AS n FROM payments
    WHERE workspace_id = ${input.workspace_id}::uuid AND contact_id = ${input.contact_id}::uuid
      AND offering_id = ${input.offering_id}::uuid AND provider = 'zelle'`;
  const idempotencyKey = [
    'agent-a-zelle', input.workspace_id, input.contact_id, input.offering_id, (attempts?.n ?? 0) + 1,
  ].join(':');

  let result: ReservedZellePayment;
  const openStripe = open.find((payment) => payment.provider === 'stripe');
  if (openStripe) {
    const replaced = await replacePendingCheckoutV1(db, {
      workspace_id: input.workspace_id,
      contact_id: input.contact_id,
      conversation_id: input.conversation_id,
      offering_id: input.offering_id,
      previous_payment_id: openStripe.id,
      plan_code: 'one_time',
      target_provider: 'zelle',
      idempotency_key: idempotencyKey,
      source_turn_id: input.source_turn_id,
    });
    result = { payment_id: replaced.payment_id, status: replaced.status,
      outcome: replaced.outcome === 'replaced' ? 'switched' : 'reused' };
  } else {
    const reserved = await reservePaymentLink(db, {
      workspace_id: input.workspace_id,
      contact_id: input.contact_id,
      offering_id: input.offering_id,
      plan_code: 'one_time',
      provider: 'zelle',
      idempotency_key: idempotencyKey,
      conversation_id: input.conversation_id,
      ...(input.promotion_code ? { promotion_code: input.promotion_code } : {}),
      ...(input.promotion_cycle_id ? { promotion_cycle_id: input.promotion_cycle_id } : {}),
      ...(input.accepted_offer_version ? { accepted_offer_version: input.accepted_offer_version } : {}),
      ...(input.validated_course_selection ? { validated_course_selection: input.validated_course_selection } : {}),
    });
    result = { payment_id: reserved.payment_id, status: reserved.status, outcome: 'reserved' };
  }
  await db`INSERT INTO zelle_payment_claims (payment_id) VALUES (${result.payment_id}::uuid)
    ON CONFLICT (payment_id) DO NOTHING`;
  return result;
}
