import { loadContactRegistrationIdentityV1 } from '@/lib/repositories/contact-intake.repository';
import { loadOpenSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { isPilotFinancialReservationAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { isZelleEnabled, zelleEnvironment } from '../domain/zelle';
import { readNegotiationPaymentStateV1 } from './negotiation-payment-state';
import { loadPaymentContactRequirementsV1 } from '@/lib/repositories/call-intake-readiness.repository';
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
  const begin = (db as DbClient & { begin?: <T>(fn: (tx: DbClient) => Promise<T>) => Promise<T> }).begin;
  if (typeof begin === 'function') return await begin.call(db, tx => reserveZellePayment(tx, input)) as ReservedZellePayment;
  if (!isZelleEnabled()) throw new PaymentLinkReservationError('ZELLE_UNAVAILABLE');
  const [contact] = await db<Array<{ id: string }>>`
    SELECT id
    FROM contacts WHERE id = ${input.contact_id}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new PaymentLinkReservationError('SUPPORT_HOLD_OPEN');
  const registrationIdentity = await loadContactRegistrationIdentityV1(input.contact_id, db);
  if (!contact || !registrationIdentity.email || !registrationIdentity.name) throw new PaymentLinkReservationError('ZELLE_INTAKE_INCOMPLETE');

  await db`SELECT conversation_id FROM conversation_sales_context_states_v1
    WHERE workspace_id = ${input.workspace_id}::uuid AND contact_id = ${input.contact_id}::uuid
      AND conversation_id = ${input.conversation_id}::uuid FOR UPDATE`;
  const financial = await readNegotiationPaymentStateV1(db, { ...input }, true);
  if (financial.blocked) throw new PaymentLinkReservationError('ZELLE_PAYMENT_RECONCILIATION_REQUIRED');
  if ((await loadPaymentContactRequirementsV1(input.contact_id, db)).length > 0) {
    throw new PaymentLinkReservationError('ZELLE_PAYMENT_CONTACT_REQUIRED');
  }
  const [profileReceipt] = await db<Array<{ changed: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM messages m,
      jsonb_each(COALESCE(m.metadata->'contact_profile_receipts_v1','{}'::jsonb)) receipt
      WHERE m.id=${input.source_turn_id}::uuid
        AND jsonb_array_length(COALESCE(receipt.value#>'{receipt,accepted_fields}','[]'::jsonb))>0) AS changed`;
  if (profileReceipt?.changed) throw new PaymentLinkReservationError('PAYMENT_CONTACT_CONFIRMATION_REQUIRED');
  const [scope] = await db`SELECT o.id FROM offerings o JOIN workspace_contacts wc ON wc.workspace_id=o.workspace_id
    JOIN conversations c ON c.id=${input.conversation_id}::uuid AND c.contact_id=wc.contact_id
    JOIN conversation_sales_context_states_v1 selected ON selected.workspace_id=o.workspace_id
      AND selected.contact_id=wc.contact_id AND selected.conversation_id=c.id
      AND selected.selected_offering_code=o.code
    JOIN messages m ON m.id=${input.source_turn_id}::uuid AND m.conversation_id=c.id AND m.contact_id=wc.contact_id AND m.direction='inbound'
    WHERE o.id=${input.offering_id}::uuid AND o.workspace_id=${input.workspace_id}::uuid AND o.status='active'
      AND wc.contact_id=${input.contact_id}::uuid AND wc.lifecycle_status='active'`;
  if (!scope) throw new PaymentLinkReservationError('ZELLE_SCOPE_MISMATCH');

  if (!await isPilotFinancialReservationAllowed(db, { workspaceId: input.workspace_id, contactId: input.contact_id,
    conversationId: input.conversation_id, offeringId: input.offering_id })) throw new PaymentLinkReservationError('ZELLE_PILOT_SCOPE_DENIED');

  const open = await db<Array<{ id: string; provider: string; status: string; environment: string;
    pilot_quarantined_at: Date | null; registration_email: string | null; registration_name: string | null; idempotency_key: string; source_conversation_id: string;
    promotion_cycle_id: string | null; accepted_offer_version: number | null; promotion_codes: string[] }>>`
    SELECT p.id, p.provider, p.status, p.environment, p.pilot_quarantined_at, p.registration_email, p.registration_name, p.idempotency_key, p.source_conversation_id,
      p.promotion_cycle_id, p.accepted_offer_version,
      ARRAY(SELECT DISTINCT promotion_code_snapshot FROM payment_bonus_offerings WHERE payment_id=p.id ORDER BY promotion_code_snapshot) AS promotion_codes
    FROM payments p
    WHERE p.workspace_id = ${input.workspace_id}::uuid AND p.contact_id = ${input.contact_id}::uuid
      AND p.offering_id = ${input.offering_id}::uuid AND p.provider IN ('stripe', 'zelle')
      AND p.plan_code IS NOT NULL AND p.status = 'reserved' AND p.provider_session_id IS NULL
      AND sale_family_root_v1(p.workspace_id, p.contact_id, p.source_conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid, ${input.contact_id}::uuid, ${input.conversation_id}::uuid)
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id = p.id)
    ORDER BY p.created_at DESC, p.id DESC`;
  if (open.some(payment => payment.pilot_quarantined_at !== null)) throw new PaymentLinkReservationError('ZELLE_PILOT_SCOPE_DENIED');
  if (open.some(payment => payment.environment !== zelleEnvironment())) throw new PaymentLinkReservationError('ZELLE_ENVIRONMENT_MISMATCH');
  const openZelle = open.find((payment) => payment.provider === 'zelle');
  if (openZelle) {
    if (openZelle.environment !== zelleEnvironment()) throw new PaymentLinkReservationError('ZELLE_ENVIRONMENT_MISMATCH');
    if (openZelle.promotion_cycle_id !== (input.promotion_cycle_id ?? null)
      || openZelle.accepted_offer_version !== (input.accepted_offer_version ?? null)
      || JSON.stringify(openZelle.promotion_codes) !== JSON.stringify(input.promotion_code ? [input.promotion_code] : [])) {
      throw new PaymentLinkReservationError('ZELLE_PACKAGE_CHANGED');
    }
    if (openZelle.registration_email !== registrationIdentity.email || openZelle.registration_name !== registrationIdentity.name) {
      const revised = await replacePendingCheckoutV1(db, { ...input, previous_payment_id: openZelle.id,
        plan_code: 'one_time', target_provider: 'zelle', idempotency_key: `zelle-revision:${input.source_turn_id}` });
      await db`INSERT INTO zelle_payment_claims(payment_id) VALUES(${revised.payment_id}::uuid) ON CONFLICT(payment_id) DO NOTHING`;
      return { payment_id: revised.payment_id, status: revised.status, outcome: 'switched' };
    }
    return { payment_id: openZelle.id, status: openZelle.status, outcome: 'reused' };
  }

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
