import { isPilotFinancialReservationAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { lockSupportContactV1, loadOpenSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { createHash, randomUUID } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { reservePaymentLink, PaymentLinkReservationError } from '@/features/payments/application/reserve-payment-link';
import { lockPaymentSaleV1 } from '@/features/payments/application/negotiation-payment-state';
import type { PaymentPlanCode } from '@/features/payments/domain/payment-link';
import { validateVoicePromotionalCourseCodesV4 } from '../domain/voice-promotion-contract-v4';

export interface ReserveVoicePromotionCheckoutV4Input {
  readonly call_id: string;
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly conversation_id: string;
  readonly paid_offering_id: string;
  readonly paid_offering_code: string;
  readonly plan_code: PaymentPlanCode;
  readonly payment_link_url: string;
  readonly promotional_course_codes: readonly string[];
}

export interface ReserveVoicePromotionCheckoutV4Result {
  readonly payment_id: string;
  readonly status: string;
  readonly url: string;
  readonly package_id: string;
  readonly bonus_offerings: ReadonlyArray<{ readonly code: string; readonly displayName: string }>;
}

const invalid = (): never => { throw new PaymentLinkReservationError('PROMOTIONAL_COURSE_INVALID'); };

function signatureFor(paidCode: string, bonusCodes: readonly string[]): string {
  return createHash('sha256').update(`${paidCode}\n${[...bonusCodes].sort().join('\n')}`, 'utf8').digest('hex');
}

export async function reserveVoicePromotionCheckoutV4(
  db: DbClient,
  input: ReserveVoicePromotionCheckoutV4Input,
): Promise<ReserveVoicePromotionCheckoutV4Result> {
  const begin = (db as DbClient & { begin?: <T>(fn: (tx: DbClient) => Promise<T>) => Promise<T> }).begin;
  if (typeof begin === 'function') {
    return await begin.call(db, (tx) => reserveVoicePromotionCheckoutV4(tx, input)) as unknown as ReserveVoicePromotionCheckoutV4Result;
  }

  // This entry point is also callable standalone: acquire the same contact →
  // sales context → sale order as Agent A and the support-hold boundary.
  await lockSupportContactV1(db, input.contact_id);
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new PaymentLinkReservationError('SUPPORT_HOLD_OPEN');
  // Lazy: the repository builds the database client when loaded (unit tests import this module without one).
  const { loadPaymentContactRequirementsV1 } = await import('@/lib/repositories/call-intake-readiness.repository');
  if ((await loadPaymentContactRequirementsV1(input.contact_id, db)).length > 0) {
    throw new PaymentLinkReservationError('PAYMENT_CONTACT_REQUIRED');
  }
  if (!await isPilotFinancialReservationAllowed(db, { workspaceId: input.workspace_id, contactId: input.contact_id,
    conversationId: input.conversation_id, offeringId: input.paid_offering_id })) throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
  await db`SELECT conversation_id FROM conversation_sales_context_states_v1
    WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid
      AND conversation_id=${input.conversation_id}::uuid FOR UPDATE`;
  await lockPaymentSaleV1(db, {
    workspace_id: input.workspace_id,
    contact_id: input.contact_id,
    conversation_id: input.conversation_id,
    offering_id: input.paid_offering_id,
  });
  await db`SELECT pg_advisory_xact_lock(hashtextextended(${[
    'voice-promotion-v4', input.workspace_id, input.call_id, input.paid_offering_id,
  ].join(':')},0))`;

  const catalog = await db<Array<{
    id: string; code: string; display_name: string; status: string; offering_type: string;
  }>>`SELECT id,code,display_name,status,offering_type FROM offerings
    WHERE workspace_id=${input.workspace_id}::uuid
      AND (code=${input.paid_offering_code} OR code=ANY(${input.promotional_course_codes}::text[]))`;
  let selected: ReadonlyArray<{ readonly id: string; readonly code: string }> = [];
  try {
    selected = validateVoicePromotionalCourseCodesV4(input.paid_offering_code,
      input.promotional_course_codes,catalog.map((entry)=>({id:entry.id,code:entry.code,status:entry.status,
        offeringType:entry.offering_type})));
  } catch {
    invalid();
  }
  const paid = catalog.find((entry) => entry.id === input.paid_offering_id
    && entry.code === input.paid_offering_code && entry.status === 'active' && entry.offering_type === 'course');
  if (!paid) invalid();

  const orderedCodes = selected.map((entry) => entry.code);
  const orderedIds = orderedCodes.map((code) => selected.find((entry) => entry.code === code)!.id);
  const signature = signatureFor(input.paid_offering_code, orderedCodes);

  const [settled] = await db<Array<{ id: string }>>`SELECT payment.id FROM payments payment
    WHERE payment.workspace_id=${input.workspace_id}::uuid AND payment.contact_id=${input.contact_id}::uuid
      AND payment.source_conversation_id=${input.conversation_id}::uuid
      AND payment.offering_id=${input.paid_offering_id}::uuid
      AND (payment.status='paid' OR payment.paid_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM payment_events event WHERE event.payment_id=payment.id
          AND event.event_type IN ('checkout_completed_paid','async_payment_succeeded')
      ))
    LIMIT 1 FOR UPDATE OF payment`;
  if (settled) throw new PaymentLinkReservationError('PAYMENT_RECONCILIATION_REQUIRED');

  const [current] = await db<Array<{
    id: string; status: string; plan_code: PaymentPlanCode | null; checkout_url: string | null;
    voice_checkout_package_id: string | null; package_signature: string | null;
    registration_name: string | null; registration_email: string | null; pilot_quarantined_at: Date | null;
  }>>`SELECT payment.id,payment.status,payment.plan_code,payment.checkout_url,
      payment.voice_checkout_package_id,package.package_signature,payment.registration_name,payment.registration_email,payment.pilot_quarantined_at
    FROM payments payment
    LEFT JOIN voice_checkout_packages_v4 package ON package.id=payment.voice_checkout_package_id
    WHERE payment.workspace_id=${input.workspace_id}::uuid AND payment.contact_id=${input.contact_id}::uuid
      AND payment.source_conversation_id=${input.conversation_id}::uuid
      AND payment.offering_id=${input.paid_offering_id}::uuid
      AND payment.status IN ('reserved','pending','creating_checkout','creation_ambiguous')
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions retired WHERE retired.payment_id=payment.id)
    ORDER BY payment.created_at DESC LIMIT 1 FOR UPDATE OF payment`;
  if (current?.package_signature === signature && current.plan_code === input.plan_code
    && current.checkout_url && current.status === 'reserved' && current.voice_checkout_package_id) {
    // Reusing a sealed voice package must cross the same current identity and
    // permission boundary as a new reservation; never repair its snapshot.
    if (current.pilot_quarantined_at) throw new PaymentLinkReservationError('PILOT_SCOPE_DENIED');
    const { loadContactRegistrationIdentityV1 } = await import('@/lib/repositories/contact-intake.repository');
    const identity = await loadContactRegistrationIdentityV1(input.contact_id, db);
    if (current.registration_email !== identity.email || current.registration_name !== identity.name) {
      throw new PaymentLinkReservationError('PAYMENT_CONTACT_CHANGED');
    }
    const bonuses = catalog.filter((entry) => orderedCodes.includes(entry.code))
      .sort((left,right)=>orderedCodes.indexOf(left.code)-orderedCodes.indexOf(right.code));
    return { payment_id:current.id,status:current.status,url:current.checkout_url,
      package_id:current.voice_checkout_package_id,
      bonus_offerings:bonuses.map((entry)=>({code:entry.code,displayName:entry.display_name})) };
  }
  if (current && current.status !== 'reserved') {
    throw new PaymentLinkReservationError('PAYMENT_RECONCILIATION_REQUIRED');
  }

  let [voicePackage] = await db<Array<{ id: string; promotion_id: string | null }>>`
    SELECT id,promotion_id FROM voice_checkout_packages_v4
    WHERE call_id=${input.call_id}::uuid AND paid_offering_id=${input.paid_offering_id}::uuid
      AND package_signature=${signature} LIMIT 1`;
  if (!voicePackage) {
    const packageId = randomUUID();
    let promotionId: string | null = null;
    if (orderedCodes.length > 0) {
      promotionId = randomUUID();
      const promotionCode = `voice_v4_${packageId.replaceAll('-','')}`;
      await db`INSERT INTO promotions(id,workspace_id,promotion_code,paid_offering_id,channels,active,max_redemptions_per_contact)
        VALUES (${promotionId}::uuid,${input.workspace_id}::uuid,${promotionCode},${input.paid_offering_id}::uuid,
          ARRAY['voice']::text[],false,1)`;
      for (let index=0;index<orderedIds.length;index+=1) {
        await db`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
          VALUES (${promotionId}::uuid,${input.workspace_id}::uuid,${orderedIds[index]}::uuid,${index+1})`;
      }
    }
    await db`INSERT INTO voice_checkout_packages_v4(id,call_id,workspace_id,contact_id,conversation_id,
        paid_offering_id,promotion_id,bonus_offering_ids,bonus_codes,package_signature)
      VALUES (${packageId}::uuid,${input.call_id}::uuid,${input.workspace_id}::uuid,${input.contact_id}::uuid,
        ${input.conversation_id}::uuid,${input.paid_offering_id}::uuid,${promotionId}::uuid,
        ${orderedIds}::uuid[],${orderedCodes}::text[],${signature})`;
    voicePackage={id:packageId,promotion_id:promotionId};
  }

  const [revision] = await db<Array<{ count: number }>>`SELECT count(*)::integer AS count FROM payments payment
    JOIN voice_checkout_packages_v4 package ON package.id=payment.voice_checkout_package_id
    WHERE package.call_id=${input.call_id}::uuid AND payment.offering_id=${input.paid_offering_id}::uuid`;
  const reserved = await reservePaymentLink(db,{
    workspace_id:input.workspace_id,contact_id:input.contact_id,offering_id:input.paid_offering_id,
    conversation_id:input.conversation_id,plan_code:input.plan_code,payment_link_url:input.payment_link_url,
    voice_checkout_package_id:voicePackage.id,
    idempotency_key:`retell-payment-link-v4:${input.workspace_id}:${input.call_id}:${input.paid_offering_id}:${revision?.count ?? 0}`,
  });

  if (current && current.id!==reserved.payment_id) {
    await db`INSERT INTO payment_intent_supersessions(payment_id,workspace_id,contact_id,conversation_id,
        original_offering_id,replacement_offering_id,source_turn_id,source_voice_selection_id,source_call_id,
        reason,replacement_payment_id)
      VALUES (${current.id}::uuid,${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id}::uuid,
        ${input.paid_offering_id}::uuid,${input.paid_offering_id}::uuid,NULL,NULL,${input.call_id}::uuid,
        'VOICE_CHECKOUT_REVISED',${reserved.payment_id}::uuid)`;
  }

  const bonuses = catalog.filter((entry) => orderedCodes.includes(entry.code))
    .sort((left,right)=>orderedCodes.indexOf(left.code)-orderedCodes.indexOf(right.code));
  return {payment_id:reserved.payment_id,status:reserved.status,url:reserved.url,package_id:voicePackage.id,
    bonus_offerings:bonuses.map((entry)=>({code:entry.code,displayName:entry.display_name}))};
}
