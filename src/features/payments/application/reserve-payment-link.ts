import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { isolated7602, tester7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { loadContactRegistrationIdentityV1 } from '@/lib/repositories/contact-intake.repository';
import { loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { loadPaymentContactRequirementsV1 } from '@/lib/repositories/call-intake-readiness.repository';
import { isPilotFinancialReservationAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { readNegotiationPaymentStateV1 } from './negotiation-payment-state';
import { randomUUID } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { loadOpenSupportHoldV1, lockSupportContactV1 } from '@/lib/repositories/contact-support-hold.repository';
import { jsonbParam } from '@/lib/db/json';
import {
  PAYMENT_PLAN_PRESENTATIONS,
  isPaymentPlanCode,
  isStripePaymentLinkUrl,
  stripePaymentLinkEnvironment,
  type PaymentPlanCode,
} from '../domain/payment-link';
import {
  loadCentralCargaBonusConfig,
} from '@/features/fulfillment/central-carga/config';
import { zelleEnvironment } from '../domain/zelle';
import { isCentralCargaBonusEnabledForStoredContact } from '@/features/fulfillment/central-carga/bonus-contact-permission';

export class PaymentLinkReservationError extends Error {
  constructor(readonly code: string) {
    super(`Payment link reservation rejected: ${code}`);
    this.name = 'PaymentLinkReservationError';
  }
}

const validatedCourseSelections = new WeakSet<object>();
const courseSelectionBrand: unique symbol = Symbol('validated-checkout-selection');
interface PaymentLinkCourseSelectionDetailsV1 {
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly conversation_id: string;
  readonly source_turn_id: string;
  readonly expected_state_version: number;
  readonly previous_offering_code: string | null;
  readonly selected_offering_code: string;
}
export interface ValidatedPaymentLinkCourseSelectionV1 extends PaymentLinkCourseSelectionDetailsV1 {
  readonly [courseSelectionBrand]: true;
  toJSON(): never;
}

/** Internal handoff from an already authorized Agent A transition. The proof
 * cannot be reconstructed from a public JSON request or used at a root DB. */
export function createValidatedPaymentLinkCourseSelectionV1(
  input: PaymentLinkCourseSelectionDetailsV1,
): ValidatedPaymentLinkCourseSelectionV1 {
  const proof = Object.freeze({ ...input, [courseSelectionBrand]: true as const,
    toJSON(): never { throw new Error('Validated checkout selection is not serializable'); },
  });
  validatedCourseSelections.add(proof);
  return proof;
}

export interface ReservePaymentLinkInput {
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly offering_id: string;
  readonly plan_code: PaymentPlanCode;
  readonly idempotency_key: string;
  /** Required for Stripe; a Zelle reservation has no URL. */
  readonly payment_link_url?: string;
  /** Default 'stripe'. 'zelle' reserves the manual one-time USD 360 payment. */
  readonly provider?: 'stripe' | 'zelle';
  readonly conversation_id?: string;
  readonly promotion_code?: string;
  readonly promotion_cycle_id?: string;
  readonly accepted_offer_version?: number;
  readonly promotion_channel?: 'text' | 'voice';
  readonly validated_course_selection?: ValidatedPaymentLinkCourseSelectionV1;
  /** Trusted Agent B v4 package selected in the correlated voice call. */
  readonly voice_checkout_package_id?: string;
}

export interface ReservedPaymentLink {
  readonly payment_id: string;
  readonly status: string;
  readonly url: string;
}

export interface ReserveStripeVerificationLinkInput {
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly offering_id: string;
  readonly idempotency_key: string;
  readonly payment_link_url: string;
  readonly conversation_id?:string;
}

export function addPaymentReference(url: string, paymentId: string): string {
  if (!isStripePaymentLinkUrl(url)) {
    throw new PaymentLinkReservationError('PAYMENT_LINK_INVALID');
  }
  const referenced = new URL(url);
  referenced.searchParams.set('client_reference_id', paymentId);
  return referenced.toString();
}

async function lockPromotionRedemptionV1(
  db: DbClient,
  input: Pick<ReservePaymentLinkInput, 'workspace_id' | 'contact_id'> & { readonly promotion_code: string },
): Promise<void> {
  const redemptionLockKey = [
    'course-bonus-redemption',
    input.workspace_id,
    input.contact_id,
    input.promotion_code,
  ].join(':');
  await db`
    SELECT pg_advisory_xact_lock(hashtextextended(${redemptionLockKey}, 0))
  `;
}

/**
 * Reserves the ledger row before an approved static Stripe Payment Link is
 * delivered. `client_reference_id` is returned by Checkout in the signed
 * session webhook, which lets a shared Payment Link identify the exact lead.
 */
export async function reservePaymentLink(
  db: DbClient,
  input: ReservePaymentLinkInput,
): Promise<ReservedPaymentLink> {
  if (!input.idempotency_key.trim()) {
    throw new PaymentLinkReservationError('IDEMPOTENCY_KEY_REQUIRED');
  }
  if (!isPaymentPlanCode(input.plan_code)) {
    throw new PaymentLinkReservationError('PLAN_INVALID');
  }
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new PaymentLinkReservationError('SUPPORT_HOLD_OPEN');
  const provider = input.provider ?? 'stripe';
  if (provider === 'zelle' && input.plan_code !== 'one_time') throw new PaymentLinkReservationError('PLAN_INVALID');
  const environment = provider === 'zelle' ? zelleEnvironment() : stripePaymentLinkEnvironment(input.payment_link_url ?? '');

  if (pilotDeployment() && (!tester7602() || input.contact_id !== isolated7602.contactId
    || input.workspace_id !== isolated7602.workspaceId || !input.conversation_id
    || environment !== 'test' || provider !== 'stripe' || Date.now() >= Date.parse(isolated7602.until)
    || !['12M','6M','CONTADO'].some(key => process.env['PAYMENT_LINK_SANDBOX_'+key] === input.payment_link_url)))
    throw new PaymentLinkReservationError('PAYMENT_LINK_INVALID');
  if (!environment) throw new PaymentLinkReservationError('PAYMENT_LINK_INVALID');
  const assertPilotAllowed = async (): Promise<void> => {
    if(!await isPilotFinancialReservationAllowed(db,{workspaceId:input.workspace_id,contactId:input.contact_id,conversationId:input.conversation_id??null,offeringId:input.offering_id})) {
      await db`UPDATE payments SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid AND source_conversation_id=${input.conversation_id??null}::uuid AND idempotency_key=${input.idempotency_key}`;
      throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
    }
    const [quarantined]=await db`SELECT id FROM payments WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid AND idempotency_key=${input.idempotency_key} AND pilot_quarantined_at IS NOT NULL`;
    if(quarantined)throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
  };
  const hasDirectIdentity=input.promotion_cycle_id !== undefined || input.accepted_offer_version !== undefined;
  if(hasDirectIdentity && (!input.promotion_code || !input.promotion_cycle_id
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(input.promotion_cycle_id)
    || !Number.isSafeInteger(input.accepted_offer_version) || (input.accepted_offer_version ?? 0)<1
    || (input.accepted_offer_version ?? 0)>3)) {
    throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
  }
  // A complete direct tuple is revalidated against the locked, sealed offer
  // below. Rollback must not disable payment for that existing obligation.
  if (input.promotion_code && !hasDirectIdentity && !await isCentralCargaBonusEnabledForStoredContact(
    loadCentralCargaBonusConfig(),
    { contactId: input.contact_id, workspaceId: input.workspace_id }, db,
  )) {
    throw new PaymentLinkReservationError('COURSE_BONUS_DISABLED');
  }

  const begin = (db as DbClient & {
    begin?: <T>(fn: (transaction: DbClient) => Promise<T>) => Promise<T>;
  }).begin;
  const selection = input.validated_course_selection;
  if (selection && (typeof begin === 'function' || !validatedCourseSelections.has(selection)
    || selection.workspace_id !== input.workspace_id || selection.contact_id !== input.contact_id
    || selection.conversation_id !== input.conversation_id)) {
    throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
  }
  if (typeof begin === 'function') {
    return (await begin.call(db, (transaction) => reservePaymentLink(transaction, input))) as ReservedPaymentLink;
  }

  await lockSupportContactV1(db, input.contact_id);
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new PaymentLinkReservationError('SUPPORT_HOLD_OPEN');
  const registrationIdentity = await loadContactRegistrationIdentityV1(input.contact_id, db);
  // Legacy internal imports keep their compatibility path. An owned identity
  // must retain written proof and no unresolved corrections through reservation.
  if (await loadContactProfileV1(input.contact_id, db)
    && (await loadPaymentContactRequirementsV1(input.contact_id, db)).length > 0) {
    throw new PaymentLinkReservationError('PAYMENT_CONTACT_REQUIRED');
  }

  // The replay read must happen after the shared promotion lock. Otherwise a
  // concurrent identical request can observe no payment, wait for the first
  // reservation, then incorrectly reject the now-attached offer.
  if(input.conversation_id) await db`SELECT conversation_id FROM conversation_sales_context_states_v1
    WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid
      AND conversation_id=${input.conversation_id}::uuid FOR UPDATE`;
  const paymentState = await readNegotiationPaymentStateV1(db,{workspace_id:input.workspace_id,
    contact_id:input.contact_id,conversation_id:input.conversation_id ?? null,offering_id:input.offering_id},true);
  const [renegotiated] = await db`SELECT 1 FROM payment_intent_supersessions
    WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid
      AND sale_family_root_v1(workspace_id,contact_id,conversation_id) IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id ?? null}::uuid) AND original_offering_id=${input.offering_id}::uuid
      AND reason='NEGOTIATION_REOPENED' LIMIT 1`;
  if (renegotiated && paymentState.blocked) throw new PaymentLinkReservationError('PAYMENT_RECONCILIATION_REQUIRED');
  if (renegotiated) {
    const [currentPackage] = await db<Array<{promotion_code:string;status:string;promotion_cycle_id:string;offer_version:number}>>`
      SELECT p.promotion_code,o.status,o.promotion_cycle_id,o.offer_version
      FROM promotion_offers o JOIN promotions p ON p.id=o.promotion_id
      WHERE o.workspace_id=${input.workspace_id}::uuid AND o.contact_id=${input.contact_id}::uuid
        AND sale_family_root_v1(o.workspace_id,o.contact_id,o.conversation_id) IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id ?? null}::uuid) AND o.paid_offering_id=${input.offering_id}::uuid
        AND o.package_mode='direct' AND o.status IN ('offered','accepted') ORDER BY o.created_at DESC LIMIT 1`;
    if (!input.voice_checkout_package_id && currentPackage
      && (currentPackage.status!=='accepted' || currentPackage.promotion_code!==input.promotion_code
      || currentPackage.promotion_cycle_id!==input.promotion_cycle_id || currentPackage.offer_version!==input.accepted_offer_version)) {
      throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
    }
  }
  if (input.promotion_code) {
    await lockPromotionRedemptionV1(db, {
      workspace_id: input.workspace_id,
      contact_id: input.contact_id,
      promotion_code: input.promotion_code,
    });
  }

  const existing = await db<Array<{
    id: string;
    status: string;
    workspace_id: string;
    contact_id: string;
    offering_id: string;
    plan_code: PaymentPlanCode | null;
    checkout_url: string | null;
    provider: string;
    environment: 'test' | 'live';
    promotion_codes: string[];
    bonus_snapshot_sealed_at: Date | null;
    promotion_cycle_id: string | null;
    accepted_offer_version: number | null;
    source_conversation_id: string | null;
    voice_checkout_package_id: string | null;
    registration_email: string | null;
    registration_name: string | null;
  }>>`
    SELECT payment.id, payment.status, payment.workspace_id, payment.contact_id,
      payment.offering_id, payment.plan_code, payment.checkout_url, payment.environment, payment.provider,
      payment.bonus_snapshot_sealed_at, payment.promotion_cycle_id,
      payment.accepted_offer_version, payment.source_conversation_id,
      payment.voice_checkout_package_id, payment.registration_email, payment.registration_name,
      COALESCE((
        SELECT array_agg(DISTINCT snapshot.promotion_code_snapshot ORDER BY snapshot.promotion_code_snapshot)
        FROM payment_bonus_offerings snapshot WHERE snapshot.payment_id = payment.id
      ), ARRAY[]::text[]) AS promotion_codes
    FROM payments payment
    WHERE payment.idempotency_key = ${input.idempotency_key}
  `;
  if (existing[0]) {
    const found = existing[0];
    const [retired] = await db`SELECT 1 FROM payment_intent_supersessions
      WHERE payment_id=${found.id}::uuid AND reason='NEGOTIATION_REOPENED'`;
    if (retired) throw new PaymentLinkReservationError('CHECKOUT_ALREADY_SUPERSEDED');
    if (
      found.workspace_id !== input.workspace_id
      || found.contact_id !== input.contact_id
      || found.offering_id !== input.offering_id
      || found.plan_code !== input.plan_code
      || found.environment !== environment
      || found.provider !== provider
      || (provider === 'stripe' && !found.checkout_url)
      || found.promotion_cycle_id !== (input.promotion_cycle_id ?? null)
      || found.accepted_offer_version !== (input.accepted_offer_version ?? null)
      || found.source_conversation_id !== (input.conversation_id ?? null)
      || found.voice_checkout_package_id !== (input.voice_checkout_package_id ?? null)
      || (input.promotion_code === undefined
        ? found.promotion_codes.length !== 0
        : found.promotion_codes.length !== 1 || found.promotion_codes[0] !== input.promotion_code)
    ) {
      throw new PaymentLinkReservationError('IDEMPOTENCY_KEY_CONFLICT');
    }
    if (found.registration_email !== registrationIdentity.email || found.registration_name !== registrationIdentity.name) {
      throw new PaymentLinkReservationError('PAYMENT_CONTACT_CHANGED');
    }
    await assertPilotAllowed();
    if (!found.bonus_snapshot_sealed_at) await db`
      UPDATE payments SET bonus_snapshot_sealed_at = now()
      WHERE id = ${found.id}::uuid AND bonus_snapshot_sealed_at IS NULL
    `;
    return { payment_id: found.id, status: found.status, url: found.checkout_url ?? '' };
  }

  // Processing, paid, reconciling or uncertain: the conversation continues but no new checkout is created.
  if (paymentState.blocked) throw new PaymentLinkReservationError('PAYMENT_RECONCILIATION_REQUIRED');

  // Never two payments of one sale that can both end paid: an open checkout of
  // the OTHER provider must be switched through replacePendingCheckoutV1.
  const [otherProviderOpen] = await db<Array<{ id: string }>>`
    SELECT p.id FROM payments p
    WHERE p.workspace_id=${input.workspace_id}::uuid AND p.contact_id=${input.contact_id}::uuid
      AND p.offering_id=${input.offering_id}::uuid AND p.provider IN ('stripe','zelle') AND p.provider<>${provider}
      AND p.plan_code IS NOT NULL AND p.status='reserved'
      AND sale_family_root_v1(p.workspace_id,p.contact_id,p.source_conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id ?? null}::uuid)
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=p.id)
    LIMIT 1`;
  if (otherProviderOpen) throw new PaymentLinkReservationError('CHECKOUT_PROVIDER_SWITCH_REQUIRED');

  // A fresh ordinary request cannot bypass an attached package's manual path
  // by omitting promotion_code. Historical exact replays above stay durable.
  const supersededPackage=await db<Array<{id:string}>>`
    SELECT offer.id FROM promotion_offers offer
    JOIN payment_intent_supersessions superseded ON superseded.payment_id=offer.payment_id
    WHERE offer.workspace_id=${input.workspace_id}::uuid AND offer.contact_id=${input.contact_id}::uuid
      AND sale_family_root_v1(offer.workspace_id,offer.contact_id,offer.conversation_id) IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id ?? null}::uuid)
      AND offer.paid_offering_id=${input.offering_id}::uuid
      AND offer.package_mode='direct' AND offer.status='attached'
    LIMIT 1`;
  if(supersededPackage[0] && !input.voice_checkout_package_id) {
    throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
  }

  let validatedCurrentSelection = false;
  if (selection) {
    const authorized = await db<Array<{ id: string }>>`
      SELECT selected.id FROM conversation_sales_context_states_v1 context
      JOIN messages source ON source.id=${selection.source_turn_id}::uuid
        AND source.conversation_id=context.conversation_id AND source.contact_id=context.contact_id
        AND source.direction='inbound'
      JOIN offerings selected ON selected.workspace_id=context.workspace_id
        AND selected.id=${input.offering_id}::uuid AND selected.code=${selection.selected_offering_code}
        AND selected.status='active'
      WHERE context.workspace_id=${input.workspace_id}::uuid AND context.contact_id=${input.contact_id}::uuid
        AND context.conversation_id=${input.conversation_id ?? null}::uuid
        AND context.version=${selection.expected_state_version}
        AND context.selected_offering_code IS NOT DISTINCT FROM ${selection.previous_offering_code}
    `;
    if (!authorized[0]) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
    validatedCurrentSelection = true;
  }

  let authorizedPromotion: {
    promotion_id: string;
    offer_id: string;
    bonus_count: number;
    package_mode: 'direct' | 'review';
  } | null = null;
  if (input.promotion_code) {
    if (!input.conversation_id) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
    const promotions = await db<Array<{
      promotion_id: string;
      offer_id: string;
      bonus_count: number;
      package_mode: 'direct' | 'review';
    }>>`
      SELECT promotion.id AS promotion_id, offer.id AS offer_id, offer.package_mode,
        (SELECT count(*)::integer FROM promotion_offer_bonus_offerings candidate
          WHERE candidate.offer_id = offer.id) AS bonus_count
      FROM promotions promotion
      JOIN promotion_offers offer ON offer.promotion_id = promotion.id
      WHERE promotion.workspace_id = ${input.workspace_id}::uuid
        AND promotion.promotion_code = ${input.promotion_code}
        AND promotion.paid_offering_id = ${input.offering_id}::uuid
        AND promotion.active = true
        AND (${input.promotion_channel ?? 'text'} = ANY(promotion.channels) OR offer.package_mode='direct')
        AND (promotion.valid_from IS NULL OR promotion.valid_from <= now())
        AND (promotion.valid_until IS NULL OR promotion.valid_until > now())
        AND offer.workspace_id = ${input.workspace_id}::uuid
        AND offer.contact_id = ${input.contact_id}::uuid
        AND offer.conversation_id = ${input.conversation_id}::uuid
        AND offer.paid_offering_id = ${input.offering_id}::uuid
        AND ((offer.package_mode = 'review' AND ${!hasDirectIdentity}) OR (offer.package_mode='direct' AND
          offer.promotion_cycle_id = ${input.promotion_cycle_id ?? null}::uuid
          AND offer.offer_version = ${input.accepted_offer_version ?? null}::integer
          AND (offer.accepted_source_turn_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM promotion_voice_acceptances evidence WHERE evidence.offer_id=offer.id
              AND evidence.promotion_cycle_id=offer.promotion_cycle_id AND evidence.offer_version=offer.offer_version))
          AND (${validatedCurrentSelection} OR EXISTS (SELECT 1 FROM conversation_sales_context_states_v1 context
            JOIN offerings selected ON selected.workspace_id=context.workspace_id AND selected.code=context.selected_offering_code
            WHERE context.workspace_id=offer.workspace_id AND context.contact_id=offer.contact_id
              AND context.conversation_id=offer.conversation_id AND selected.id=offer.paid_offering_id))
        ))
        AND (
          (${input.promotion_channel ?? 'text'}::text = 'text' AND offer.status = 'accepted')
          OR (${input.promotion_channel ?? 'text'}::text = 'voice'
            AND offer.status IN ('pending_review','offered','accepted')
            AND (offer.voice_exposed_at IS NOT NULL OR offer.status IN ('offered','accepted')))
        )
        AND offer.bonus_snapshot_sealed_at IS NOT NULL
        AND offer.payment_id IS NULL
        AND (offer.expires_at IS NULL OR offer.expires_at > now())
        AND (SELECT count(*) FROM promotion_offers used
          WHERE used.promotion_id = promotion.id
            AND used.contact_id = ${input.contact_id}::uuid
            AND used.status = 'attached') < promotion.max_redemptions_per_contact
        AND (SELECT count(*) FROM promotion_offer_bonus_offerings candidate
          WHERE candidate.offer_id = offer.id) BETWEEN 1 AND 3
      FOR UPDATE OF offer
    `;
    authorizedPromotion = promotions[0] ?? null;
    if (!authorizedPromotion) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
  }

  const offering = await db<Array<{ id: string }>>`
    SELECT id
    FROM offerings
    WHERE id = ${input.offering_id}::uuid
      AND workspace_id = ${input.workspace_id}::uuid
      AND status = 'active'
  `;
  if (!offering[0]) throw new PaymentLinkReservationError('OFFERING_NOT_FOUND');
  await assertPilotAllowed();

  const paymentId = randomUUID();
  const presentation = PAYMENT_PLAN_PRESENTATIONS[input.plan_code];
  const checkoutMode = input.plan_code === 'one_time' ? 'payment' : 'subscription';
  const checkoutUrl = provider === 'zelle' ? null : addPaymentReference(input.payment_link_url ?? '', paymentId);
  const inserted = await db<Array<{ id: string; status: string; checkout_url: string | null }>>`
    WITH inserted_payment AS (
      INSERT INTO payments (
        id, workspace_id, contact_id, offering_id, amount, currency, status,
        provider, environment, checkout_mode, idempotency_key, checkout_url, plan_code,
        registration_email, registration_name, source_conversation_id,
        promotion_offer_id,promotion_cycle_id,accepted_offer_version,voice_checkout_package_id
      ) VALUES (
        ${paymentId}::uuid, ${input.workspace_id}::uuid, ${input.contact_id}::uuid,
        ${input.offering_id}::uuid, ${presentation.installment_amount},
        ${presentation.currency}, 'reserved', ${provider}, ${environment}, ${checkoutMode},
        ${input.idempotency_key}, ${checkoutUrl}, ${input.plan_code},
        ${registrationIdentity.email}, ${registrationIdentity.name},
        ${input.conversation_id ?? null}::uuid,
        ${authorizedPromotion?.package_mode === 'direct' ? authorizedPromotion.offer_id : null}::uuid,
        ${authorizedPromotion?.package_mode === 'direct' ? input.promotion_cycle_id ?? null : null}::uuid,
        ${authorizedPromotion?.package_mode === 'direct' ? input.accepted_offer_version ?? null : null}::integer,
        ${input.voice_checkout_package_id ?? null}::uuid
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id, status, checkout_url
    ), recorded_event AS (
      INSERT INTO payment_events (payment_id, provider, provider_event_id, event_type, payload)
      SELECT
        inserted_payment.id, 'internal', 'internal:reserved:' || inserted_payment.id::text,
        'reserved', ${jsonbParam(db, {
          idempotency_key: input.idempotency_key,
          plan_code: input.plan_code,
          source: provider === 'zelle' ? 'zelle_manual' : 'stripe_payment_link',
          ...(input.promotion_code ? { promotion_code: input.promotion_code } : {}),
          ...(authorizedPromotion?.package_mode === 'direct' ? {
            promotion_cycle_id:input.promotion_cycle_id,accepted_offer_version:input.accepted_offer_version,
          } : {}),
        })}
      FROM inserted_payment
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING payment_id
    )
    SELECT id, status, checkout_url
    FROM inserted_payment
  `;

  if (!inserted[0]) {
    return reservePaymentLink(db, input);
  }

  if (authorizedPromotion && input.promotion_code) {
    const snapshots = await db<Array<{ id: string }>>`
      INSERT INTO payment_bonus_offerings (
        payment_id, promotion_id, offering_id, promotion_code_snapshot,
        offering_code_snapshot, offering_display_name_snapshot, position
      )
      SELECT ${paymentId}::uuid, snapshot.promotion_id, snapshot.offering_id,
        snapshot.promotion_code_snapshot, snapshot.offering_code_snapshot,
        snapshot.offering_display_name_snapshot, snapshot.position
      FROM promotion_offer_bonus_offerings snapshot
      WHERE snapshot.offer_id = ${authorizedPromotion.offer_id}::uuid
      ORDER BY snapshot.position
      RETURNING id
    `;
    if (snapshots.length !== authorizedPromotion.bonus_count) {
      throw new PaymentLinkReservationError('PROMOTION_SNAPSHOT_INCOMPLETE');
    }
    const attached = await db<Array<{ id: string }>>`
      UPDATE promotion_offers SET status = 'attached', payment_id = ${paymentId}::uuid,
        accepted_at = COALESCE(accepted_at, now())
      WHERE id = ${authorizedPromotion.offer_id}::uuid
        AND payment_id IS NULL
        AND (status = 'accepted' OR (
          ${input.promotion_channel ?? 'text'}::text = 'voice'
          AND status IN ('pending_review','offered')
          AND (voice_exposed_at IS NOT NULL OR status = 'offered')
        ))
      RETURNING id
    `;
    if (!attached[0]) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
  }

  if (input.voice_checkout_package_id) {
    const voiceSnapshots = await db<Array<{ id: string }>>`
      INSERT INTO payment_bonus_offerings (
        payment_id, promotion_id, offering_id, promotion_code_snapshot,
        offering_code_snapshot, offering_display_name_snapshot, position
      )
      SELECT ${paymentId}::uuid, promotion.id, offering.id, promotion.promotion_code,
        offering.code, offering.display_name, requested.position::integer
      FROM voice_checkout_packages_v4 package
      JOIN promotions promotion ON promotion.id=package.promotion_id
      JOIN LATERAL unnest(package.bonus_offering_ids) WITH ORDINALITY
        requested(offering_id,position) ON true
      JOIN offerings offering ON offering.id=requested.offering_id
      WHERE package.id=${input.voice_checkout_package_id}::uuid
      ORDER BY requested.position
      RETURNING id
    `;
    const [expectedVoiceSnapshots] = await db<Array<{ count: number }>>`
      SELECT cardinality(bonus_offering_ids)::integer AS count
      FROM voice_checkout_packages_v4
      WHERE id=${input.voice_checkout_package_id}::uuid
    `;
    if (!expectedVoiceSnapshots || voiceSnapshots.length !== expectedVoiceSnapshots.count) {
      throw new PaymentLinkReservationError('PROMOTION_SNAPSHOT_INCOMPLETE');
    }
  }

  const sealed = await db<Array<{ id: string }>>`
    UPDATE payments SET bonus_snapshot_sealed_at = now()
    WHERE id = ${paymentId}::uuid AND status = 'reserved' AND bonus_snapshot_sealed_at IS NULL
    RETURNING id
  `;
  if (!sealed[0]) throw new PaymentLinkReservationError('PROMOTION_SNAPSHOT_NOT_SEALED');

  return { payment_id: paymentId, status: inserted[0].status, url: inserted[0].checkout_url ?? '' };
}

/**
 * Operator-only USD 0.50 Stripe verification path. It deliberately has no
 * public plan code, so neither Agent A nor Agent B can discover or offer it.
 * Access is provided only by the separately authenticated diagnostic route.
 */
export async function reserveStripeVerificationLink(
  db: DbClient,
  input: ReserveStripeVerificationLinkInput,
): Promise<ReservedPaymentLink> {
  const begin = (db as DbClient & { begin?: <T>(work: (tx: DbClient) => Promise<T>) => Promise<T> }).begin;
  if (typeof begin === 'function') return await begin.call(db, tx => reserveStripeVerificationLink(tx, input)) as ReservedPaymentLink;
  await lockSupportContactV1(db, input.contact_id);
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new PaymentLinkReservationError('SUPPORT_HOLD_OPEN');
  if (!input.idempotency_key.trim()) {
    throw new PaymentLinkReservationError('IDEMPOTENCY_KEY_REQUIRED');
  }
  if(!await isPilotFinancialReservationAllowed(db,{workspaceId:input.workspace_id,contactId:input.contact_id,conversationId:input.conversation_id??null,offeringId:input.offering_id}))throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
  const [held]=await db`SELECT id FROM payments WHERE idempotency_key=${input.idempotency_key} AND pilot_quarantined_at IS NOT NULL`;
  if(held)throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
  const existing = await db<Array<{
    id: string;
    status: string;
    workspace_id: string;
    contact_id: string;
    offering_id: string;
    plan_code: string | null;
    checkout_url: string | null;
    amount: string;
  }>>`
    SELECT id, status, workspace_id, contact_id, offering_id, plan_code,
           checkout_url, amount::text AS amount
    FROM payments
    WHERE idempotency_key = ${input.idempotency_key}
  `;
  if (existing[0]) {
    const found = existing[0];
    if (
      found.workspace_id !== input.workspace_id
      || found.contact_id !== input.contact_id
      || found.offering_id !== input.offering_id
      || found.plan_code !== null
      || Number(found.amount) !== 0.5
      || !found.checkout_url
    ) {
      throw new PaymentLinkReservationError('IDEMPOTENCY_KEY_CONFLICT');
    }
    return { payment_id: found.id, status: found.status, url: found.checkout_url };
  }

  const offering = await db<Array<{ id: string }>>`
    SELECT id FROM offerings
    WHERE id = ${input.offering_id}::uuid
      AND workspace_id = ${input.workspace_id}::uuid
      AND status = 'active'
  `;
  if (!offering[0]) throw new PaymentLinkReservationError('OFFERING_NOT_FOUND');

  const paymentId = randomUUID();
  const checkoutUrl = addPaymentReference(input.payment_link_url, paymentId);
  const inserted = await db<Array<{ id: string; status: string; checkout_url: string }>>`
    WITH inserted_payment AS (
      INSERT INTO payments (
        id, workspace_id, contact_id, offering_id, amount, currency, status,
        provider, environment, checkout_mode, idempotency_key, checkout_url, plan_code,source_conversation_id
      ) VALUES (
        ${paymentId}::uuid, ${input.workspace_id}::uuid, ${input.contact_id}::uuid,
        ${input.offering_id}::uuid, '0.50', 'USD', 'reserved', 'stripe', 'live',
        'payment', ${input.idempotency_key}, ${checkoutUrl}, NULL,${input.conversation_id??null}::uuid
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id, status, checkout_url
    ), recorded_event AS (
      INSERT INTO payment_events (payment_id, provider, provider_event_id, event_type, payload)
      SELECT
        inserted_payment.id, 'internal', 'internal:reserved:' || inserted_payment.id::text,
        'reserved', ${jsonbParam(db, {
          idempotency_key: input.idempotency_key,
          source: 'stripe_internal_verification',
        })}
      FROM inserted_payment
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING payment_id
    )
    SELECT id, status, checkout_url FROM inserted_payment
  `;
  if (!inserted[0]) return reserveStripeVerificationLink(db, input);
  return { payment_id: paymentId, status: inserted[0].status, url: inserted[0].checkout_url };
}
