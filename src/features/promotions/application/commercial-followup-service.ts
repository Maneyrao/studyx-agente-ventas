import { loadOpenSupportHoldV1, lockSupportContactV1 } from '@/lib/repositories/contact-support-hold.repository';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';
import { laneOn } from '@/features/messaging/domain/whatsapp-system-lane';
import { isPilotConversationAllowed, quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';
import type { OwnedWhatsAppRoute } from '@/features/messaging/adapters/whatsapp-owned-outbound';
import type { WhatsAppSystemJob, WhatsAppSystemSettlement } from '@/features/messaging/ports/whatsapp-inbox-jobs';
import type { SystemSendResult } from '@/features/messaging/application/run-whatsapp-system-job';
import { lockPaymentSaleV1, readNegotiationPaymentStateV1 } from '@/features/payments/application/negotiation-payment-state';
import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { z } from 'zod';
import type { DbClient } from '@/lib/db/types';
import { jsonbParam } from '@/lib/db/json';
import type { ManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import {
  isCentralCargaBonusConfigured,
  loadCentralCargaBonusConfig,
} from '@/features/fulfillment/central-carga/config';
import { quietHoursDecisionV1 } from '@/shared/conversation/contact-quiet-hours';
import { isCentralCargaBonusEnabledForStoredContact } from '@/features/fulfillment/central-carga/bonus-contact-permission';
import {
  buildAuthorizedEgress,
  protectedFactsInContentV1,
  verifyAuthorizedEgress,
} from '@/features/orchestration/domain/egress-guard';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

async function defaultDatabase(): Promise<postgres.Sql> {
  const database = await import('@/lib/db/orchestrator');
  return database.sql;
}

const CommercialFollowupValueAngleSchema = z.enum([
  'progression',
  'practical_value',
  'career_possibilities',
  'confidence',
  'goal_alignment',
]);
const CommercialFollowupCtaSchema = z.enum([
  'advance',
  'explain_next_step',
  'resolve_doubt',
]);
const CommercialFollowupTreatmentSchema = z.enum(['tu', 'vos']);

export const CommercialFollowupNarrativeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('price_objection_checkin'),
    message: z.string().trim().min(1).max(900),
  }).strict(),
  z.object({
    kind: z.literal('promotion_review'),
    value_angle: CommercialFollowupValueAngleSchema,
    cta: CommercialFollowupCtaSchema,
    treatment: CommercialFollowupTreatmentSchema,
  }).strict(),
]);

type FollowupKind = 'price_objection_checkin' | 'promotion_review';
type PromotionAction =
  | { readonly type: 'schedule_price_objection_checkin'; readonly reason: 'price_objection' }
  | {
      readonly type: 'request_promotion_review';
      readonly reason: 'persistent_price_objection';
      readonly bonus_offering_code?: string;
    }
  | { readonly type: 'accept_promotion' };

export interface ScheduledCommercialFollowupV1 {
  readonly id: string;
  readonly kind: FollowupKind;
  readonly due_at: string;
}

export interface CommitCommercialActionResultV1 {
  readonly offer_id: string | null;
  readonly followup: ScheduledCommercialFollowupV1 | null;
}

interface PromotionRow {
  id: string;
  promotion_code: string;
  paid_offering_id: string;
  paid_offering_name: string;
  max_redemptions_per_contact: number;
}

async function activePromotion(
  db: DbClient,
  input: { workspace_id: string; paid_offering_code: string; channel?: 'text' | 'voice' },
): Promise<PromotionRow | null> {
  const rows = await db<PromotionRow[]>`
    SELECT p.id, p.promotion_code, p.paid_offering_id,
      paid.display_name AS paid_offering_name, p.max_redemptions_per_contact
    FROM promotions p
    JOIN offerings paid ON paid.id = p.paid_offering_id AND paid.workspace_id = p.workspace_id
    WHERE p.workspace_id = ${input.workspace_id}::uuid
      AND paid.code = ${input.paid_offering_code}
      AND p.active = true
      AND ${(input.channel ?? 'text')} = ANY(p.channels)
      AND (p.valid_from IS NULL OR p.valid_from <= now())
      AND (p.valid_until IS NULL OR p.valid_until > now())
      AND EXISTS (SELECT 1 FROM promotion_bonus_offerings b WHERE b.promotion_id = p.id)
    ORDER BY p.created_at DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

function dynamicPromotionCode(paidOfferingCode: string, bonusOfferingCode: string): string {
  const digest = createHash('sha256')
    .update(`${paidOfferingCode}\u0000${bonusOfferingCode}`)
    .digest('hex')
    .slice(0, 32);
  return `any_bonus_${digest}`;
}

async function selectedCoursePromotion(
  db: DbClient,
  input: {
    readonly workspace_id: string;
    readonly paid_offering_code: string;
    readonly bonus_offering_code: string;
    readonly channel?: 'text' | 'voice';
  },
): Promise<PromotionRow | null> {
  if (input.bonus_offering_code === input.paid_offering_code) return null;
  const offerings = await db<Array<{
    paid_offering_id: string;
    paid_offering_name: string;
    bonus_offering_id: string;
  }>>`
    SELECT paid.id AS paid_offering_id, paid.display_name AS paid_offering_name,
      bonus.id AS bonus_offering_id
    FROM offerings paid
    JOIN offerings bonus ON bonus.workspace_id = paid.workspace_id
    WHERE paid.workspace_id = ${input.workspace_id}::uuid
      AND paid.code = ${input.paid_offering_code}
      AND paid.status = 'active'
      AND bonus.code = ${input.bonus_offering_code}
      AND bonus.status = 'active'
      AND bonus.id <> paid.id
    LIMIT 1
  `;
  const offering = offerings[0];
  if (!offering) return null;
  const promotionCode = dynamicPromotionCode(
    input.paid_offering_code,
    input.bonus_offering_code,
  );
  const promotions = await db<Array<{ id: string }>>`
    INSERT INTO promotions (
      workspace_id, promotion_code, paid_offering_id, channels, active
    ) VALUES (
      ${input.workspace_id}::uuid, ${promotionCode}, ${offering.paid_offering_id}::uuid,
      ARRAY['text']::text[], true
    )
    ON CONFLICT (workspace_id, promotion_code) DO UPDATE SET
      active = true,
      channels = ARRAY['text']::text[],
      paid_offering_id = EXCLUDED.paid_offering_id,
      updated_at = now()
    RETURNING id
  `;
  const promotion = promotions[0];
  if (!promotion) return null;
  await db`
    INSERT INTO promotion_bonus_offerings (
      promotion_id, workspace_id, offering_id, position
    ) VALUES (
      ${promotion.id}::uuid, ${input.workspace_id}::uuid,
      ${offering.bonus_offering_id}::uuid, 1
    )
    ON CONFLICT (promotion_id, offering_id) DO NOTHING
  `;
  return {
    id: promotion.id,
    promotion_code: promotionCode,
    paid_offering_id: offering.paid_offering_id,
    paid_offering_name: offering.paid_offering_name,
    max_redemptions_per_contact: 1,
  };
}

export async function commitCommercialActionV1(
  db: DbClient,
  input: {
    readonly workspace_id: string;
    readonly contact_id: string;
    readonly conversation_id: string;
    readonly paid_offering_code: string;
    readonly source_turn_id: string;
    readonly source_outbound_message_id: string;
    readonly action: PromotionAction;
    readonly now?: Date;
  },
): Promise<CommitCommercialActionResultV1> {
  const begin = (db as DbClient & { begin?: <T>(work: (tx: DbClient) => Promise<T>) => Promise<T> }).begin;
  if (typeof begin === 'function') return await begin.call(db, tx => commitCommercialActionV1(tx, input)) as CommitCommercialActionResultV1;
  await lockSupportContactV1(db, input.contact_id);
  if (await loadOpenSupportHoldV1(db, input.contact_id)) return { offer_id: null, followup: null };
  if (!await isCentralCargaBonusEnabledForStoredContact(
    loadCentralCargaBonusConfig(),
    { contactId: input.contact_id, workspaceId: input.workspace_id }, db,
  )) return { offer_id: null, followup: null };
  if (input.action.type === 'accept_promotion') {
    const accepted = await db<Array<{ id: string }>>`
      UPDATE promotion_offers offer
      SET status = 'accepted', accepted_at = COALESCE(offer.accepted_at, now())
      FROM promotions promotion, offerings paid
      WHERE offer.workspace_id = ${input.workspace_id}::uuid
        AND offer.contact_id = ${input.contact_id}::uuid
        AND offer.conversation_id = ${input.conversation_id}::uuid
        AND promotion.id = offer.promotion_id
        AND promotion.workspace_id = offer.workspace_id
        AND promotion.active = true
        AND 'text' = ANY(promotion.channels)
        AND (promotion.valid_from IS NULL OR promotion.valid_from <= now())
        AND (promotion.valid_until IS NULL OR promotion.valid_until > now())
        AND paid.id = offer.paid_offering_id
        AND paid.workspace_id = offer.workspace_id
        AND paid.code = ${input.paid_offering_code}
        AND offer.status IN ('offered','accepted')
        AND offer.bonus_snapshot_sealed_at IS NOT NULL
        AND (offer.expires_at IS NULL OR offer.expires_at > now())
        AND (SELECT count(*) FROM promotion_offer_bonus_offerings snapshot
          WHERE snapshot.offer_id = offer.id) BETWEEN 1 AND 3
      RETURNING offer.id
    `;
    return { offer_id: accepted[0]?.id ?? null, followup: null };
  }

  if (input.action.type === 'request_promotion_review') {
    const accepted = await db<Array<{ id: string }>>`
      SELECT offer.id
      FROM promotion_offers offer
      JOIN offerings paid ON paid.id = offer.paid_offering_id
      WHERE offer.workspace_id = ${input.workspace_id}::uuid
        AND offer.contact_id = ${input.contact_id}::uuid
        AND offer.conversation_id = ${input.conversation_id}::uuid
        AND paid.workspace_id = offer.workspace_id
        AND paid.code = ${input.paid_offering_code}
        AND offer.status = 'accepted'
        AND offer.payment_id IS NULL
        AND offer.bonus_snapshot_sealed_at IS NOT NULL
        AND (offer.expires_at IS NULL OR offer.expires_at > now())
        AND (SELECT count(*) FROM promotion_offer_bonus_offerings snapshot
          WHERE snapshot.offer_id = offer.id) BETWEEN 1 AND 3
      ORDER BY offer.accepted_at DESC NULLS LAST, offer.created_at DESC
      LIMIT 1
    `;
    if (accepted[0]) return { offer_id: accepted[0].id, followup: null };
  }

  const promotion = input.action.type === 'request_promotion_review'
    && input.action.bonus_offering_code
    ? await selectedCoursePromotion(db, {
        workspace_id: input.workspace_id,
        paid_offering_code: input.paid_offering_code,
        bonus_offering_code: input.action.bonus_offering_code,
        channel: 'text',
      })
    : await activePromotion(db, input);
  if (!promotion) return { offer_id: null, followup: null };

  const kind: FollowupKind = input.action.type === 'request_promotion_review'
    ? 'promotion_review'
    : 'price_objection_checkin';
  const offerStatus = kind === 'promotion_review' ? 'pending_review' : 'cancelled';
  const cancelReason = kind === 'promotion_review' ? null : 'CHECKIN_ONLY';
  const source = await db<Array<{ id: string; conversation_seq: number; version: number | null }>>`
    SELECT final_outbound.id, final_outbound.conversation_seq, state.version
    FROM messages requested_outbound
    JOIN LATERAL (
      SELECT sibling.id, sibling.conversation_seq
      FROM messages sibling
      WHERE sibling.conversation_id = requested_outbound.conversation_id
        AND sibling.direction = 'outbound'
        AND sibling.in_reply_to = requested_outbound.in_reply_to
      ORDER BY sibling.conversation_seq DESC, sibling.created_at DESC, sibling.id DESC
      LIMIT 1
    ) final_outbound ON true
    LEFT JOIN conversation_sales_context_states_v1 state
      ON state.workspace_id = ${input.workspace_id}::uuid
     AND state.conversation_id = ${input.conversation_id}::uuid
    WHERE requested_outbound.id = ${input.source_outbound_message_id}::uuid
      AND requested_outbound.conversation_id = ${input.conversation_id}::uuid
      AND requested_outbound.direction = 'outbound'
      AND requested_outbound.in_reply_to = ${input.source_turn_id}::uuid
    LIMIT 1
  `;
  if (!source[0]) return { offer_id: null, followup: null };

  const idempotencyKey = `course-bonus:${input.source_turn_id}:${kind}`;
  const existing = await db<Array<{ offer_id: string; id: string; kind: FollowupKind; due_at: Date }>>`
    SELECT offer_id, id, kind, due_at
    FROM course_bonus_followups
    WHERE idempotency_key = ${idempotencyKey}
    LIMIT 1
  `;
  if (existing[0]) return {
    offer_id: existing[0].offer_id,
    followup: { id: existing[0].id, kind: existing[0].kind, due_at: existing[0].due_at.toISOString() },
  };

  let offer: { id: string } | undefined;
  if (kind === 'promotion_review') {
    await db`
      UPDATE promotion_offers prior
      SET status = 'cancelled', cancel_reason = 'REPLACED_BY_NEW_REVIEW'
      WHERE prior.workspace_id = ${input.workspace_id}::uuid
        AND prior.contact_id = ${input.contact_id}::uuid
        AND prior.conversation_id = ${input.conversation_id}::uuid
        AND prior.paid_offering_id = ${promotion.paid_offering_id}::uuid
        AND prior.promotion_id <> ${promotion.id}::uuid
        AND prior.payment_id IS NULL
        AND prior.status IN ('pending_review','offered','accepted')
    `;
    const inserted = await db<Array<{ id: string }>>`
      INSERT INTO promotion_offers (
        workspace_id, contact_id, conversation_id, promotion_id, paid_offering_id,
        status, source_turn_id, source_conversation_version, source_state_version, expires_at
      ) VALUES (
        ${input.workspace_id}::uuid, ${input.contact_id}::uuid, ${input.conversation_id}::uuid,
        ${promotion.id}::uuid, ${promotion.paid_offering_id}::uuid, ${offerStatus},
        ${input.source_turn_id}::uuid, ${source[0].conversation_seq}, ${source[0].version},
        ${(input.now ?? new Date()).toISOString()}::timestamptz + interval '48 hours'
      )
      ON CONFLICT (conversation_id, promotion_id)
        WHERE status IN ('pending_review','offered','accepted')
      DO UPDATE SET updated_at = promotion_offers.updated_at
      RETURNING id
    `;
    offer = inserted[0];
    if (offer && input.action.type === 'request_promotion_review'
      && input.action.bonus_offering_code) {
      const snapshots = await db<Array<{ id: string }>>`
        INSERT INTO promotion_offer_bonus_offerings (
          offer_id, promotion_id, offering_id, promotion_code_snapshot,
          offering_code_snapshot, offering_display_name_snapshot, position
        )
        SELECT ${offer.id}::uuid, promotion.id, bonus.id, promotion.promotion_code,
          bonus.code, bonus.display_name, 1
        FROM promotions promotion
        JOIN offerings bonus ON bonus.workspace_id = promotion.workspace_id
        WHERE promotion.id = ${promotion.id}::uuid
          AND bonus.code = ${input.action.bonus_offering_code}
          AND bonus.status = 'active'
          AND bonus.id <> promotion.paid_offering_id
        ON CONFLICT DO NOTHING
        RETURNING id
      `;
      if (snapshots.length !== 1) return { offer_id: null, followup: null };
      await db`
        UPDATE promotion_offers SET bonus_snapshot_sealed_at = now()
        WHERE id = ${offer.id}::uuid AND bonus_snapshot_sealed_at IS NULL
      `;
    }
  } else {
    const inserted = await db<Array<{ id: string }>>`
      INSERT INTO promotion_offers (
        workspace_id, contact_id, conversation_id, promotion_id, paid_offering_id,
        status, source_turn_id, source_conversation_version, source_state_version,
        cancel_reason, expires_at
      ) VALUES (
        ${input.workspace_id}::uuid, ${input.contact_id}::uuid, ${input.conversation_id}::uuid,
        ${promotion.id}::uuid, ${promotion.paid_offering_id}::uuid, ${offerStatus},
        ${input.source_turn_id}::uuid, ${source[0].conversation_seq}, ${source[0].version},
        ${cancelReason}, ${(input.now ?? new Date()).toISOString()}::timestamptz + interval '24 hours'
      ) RETURNING id
    `;
    offer = inserted[0];
  }
  if (!offer) return { offer_id: null, followup: null };

  const dueAt = new Date((input.now ?? new Date()).getTime()
    + (kind === 'promotion_review' ? 60_000 : 10 * 60_000));
  const rows = await db<Array<{ id: string; kind: FollowupKind; due_at: Date }>>`
    INSERT INTO course_bonus_followups (
      offer_id, kind, due_at, idempotency_key, expected_conversation_seq,
      source_outbound_message_id
    ) VALUES (
      ${offer.id}::uuid, ${kind}, ${dueAt.toISOString()}::timestamptz, ${idempotencyKey},
      ${source[0].conversation_seq}, ${source[0].id}::uuid
    )
    ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = course_bonus_followups.updated_at
    RETURNING id, kind, due_at
  `;
  return {
    offer_id: offer.id,
    followup: rows[0] ? {
      id: rows[0].id,
      kind: rows[0].kind,
      due_at: rows[0].due_at.toISOString(),
    } : null,
  };
}

export class CourseChangeBlockedByPaymentError extends Error {
  constructor() { super('COURSE_CHANGE_BLOCKED_BY_PAYMENT'); }
}

/** Retires only model-owned open packages whose paid course was explicitly
 * replaced by another canonical course. This is not text interpretation: the
 * caller supplies the committed select_course result from Agent A. */
export async function cancelOpenCourseBonusOffersForCourseChangeV1(
  db: DbClient,
  input: {
    readonly workspace_id: string;
    readonly contact_id: string;
    readonly conversation_id: string;
    readonly selected_offering_code: string;
    readonly source_turn_id?: string;
    readonly source_voice_selection_id?: string;
  },
): Promise<number> {
  const begin=(db as DbClient & {begin?: <T>(fn:(tx:DbClient)=>Promise<T>)=>Promise<T>}).begin;
  if(typeof begin==='function') return await begin.call(db,(tx)=>cancelOpenCourseBonusOffersForCourseChangeV1(tx,input)) as number;
  await db`SELECT conversation_id FROM conversation_sales_context_states_v1
    WHERE workspace_id=${input.workspace_id}::uuid AND contact_id=${input.contact_id}::uuid
      AND conversation_id=${input.conversation_id}::uuid FOR UPDATE`;
  // Lock order: sale lock K (per distinct offering, sorted) BEFORE any payment row lock.
  type Candidate={id:string;offering_id:string;replacement_id:string;source_conversation_id:string};
  const selectCandidates=()=>db<Candidate[]>`
    SELECT p.id,p.offering_id,replacement.id AS replacement_id,p.source_conversation_id FROM payments p
    JOIN offerings replacement ON replacement.workspace_id=p.workspace_id AND replacement.code=${input.selected_offering_code}
    WHERE p.workspace_id=${input.workspace_id}::uuid AND p.contact_id=${input.contact_id}::uuid
      AND sale_family_root_v1(p.workspace_id,p.contact_id,p.source_conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id}::uuid) AND p.offering_id<>replacement.id
      AND p.status NOT IN ('paid','refunded','failed','expired')
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=p.id)
    ORDER BY p.id`;
  const locked=new Set<string>();
  const lockSales=async (rows:Candidate[])=>{
    for(const offeringId of [...new Set(rows.map(payment=>payment.offering_id))].sort()) {
      if(locked.has(offeringId)) continue;
      await lockPaymentSaleV1(db,{workspace_id:input.workspace_id,contact_id:input.contact_id,
        conversation_id:input.conversation_id,offering_id:offeringId});
      locked.add(offeringId);
    }
  };
  await lockSales(await selectCandidates());
  // A webhook may land between the first read and the lock: decide on a fresh read taken under K.
  const candidates=await selectCandidates();
  await lockSales(candidates);
  // A processing, paid, reconciling or uncertain lineage keeps its course: reject, never skip silently.
  const unpaid=[];
  for(const payment of candidates) {
    const state=await readNegotiationPaymentStateV1(db,{workspace_id:input.workspace_id,contact_id:input.contact_id,
      conversation_id:payment.source_conversation_id,offering_id:payment.offering_id},true);
    if(state.in_flight) throw new CourseChangeBlockedByPaymentError();
    unpaid.push(payment);
  }
  if(input.source_turn_id && input.source_voice_selection_id) throw new Error('COURSE_CHANGE_SOURCE_AMBIGUOUS');
  if(input.source_voice_selection_id) {
    const [evidence]=await db`SELECT e.id FROM voice_course_selections e
      JOIN conversation_sales_context_states_v1 s ON s.workspace_id=e.workspace_id
        AND s.contact_id=e.contact_id AND s.conversation_id=e.conversation_id
      WHERE e.id=${input.source_voice_selection_id}::uuid AND e.workspace_id=${input.workspace_id}::uuid
        AND e.contact_id=${input.contact_id}::uuid AND e.conversation_id=${input.conversation_id}::uuid
        AND e.selected_offering_code=${input.selected_offering_code} AND e.expected_state_version=s.version
        AND e.previous_offering_code IS NOT DISTINCT FROM s.selected_offering_code`;
    if(!evidence) throw new Error('COURSE_CHANGE_VOICE_EVIDENCE_MISMATCH');
  }
  if(unpaid.length && !input.source_turn_id && !input.source_voice_selection_id) throw new Error('COURSE_CHANGE_SOURCE_TURN_REQUIRED');
  for(const payment of unpaid) await db`INSERT INTO payment_intent_supersessions(
    payment_id,workspace_id,contact_id,conversation_id,original_offering_id,replacement_offering_id,source_turn_id,source_voice_selection_id)
    VALUES (${payment.id}::uuid,${input.workspace_id}::uuid,${input.contact_id}::uuid,${payment.source_conversation_id}::uuid,
      ${payment.offering_id}::uuid,${payment.replacement_id}::uuid,${input.source_turn_id ?? null}::uuid,${input.source_voice_selection_id ?? null}::uuid)
    ON CONFLICT(payment_id) DO NOTHING`;
  const sourceId=input.source_turn_id ?? input.source_voice_selection_id;
  if(sourceId) await db`SELECT append_audit_event_atomic(
      'orchestrator','promotion.path.superseded','promotion_offer',offer.id,
      ${jsonbParam(db,{source_turn_id:input.source_turn_id,source_voice_selection_id:input.source_voice_selection_id,replacement_offering_code:input.selected_offering_code})}
        || jsonb_build_object('promotion_cycle_id',offer.promotion_cycle_id,'offer_version',offer.offer_version),
      'promotion-path:' || offer.id::text || ':' || ${sourceId},NULL::uuid,NULL::uuid,NULL::uuid)
    FROM promotion_offers offer JOIN offerings paid ON paid.id=offer.paid_offering_id
    WHERE offer.workspace_id=${input.workspace_id}::uuid AND offer.contact_id=${input.contact_id}::uuid
      AND sale_family_root_v1(offer.workspace_id,offer.contact_id,offer.conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id}::uuid) AND offer.package_mode='direct'
      AND offer.status IN ('accepted','attached') AND paid.code<>${input.selected_offering_code}`;
  const cancelled = await db<Array<{ id: string }>>`
    UPDATE promotion_offers offer
    SET status = 'cancelled', cancel_reason = 'CUSTOMER_CHANGED_COURSE'
    FROM offerings paid
    WHERE offer.workspace_id = ${input.workspace_id}::uuid
      AND offer.contact_id = ${input.contact_id}::uuid
      AND sale_family_root_v1(offer.workspace_id,offer.contact_id,offer.conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id}::uuid)
      AND (
        (offer.status IN ('pending_review','offered','accepted')
          AND NOT (offer.package_mode = 'direct' AND offer.status IN ('accepted','attached'))
          AND offer.payment_id IS NULL)
        -- Owner 2026-11-10 (Fotografía → Plomería): a package whose checkout
        -- was just superseded by this course change closes with it. An
        -- accepted package without a checkout still survives a detour.
        OR offer.status IN ('accepted','attached') AND EXISTS (SELECT 1 FROM payment_intent_supersessions s
          JOIN payments superseded ON superseded.id = s.payment_id
          WHERE s.payment_id = offer.payment_id AND s.reason = 'COURSE_CHANGED'
            -- A late-paid superseded checkout stays for reconciliation, never cancelled.
            AND superseded.status NOT IN ('paid','refunded')))
      AND paid.id = offer.paid_offering_id
      AND paid.workspace_id = offer.workspace_id
      AND paid.code <> ${input.selected_offering_code}
    RETURNING offer.id
  `;
  // The conversation no longer has an active promotion for the old course.
  await db`UPDATE conversation_promotion_context_v1
    SET interest_offering_code = NULL, source_turn_id = NULL, updated_at = now()
    WHERE workspace_id = ${input.workspace_id}::uuid AND conversation_id = ${input.conversation_id}::uuid
      AND contact_id = ${input.contact_id}::uuid
      AND interest_offering_code IS DISTINCT FROM ${input.selected_offering_code}
      AND interest_offering_code IS NOT NULL`;
  if (cancelled.length === 0) return 0;
  await db`
    UPDATE course_bonus_followups followup
    SET status = 'cancelled', terminal_reason = 'CUSTOMER_CHANGED_COURSE'
    FROM promotion_offers offer
    WHERE followup.offer_id = offer.id
      AND offer.workspace_id = ${input.workspace_id}::uuid
      AND offer.contact_id = ${input.contact_id}::uuid
      AND sale_family_root_v1(offer.workspace_id,offer.contact_id,offer.conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(${input.workspace_id}::uuid,${input.contact_id}::uuid,${input.conversation_id}::uuid)
      AND offer.cancel_reason = 'CUSTOMER_CHANGED_COURSE'
      AND followup.status = 'pending'
  `;
  return cancelled.length;
}

interface FollowupSource {
  id: string;
  offer_id: string;
  kind: FollowupKind;
  status: string;
  claim_token: string | null;
  attempt_count: number;
  max_attempts: number;
  due_at: Date;
  expected_conversation_seq: number | null;
  source_outbound_message_id: string | null;
  workspace_id: string;
  contact_id: string;
  conversation_id: string;
  promotion_id: string;
  offer_status: string;
  expires_at: Date | null;
  bonus_snapshot_sealed_at: Date | null;
  paid_offering_id: string;
  paid_offering_code: string;
  paid_offering_name: string;
  promotion_code: string;
  promotion_active: boolean;
  valid_from: Date | null;
  valid_until: Date | null;
  channels: string[];
  max_redemptions_per_contact: number;
  contact_status: string;
  consent_status: string | null;
  deleted_at: Date | null;
  selected_offering_code: string | null;
  promotion_interest_offering_code: string | null;
  botpress_conversation_id: string;
  route_current: boolean;
  whatsapp_narrative: unknown;
  route_owner: string;
  academy_name: string;
  customer_name: string | null;
  contact_phone: string;
  workspace_timezone: string;
  reply_window_expires_at: Date | null;
}

async function followupSource(db: DbClient, id: string): Promise<FollowupSource | null> {
  await quarantinePilotEffectQueue(db,'followup');
  const rows = await db<FollowupSource[]>`
    SELECT f.id, f.offer_id, f.kind, f.status, f.claim_token, f.attempt_count, f.whatsapp_narrative,
      studyx_private.followup_route_current(po.conversation_id,f.whatsapp_route) AS route_current,
      COALESCE(f.whatsapp_route->>'owner','legacy') AS route_owner,
      f.max_attempts, f.due_at, f.expected_conversation_seq, f.source_outbound_message_id,
      po.workspace_id, po.contact_id, po.conversation_id, po.promotion_id,
      po.status AS offer_status, po.expires_at, po.bonus_snapshot_sealed_at,
      po.paid_offering_id,
      paid.code AS paid_offering_code, paid.display_name AS paid_offering_name,
      p.promotion_code, p.active AS promotion_active, p.valid_from, p.valid_until,
      p.channels, p.max_redemptions_per_contact,
      c.status AS contact_status, permission.consent_status, c.deleted_at,
      state.selected_offering_code,
      promotion_context.interest_offering_code AS promotion_interest_offering_code,
      COALESCE((SELECT si.sender_id FROM studyx_private.whatsapp_scoped_identities si JOIN studyx_private.whatsapp_routes r USING(workspace_id,waba_id,phone_number_id) WHERE si.canonical_thread_id=thread.id AND si.contact_id=c.id AND r.owner='meta'),thread.metadata->>'botpress_conversation_id') AS botpress_conversation_id,
      w.display_name AS academy_name, c.name AS customer_name,
      c.phone AS contact_phone, w.timezone AS workspace_timezone, permission.reply_window_expires_at
    FROM course_bonus_followups f
    JOIN promotion_offers po ON po.id = f.offer_id
    JOIN promotions p ON p.id = po.promotion_id
    JOIN offerings paid ON paid.id = po.paid_offering_id
    JOIN workspaces w ON w.id = po.workspace_id
    JOIN contacts c ON c.id = po.contact_id
    JOIN conversations conversation ON conversation.id = po.conversation_id
    JOIN channel_threads thread ON thread.id = conversation.channel_thread_id
    LEFT JOIN contact_channel_permissions permission
      ON permission.contact_id = c.id AND permission.channel = conversation.channel
    LEFT JOIN conversation_sales_context_states_v1 state
      ON state.workspace_id = po.workspace_id AND state.conversation_id = po.conversation_id
    LEFT JOIN conversation_promotion_context_v1 promotion_context
      ON promotion_context.workspace_id = po.workspace_id
     AND promotion_context.conversation_id = po.conversation_id
     AND promotion_context.contact_id = po.contact_id
    WHERE f.pilot_quarantined_at IS NULL AND f.id = ${id}::uuid
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function cancellationReason(db: DbClient, source: FollowupSource): Promise<string | null> {
  if (!await isCentralCargaBonusEnabledForStoredContact(
    loadCentralCargaBonusConfig(),
    { contactId: source.contact_id, workspaceId: source.workspace_id }, db,
  )) return 'COURSE_BONUS_DISABLED';
  const now = Date.now();
  if (!source.promotion_active
    || (source.valid_from && source.valid_from.getTime() > now)
    || (source.valid_until && source.valid_until.getTime() <= now)
    || !source.channels.includes('text')) return 'PROMOTION_INACTIVE';
  if (source.contact_status === 'inactivo' || source.deleted_at || source.consent_status === 'revoked') {
    return 'CONTACT_NOT_ELIGIBLE';
  }
  const currentInterest = source.promotion_interest_offering_code ?? source.selected_offering_code;
  if (currentInterest !== source.paid_offering_code) return 'COURSE_CHANGED';
  if (source.expires_at && source.expires_at.getTime() <= now) return 'OFFER_EXPIRED';
  if (source.kind === 'promotion_review' && source.offer_status !== 'pending_review') return 'OFFER_NOT_PENDING';
  if (source.kind === 'price_objection_checkin' && source.offer_status !== 'cancelled') return 'CHECKIN_INVALID';
  const facts = await db<Array<{
    latest_seq: number;
    newer_inbound: boolean;
    paid: boolean;
    redeemed: number;
    support_hold: boolean;
  }>>`
    SELECT
      COALESCE((SELECT max(conversation_seq) FROM messages WHERE conversation_id = ${source.conversation_id}::uuid), 0)::bigint AS latest_seq,
      EXISTS(
        SELECT 1
        FROM messages newer
        JOIN messages source_message ON source_message.id = ${source.source_outbound_message_id}::uuid
        WHERE newer.conversation_id = ${source.conversation_id}::uuid
          AND newer.direction = 'inbound'
          AND (newer.created_at, newer.id) > (source_message.created_at, source_message.id)
      ) AS newer_inbound,
      EXISTS(SELECT 1 FROM payments WHERE workspace_id = ${source.workspace_id}::uuid
        AND contact_id = ${source.contact_id}::uuid AND offering_id = ${source.paid_offering_id}::uuid
        AND status IN ('paid','refunded')) AS paid,
      (SELECT count(*)::integer FROM promotion_offers prior
        WHERE prior.promotion_id = ${source.promotion_id}::uuid
          AND prior.contact_id = ${source.contact_id}::uuid
          AND prior.status IN ('attached')) AS redeemed,
      EXISTS(SELECT 1 FROM contact_support_holds h WHERE h.contact_id = ${source.contact_id}::uuid AND h.status = 'open') AS support_hold
  `;
  const fact = facts[0];
  if (!fact) return 'FOLLOWUP_CONTEXT_MISSING';
  // A student with an open problem gets no commercial follow-up or price check-in (owner rule 2026-12-15).
  if (fact.support_hold) return 'SUPPORT_HOLD_OPEN';
  if (fact.newer_inbound || (source.expected_conversation_seq !== null
    && Number(fact.latest_seq) > source.expected_conversation_seq)) {
    return 'NEWER_CONVERSATION_ACTIVITY';
  }
  if (fact.paid) return 'PURCHASE_ALREADY_RECORDED';
  if (Number(fact.redeemed) >= source.max_redemptions_per_contact) return 'REDEMPTION_LIMIT_REACHED';
  return null;
}

export async function claimCommercialFollowupV1(
  id: string,
  botpressConversationId: string,
  providerEventId: string,
  deps: { readonly db?: postgres.Sql; readonly consumer?: 'meta' | 'botpress'; readonly now?: () => Date } = {},
) {
  const db = deps.db ?? await defaultDatabase();
  return db.begin(async (tx) => {
    const source = await followupSource(tx, id);
    if(source?.route_owner==='meta' && !await isPilotConversationAllowed(tx,{workspaceId:source.workspace_id,contactId:source.contact_id,conversationId:source.conversation_id},source.botpress_conversation_id,'followup')) return {claimed:false as const};
    if (!source || !source.route_current || !(deps.consumer === 'meta' ? source.route_owner === 'meta' : ['legacy','botpress'].includes(source.route_owner)) || source.botpress_conversation_id !== botpressConversationId) return { claimed: false as const };
    if (source.route_owner === 'meta' && process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return { claimed: false as const };
    // System-initiated: only 09:00-21:00 contact-local time, never past the reply window.
    const quiet = quietHoursDecisionV1({
      phoneE164: source.contact_phone, workspaceTimezone: source.workspace_timezone,
      now: (deps.now ?? (() => new Date()))(),
    });
    const quietWindowClosed = !quiet.allowed && source.reply_window_expires_at !== null
      && quiet.nextOpenAt >= source.reply_window_expires_at;
    const reason = await cancellationReason(tx, source) ?? (quietWindowClosed ? 'QUIET_HOURS_WINDOW_CLOSED' : null);
    if (reason) {
      await tx`
        UPDATE course_bonus_followups SET status = 'cancelled', terminal_reason = ${reason},
          claim_token = NULL, claimed_by = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status IN ('pending','processing')
      `;
      if (source.kind === 'promotion_review') await tx`
        UPDATE promotion_offers SET status = 'cancelled', cancel_reason = ${reason}
        WHERE id = ${source.offer_id}::uuid AND status = 'pending_review'
      `;
      return { claimed: false as const };
    }
    if (!quiet.allowed) {
      await tx`
        UPDATE course_bonus_followups SET due_at = ${quiet.nextOpenAt.toISOString()}::timestamptz, status = 'pending',
          claim_token = NULL, claimed_by = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND due_at <= now()
          AND (status = 'pending' OR (status = 'processing' AND lease_until <= now()))
      `;
      return { claimed: false as const };
    }
    const token = randomUUID();
    const rows = await tx<Array<{ id: string }>>`
      UPDATE course_bonus_followups SET status = 'processing', claim_token = ${token}::uuid,
        claimed_by = ${deps.consumer === 'meta' ? 'meta-commercial-followup' : 'botpress-commercial-followup'}, lease_until = now() + interval '120 seconds',
        attempt_count = attempt_count + 1, provider_event_id = COALESCE(provider_event_id, ${providerEventId})
      WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND due_at <= now() AND attempt_count < max_attempts
        AND (status = 'pending' OR (status = 'processing' AND lease_until <= now()))
      RETURNING id
    `;
    if (!rows[0]) return { claimed: false as const };
    if (source.kind === 'promotion_review' && !source.bonus_snapshot_sealed_at) {
      await tx`
        INSERT INTO promotion_offer_bonus_offerings (
          offer_id, promotion_id, offering_id, promotion_code_snapshot,
          offering_code_snapshot, offering_display_name_snapshot, position
        )
        SELECT ${source.offer_id}::uuid, promotion.id, offering.id, promotion.promotion_code,
          offering.code, offering.display_name, bonus.position
        FROM promotions promotion
        JOIN promotion_bonus_offerings bonus ON bonus.promotion_id = promotion.id
        JOIN offerings offering ON offering.id = bonus.offering_id
        WHERE promotion.id = ${source.promotion_id}::uuid
        ORDER BY bonus.position
        ON CONFLICT DO NOTHING
      `;
      await tx`
        UPDATE promotion_offers SET bonus_snapshot_sealed_at = now()
        WHERE id = ${source.offer_id}::uuid AND bonus_snapshot_sealed_at IS NULL
      `;
    }
    const bonuses = source.kind === 'promotion_review'
      ? await tx<Array<{ code: string; display_name: string; position: number }>>`
          SELECT offering_code_snapshot AS code, offering_display_name_snapshot AS display_name, position
          FROM promotion_offer_bonus_offerings
          WHERE offer_id = ${source.offer_id}::uuid
          ORDER BY position
        `
      : [];
    if (source.kind === 'promotion_review' && (bonuses.length < 1 || bonuses.length > 3)) {
      await tx`
        UPDATE course_bonus_followups SET status = 'cancelled', terminal_reason = 'PROMOTION_SNAPSHOT_INVALID',
          claim_token = NULL, claimed_by = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing' AND claim_token = ${token}::uuid
      `;
      await tx`
        UPDATE promotion_offers SET status = 'cancelled', cancel_reason = 'PROMOTION_SNAPSHOT_INVALID'
        WHERE id = ${source.offer_id}::uuid AND status = 'pending_review'
      `;
      return { claimed: false as const };
    }
    const history = await tx<Array<{ direction: string; content: string }>>`
      SELECT direction, content FROM messages
      WHERE conversation_id = ${source.conversation_id}::uuid
      ORDER BY created_at DESC, id DESC LIMIT 8
    `;
    const memories = await tx<Array<{ text: string }>>`
      SELECT memory.value_normalized AS text
      FROM selected_memories memory
      JOIN conversation_sales_context_states_v1 origin
        ON origin.conversation_id = memory.conversation_id
       AND origin.contact_id = memory.contact_id
       AND origin.workspace_id = ${source.workspace_id}::uuid
      WHERE memory.contact_id = ${source.contact_id}::uuid
        AND memory.status = 'active'
        AND memory.memory_type IN ('study_goal','study_context','timeline')
        AND memory.valid_from <= now()
        AND (memory.valid_until IS NULL OR memory.valid_until > now())
      ORDER BY memory.updated_at DESC LIMIT 1
    `;
    return {
      claimed: true as const,
      claim_token: token,
      kind: source.kind,
      academy_name: source.academy_name,
      customer_first_name: source.customer_name?.trim().split(/\s+/u)[0] ?? '',
      paid_offering_name: source.paid_offering_name,
      bonus_offerings: bonuses,
      customer_goal: memories[0]?.text ?? null,
      history: history.reverse().map(turn => ({ ...turn, content: redactModelSecrets(turn.content) })),
    };
  });
}

export type CommercialFollowupContentResult = { ok: true } | {
  ok: false;
  reason:
    | 'PROMOTION_URL_NOT_ALLOWED'
    | 'PROMOTION_PRICE_CHANGED'
    | 'PROMOTION_FAKE_APPROVAL'
    | 'PROMOTION_BONUS_NOT_NAMED'
    | 'PROMOTION_UNAUTHORIZED_COURSE'
    | 'PROMOTION_PREMATURE_DISCLOSURE';
};

export type PreparedCommercialFollowupMessageV1 = { ok: true; message: string } | {
  ok: false;
  reason:
    | Exclude<CommercialFollowupContentResult, { ok: true }>['reason']
    | 'PROMOTION_NARRATIVE_SHAPE_INVALID';
};

export function validateCommercialFollowupNarrativeV1(
  source: {
    readonly kind: FollowupKind;
    readonly paid_offering_name: string;
    readonly bonus_offerings: ReadonlyArray<{ display_name: string }>;
    readonly all_offering_names: readonly string[];
  },
  message: string,
): CommercialFollowupContentResult {
  if (/https?:\/\/|www\./iu.test(message)) return { ok: false, reason: 'PROMOTION_URL_NOT_ALLOWED' };
  const pricePolicyText = message.replace(
    /\b(?:no hay|sin|ning[uú]n|ninguna)\s+(?:descuento|rebaja)\b/giu,
    '',
  );
  if (/\b(?:descuento|rebaja|bajar(?:te)? el precio|precio (?:más |mas )?bajo|por menos|te cobro menos|precio (?:especial|promocional|reducido)|tarifa (?:especial|promocional|reducida)|(?:a|por) (?:la )?mitad(?: del precio)?|(?:mitad|tercio|cuarto) del precio|dos por uno)\b/iu.test(pricePolicyText)) {
    return { ok: false, reason: 'PROMOTION_PRICE_CHANGED' };
  }
  if (/\b(?:lucas|supervisor(?:a)?|gerencia|director(?:a)?|jef[ea])\b.{0,45}\b(?:autoriz|aprob|permit)/iu.test(message)
    || /\b(?:autoriz|aprob|permit)\w*\b.{0,45}\b(?:lucas|supervisor(?:a)?|gerencia|director(?:a)?|jef[ea])\b/iu.test(message)) {
    return { ok: false, reason: 'PROMOTION_FAKE_APPROVAL' };
  }
  const normalized = message.toLocaleLowerCase('es');
  const courseNames = [
    source.paid_offering_name,
    ...source.bonus_offerings.map((bonus) => bonus.display_name),
  ].map((name) => name.toLocaleLowerCase('es'));
  const paidOfferingPattern = source.paid_offering_name.toLocaleLowerCase('es')
    .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    .replace(/\s+/gu, '\\s+');
  const principalMadeFree = new RegExp(
    `(?:${paidOfferingPattern}\\s*[,;:]?\\s+(?:(?:no\\s+se\\s+cobra\\b|(?:est[aá]\\s+)?sin\\s+cargo\\b)|(?:(?:(?:te|lo|la)\\s+)?(?:(?:es|ser[aá]|queda|quedar[ií]a|sale|saldr[ií]a|resulta|tienes|ten[eé]s|tenes|tendr[ií]as?|va a ser|tambi[eé]n)\\s+)?(?:totalmente\\s+)?(?:gratis|sin costo|bonificad[oa])\\b|(?:te\\s+)?(?:lo\\s+)?(?:regal|bonific)\\w*\\b))|(?:regal|bonific)\\w*.{0,18}\\b${paidOfferingPattern}\\b|(?:gratis|sin costo|sin cargo)\\s+(?:el curso\\s+)?${paidOfferingPattern}\\b|(?:no (?:tienes|ten[eé]s|hay) que|sin)\\s+pagar\\s+(?:nada|${paidOfferingPattern}))`,
    'iu',
  );
  const unassignedFreeClaim = source.kind === 'promotion_review'
    ? source.bonus_offerings.reduce((text, bonus) => {
        const bonusPattern = bonus.display_name.toLocaleLowerCase('es')
          .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
          .replace(/\s+/gu, '\\s+');
        return text.replace(new RegExp(
          `(?:${bonusPattern}\\s*[,;:]?\\s+(?:(?:(?:te|lo|la)\\s+)?(?:(?:es|queda|sale|resulta|va a ser|tienes|ten[eé]s|tenes)\\s+)?(?:totalmente\\s+)?(?:gratis|sin costo|bonificad[oa])\\b|(?:de\\s+)?regalo\\b)|(?:regal|bonific)\\w*.{0,18}\\b${bonusPattern}\\b|(?:gratis|sin costo)\\s+(?:el curso\\s+)?${bonusPattern}\\b)`,
          'giu',
        ), ' ');
      }, normalized)
    : '';
  const withoutCourseNames = courseNames.reduce(
    (text, name) => text.split(name).join(' '),
    normalized,
  );
  const priceCandidate = withoutCourseNames.replace(
    /\bpag(?:a|ar|ando|as|ás|o|ó)\s+(?:(?:solo|solamente|[uú]nicamente)\s+)?(?:el\s+|un\s+)?(?:(?:solo|solamente|[uú]nicamente)\s+)?curso(?:\s+principal)?\b/giu,
    '',
  ).replace(
    /\b(?:por|al)\s+(?:el\s+)?precio\s+de\s+(?:un[oa]?\s+)?(?:(?:solo|[uú]nico)\s+)?curso(?:\s+principal)?\b/giu,
    '',
  ).replace(
    /\bpor\s+(?:un[oa]?\s+)?(?:(?:solo|[uú]nico)\s+)?curso(?:\s+principal)?\b/giu,
    '',
  );
  const numberWord = '(?:cero|un(?:o|a)?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|veinti(?:uno|una|d[oó]s|tr[eé]s|cuatro|cinco|s[eé]is|siete|ocho|nueve)|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien(?:to)?|doscientos?|trescientos?|cuatrocientos?|quinientos?|seiscientos?|setecientos?|ochocientos?|novecientos?|mil|mill[oó]n(?:es)?)';
  const paymentVerb = '(?:pag(?:a|ar|ando|as|ás|o|ó)|abon(?:a|ar|ando|as|ás|o|ó)|cuesta|sale)';
  const period = '(?:mensual(?:es)?|anual(?:es)?|al mes|al año|por mes|por año)';
  const wordAmount = new RegExp(
    `(?:${paymentVerb}.{0,20}\\b${numberWord}\\b|\\bpor\\s+${numberWord}\\b|\\b${numberWord}\\b.{0,12}(?:${period}|en total|de total)|(?:precio|total|cuota)\\s*(?:es|de|:)?\\s*\\b${numberWord}\\b)`,
    'iu',
  );
  if (/\d/u.test(priceCandidate)
    || /[$€£]|\b(?:usd|u\$s|d[oó]lares?|pesos?|euros?)\b/iu.test(priceCandidate)
    || wordAmount.test(priceCandidate)
    || /\b(?:ambos?|los dos|todo(?:s)?)\s+(?:(?:son|quedan)\s+)?(?:gratis|sin costo|bonificad[oa]s?)\b/iu.test(normalized)
    || principalMadeFree.test(normalized)
    || /\b(?:gratis|sin costo|sin cargo|no se cobra|regal\w*|bonific\w*)\b/iu.test(unassignedFreeClaim)) {
    return { ok: false, reason: 'PROMOTION_PRICE_CHANGED' };
  }
  const namedBonuses = source.bonus_offerings.filter((bonus) => (
    normalized.includes(bonus.display_name.toLocaleLowerCase('es'))
  ));
  if (source.kind === 'price_objection_checkin') {
    if (namedBonuses.length > 0 || /\b(?:regal|bonific|gratis|sin costo|promoci[oó]n)\w*\b/iu.test(message)) {
      return { ok: false, reason: 'PROMOTION_PREMATURE_DISCLOSURE' };
    }
    return { ok: true };
  }
  if (namedBonuses.length !== source.bonus_offerings.length) {
    return { ok: false, reason: 'PROMOTION_BONUS_NOT_NAMED' };
  }
  const authorized = new Set([
    source.paid_offering_name.toLocaleLowerCase('es'),
    ...source.bonus_offerings.map((bonus) => bonus.display_name.toLocaleLowerCase('es')),
  ]);
  if (source.all_offering_names.some((name) => (
    normalized.includes(name.toLocaleLowerCase('es'))
      && !authorized.has(name.toLocaleLowerCase('es'))
  ))) return { ok: false, reason: 'PROMOTION_UNAUTHORIZED_COURSE' };
  return { ok: true };
}

function naturalCourseList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} y ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`;
}

const PROMOTION_VALUE_COPY: Record<
  z.infer<typeof CommercialFollowupValueAngleSchema>,
  Record<z.infer<typeof CommercialFollowupTreatmentSchema>, string>
> = {
  progression: {
    tu: 'Así puedes empezar por la base y seguir avanzando con una formación complementaria.',
    vos: 'Así podés empezar por la base y seguir avanzando con una formación complementaria.',
  },
  practical_value: {
    tu: 'Así sumas una formación complementaria para aplicar lo aprendido de una manera más completa.',
    vos: 'Así sumás una formación complementaria para aplicar lo aprendido de una manera más completa.',
  },
  career_possibilities: {
    tu: 'Eso amplía tu preparación y puede abrirte más posibilidades para aprovechar lo aprendido.',
    vos: 'Eso amplía tu preparación y puede abrirte más posibilidades para aprovechar lo aprendido.',
  },
  confidence: {
    tu: 'Así construyes una base más completa y puedes avanzar con mayor seguridad.',
    vos: 'Así construís una base más completa y podés avanzar con mayor seguridad.',
  },
  goal_alignment: {
    tu: 'Por lo que me contaste, es una forma más completa de acercarte a tu objetivo.',
    vos: 'Por lo que me contaste, es una forma más completa de acercarte a tu objetivo.',
  },
};

const PROMOTION_CTA_COPY: Record<
  z.infer<typeof CommercialFollowupCtaSchema>,
  Record<z.infer<typeof CommercialFollowupTreatmentSchema>, string>
> = {
  advance: {
    tu: 'Si te sirve, avanzamos.',
    vos: 'Si te sirve, avanzamos.',
  },
  explain_next_step: {
    tu: 'Si quieres, te cuento cómo seguir.',
    vos: 'Si querés, te cuento cómo seguir.',
  },
  resolve_doubt: {
    tu: '¿Quieres que resolvamos alguna duda antes de avanzar?',
    vos: '¿Querés que resolvamos alguna duda antes de avanzar?',
  },
};

export function prepareCommercialFollowupMessageV1(
  source: {
    readonly kind: FollowupKind;
    readonly paid_offering_name: string;
    readonly bonus_offerings: ReadonlyArray<{ display_name: string }>;
    readonly all_offering_names: readonly string[];
  },
  proposedNarrative: unknown,
): PreparedCommercialFollowupMessageV1 {
  const parsed = CommercialFollowupNarrativeSchema.safeParse(proposedNarrative);
  if (!parsed.success || parsed.data.kind !== source.kind) {
    return { ok: false, reason: 'PROMOTION_NARRATIVE_SHAPE_INVALID' };
  }
  if (source.kind === 'price_objection_checkin') {
    if (parsed.data.kind !== 'price_objection_checkin') {
      return { ok: false, reason: 'PROMOTION_NARRATIVE_SHAPE_INVALID' };
    }
    const validation = validateCommercialFollowupNarrativeV1(source, parsed.data.message);
    return validation.ok ? { ok: true, message: parsed.data.message } : validation;
  }
  if (parsed.data.kind !== 'promotion_review') {
    return { ok: false, reason: 'PROMOTION_NARRATIVE_SHAPE_INVALID' };
  }

  const gifts = naturalCourseList(source.bonus_offerings.map((bonus) => bonus.display_name));
  const valueCopy = PROMOTION_VALUE_COPY[parsed.data.value_angle][parsed.data.treatment];
  const ctaCopy = PROMOTION_CTA_COPY[parsed.data.cta][parsed.data.treatment];
  const rendered = `Pude habilitarte ${gifts} sin costo adicional junto con ${source.paid_offering_name}; el precio de ${source.paid_offering_name} no cambia. ${valueCopy} ${ctaCopy}`;
  const validation = validateCommercialFollowupNarrativeV1(source, rendered);
  return validation.ok ? { ok: true, message: rendered } : validation;
}

export async function deliverCommercialFollowupV1(
  id: string,
  input: {
    readonly claim_token: string;
    readonly botpress_conversation_id: string;
    readonly narrative: z.infer<typeof CommercialFollowupNarrativeSchema>;
    /** When composing began; callers that compose the narrative themselves pass the time they started. Defaults to now. */
    readonly composed_after?: Date;
  },
  deps: { readonly db?: postgres.Sql; readonly sender?: ManagedOutboundSender; readonly consumer?: 'meta' | 'botpress' } = {},
) {
  const composedAfter = input.composed_after ?? new Date();
  const db = deps.db ?? await defaultDatabase();
  const narrative = CommercialFollowupNarrativeSchema.parse(input.narrative);
  const prepared = await db.begin(async (tx) => {
    const source = await followupSource(tx, id);
    if(source?.route_owner==='meta' && !await isPilotConversationAllowed(tx,{workspaceId:source.workspace_id,contactId:source.contact_id,conversationId:source.conversation_id},source.botpress_conversation_id,'followup')) return {outcome:'not_authorized' as const};
    if (!source || !source.route_current || !(deps.consumer === 'meta' ? source.route_owner === 'meta' : ['legacy','botpress'].includes(source.route_owner)) || source.botpress_conversation_id !== input.botpress_conversation_id) {
      return { outcome: 'not_authorized' as const };
    }
    if (source.status !== 'processing' || source.claim_token !== input.claim_token) {
      return { outcome: 'claim_lost' as const };
    }
    const reason = await cancellationReason(tx, source);
    if (reason) {
      const cancelled = await tx<Array<{ id: string }>>`
        UPDATE course_bonus_followups SET status = 'cancelled', terminal_reason = ${reason},
          claim_token = NULL, claimed_by = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing'
          AND claim_token = ${input.claim_token}::uuid AND lease_until > now()
        RETURNING id
      `;
      if (!cancelled[0]) return { outcome: 'claim_lost' as const };
      if (source.kind === 'promotion_review') await tx`
        UPDATE promotion_offers SET status = 'cancelled', cancel_reason = ${reason}
        WHERE id = ${source.offer_id}::uuid AND status = 'pending_review'
      `;
      return { outcome: 'cancelled' as const };
    }
    const bonuses = source.kind === 'promotion_review'
      ? await tx<Array<{ code: string; display_name: string; position: number }>>`
          SELECT offering_code_snapshot AS code, offering_display_name_snapshot AS display_name, position
          FROM promotion_offer_bonus_offerings
          WHERE offer_id = ${source.offer_id}::uuid ORDER BY position
        `
      : [];
    const offerings = await tx<Array<{ display_name: string }>>`
      SELECT display_name FROM offerings WHERE workspace_id = ${source.workspace_id}::uuid
    `;
    const renderedMessage = prepareCommercialFollowupMessageV1({
      kind: source.kind,
      paid_offering_name: source.paid_offering_name,
      bonus_offerings: bonuses,
      all_offering_names: offerings.map((offering) => offering.display_name),
    }, CommercialFollowupNarrativeSchema.parse(source.whatsapp_narrative ?? narrative));
    if (!renderedMessage.ok) {
      return { outcome: 'invalid_content' as const, reason: renderedMessage.reason };
    }
    const outboundMessage = renderedMessage.message;

    const authorization = buildAuthorizedEgress({
      content: outboundMessage,
      authorized_urls: [],
      protected_facts: protectedFactsInContentV1(outboundMessage),
    });
    if (!verifyAuthorizedEgress({ content: outboundMessage, manifest: authorization }).ok) {
      return { outcome: 'invalid_content' as const, reason: 'PROMOTION_EGRESS_INVALID' as const };
    }
    // Lane on: the send is queued behind Emma's turns instead of leaving from here (see queueOnWhatsAppLane).
    const laneRoute = courseBonusLaneEnabled() && source.route_owner === 'meta' && deps.consumer === 'meta'
      ? await (await import('@/features/messaging/adapters/whatsapp-owned-outbound')).resolveOwnedWhatsAppRoute(tx, { workspaceId: source.workspace_id, contactId: source.contact_id,
          conversationId: source.conversation_id } as Parameters<typeof import('@/features/messaging/adapters/whatsapp-owned-outbound').resolveOwnedWhatsAppRoute>[1])
      : null;
    const queue = laneRoute && laneRoute !== 'hold' && laneRoute.owner === 'meta' ? laneRoute : null;
    const locked = await tx<Array<{ id: string }>>`
      UPDATE course_bonus_followups SET status = 'ambiguous', terminal_reason = ${queue ? COURSE_BONUS_LANE_QUEUED : 'SEND_IN_PROGRESS'},
        whatsapp_narrative = COALESCE(whatsapp_narrative,${tx.json(narrative)})
      WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing'
        AND claim_token = ${input.claim_token}::uuid AND lease_until > now()
      RETURNING id
    `;
    if (!locked[0]) return { outcome: 'claim_lost' as const };
    if (queue) {
      await queueOnWhatsAppLane(tx, { id, source, route: queue, claimToken: input.claim_token, message: outboundMessage, authorization, composedAfter });
      return { outcome: 'queued' as const };
    }
    return { outcome: 'ready' as const, source, authorization, outboundMessage };
  });
  if (prepared.outcome !== 'ready') return prepared;
  const { source, authorization, outboundMessage } = prepared;

  const sender = deps.sender ?? (await import('@/features/messaging/adapters/managed-outbound'))
    .createManagedOutboundSender(db, source.botpress_conversation_id, undefined, false, undefined, true);
  let result;
  try {
    result = await sender({
      workspaceId: source.workspace_id,
      contactId: source.contact_id,
      conversationId: source.conversation_id,
      text: outboundMessage,
      authorizedEgress: authorization,
      idempotencyKey: `course-bonus-followup:${id}`,
      preferredChannel: 'whatsapp',
      purpose: 'conversational',
    });
  } catch {
    return { outcome: 'ambiguous' as const };
  }
  if (isWhatsAppOperationalHold(result.reason)) {
    await db`UPDATE course_bonus_followups SET status='pending',claim_token=NULL,claimed_by=NULL,lease_until=NULL,
      provider_event_id=NULL,last_schedule_at=NULL,attempt_count=greatest(attempt_count-1,0),terminal_reason=${result.reason}
      WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='ambiguous' AND claim_token=${input.claim_token}::uuid`;
    return {outcome:'held' as const};
  }
  if (source.route_owner === 'meta' && result.outcome === 'retryable') {
    const [attempt] = await db<Array<{retry_available_at:Date;message_seq:number}>>`SELECT dispatch.retry_available_at,m.conversation_seq AS message_seq
      FROM studyx_private.whatsapp_async_dispatches dispatch
      JOIN outbound_deliveries d ON d.contact_id=dispatch.contact_id AND d.idempotency_key=dispatch.idempotency_key
      JOIN messages m ON m.id=d.message_id
      WHERE dispatch.workspace_id=${source.workspace_id}::uuid AND dispatch.contact_id=${source.contact_id}::uuid
        AND dispatch.idempotency_key=${'course-bonus-followup:'+id} AND dispatch.confirmed_refusal
        AND dispatch.request_count<3 AND dispatch.result IS NULL AND dispatch.retry_available_at IS NOT NULL`;
    if (attempt) {
      const { resolveOwnedWhatsAppRoute } = await import('@/features/messaging/adapters/whatsapp-owned-outbound');
      const route=await resolveOwnedWhatsAppRoute(db,{workspaceId:source.workspace_id,contactId:source.contact_id,conversationId:source.conversation_id} as Parameters<typeof resolveOwnedWhatsAppRoute>[1]);
      const deadline=route && route !== 'hold' && route.windowExpiresAt ? new Date(route.windowExpiresAt).getTime() : 0;
      if (deadline>attempt.retry_available_at.getTime() && (!source.expires_at || source.expires_at>attempt.retry_available_at)) {
        await db`UPDATE course_bonus_followups SET status='pending',claim_token=NULL,claimed_by=NULL,lease_until=NULL,
          provider_event_id=NULL,due_at=${attempt.retry_available_at},last_schedule_at=NULL,
          expected_conversation_seq=greatest(expected_conversation_seq,${attempt.message_seq}),terminal_reason='CONFIRMED_PROVIDER_REFUSAL'
          WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='ambiguous' AND claim_token=${input.claim_token}::uuid`;
        return {outcome:'retryable' as const};
      }
    }
  }
  if (result.outcome !== 'sent') {
    const terminal = result.outcome === 'retryable' ? 'ambiguous' : 'dead_letter';
    await db`
      UPDATE course_bonus_followups SET status = ${terminal}, terminal_reason = ${result.reason},
        lease_until = NULL
      WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'ambiguous' AND claim_token = ${input.claim_token}::uuid
    `;
    return { outcome: terminal as 'ambiguous' | 'dead_letter' };
  }

  let deliveredMessageId: string | null = null;
  if (result.deliveryId) {
    const messages = await db<Array<{ message_id: string }>>`
      SELECT message_id FROM outbound_deliveries WHERE id = ${result.deliveryId}::uuid LIMIT 1
    `;
    deliveredMessageId = messages[0]?.message_id ?? null;
  }
  if (!deliveredMessageId) {
    try {
      const { registerMessage } = await import('@/lib/services/message.service');
      const created = await registerMessage({
        conversation_id: source.conversation_id,
        direction: 'outbound',
        content: outboundMessage,
        metadata: { commercial_followup_id: id, provider_message_id: result.providerMessageId },
      }, { db, embedding: 'skip' });
      deliveredMessageId = created.message.id;
    } catch {
      return { outcome: 'ambiguous' as const };
    }
  }
  await db.begin(async (tx) => {
    await tx`
      UPDATE course_bonus_followups SET status = 'sent', delivered_message_id = ${deliveredMessageId}::uuid,
        sent_at = now(), lease_until = NULL, terminal_reason = NULL
      WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'ambiguous' AND claim_token = ${input.claim_token}::uuid
    `;
    if (source.kind === 'promotion_review') await tx`
      UPDATE promotion_offers SET status = 'offered', offered_at = now(),
        offered_outbound_message_id = ${deliveredMessageId}::uuid
      WHERE id = ${source.offer_id}::uuid AND status = 'pending_review'
    `;
  });
  return { outcome: 'sent' as const };
}

export async function releaseCommercialFollowupV1(
  id: string,
  claimToken: string,
  deps: { readonly db?: postgres.Sql } = {},
) {
  const db = deps.db ?? await defaultDatabase();
  const rows = await db<Array<{ status: string }>>`
    UPDATE course_bonus_followups
    SET status = CASE WHEN attempt_count >= max_attempts THEN 'ambiguous' ELSE 'pending' END,
      claim_token = NULL, claimed_by = NULL, lease_until = NULL,
      provider_event_id = NULL, last_schedule_at = NULL,
      due_at = now() + interval '30 seconds',
      terminal_reason = CASE WHEN attempt_count >= max_attempts
        THEN 'CLAIM_ATTEMPTS_EXHAUSTED' ELSE 'NARRATIVE_GENERATION_FAILED' END
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing' AND claim_token = ${claimToken}::uuid
    RETURNING status
  `;
  if (!rows[0]) return { outcome: 'claim_lost' as const };
  return rows[0].status === 'pending'
    ? { outcome: 'released' as const }
    : { outcome: 'exhausted' as const };
}

export async function scheduleCommercialFollowupRetryV1(
  id: string,
  delayMs = 30_000,
  deps: { readonly db?: postgres.Sql; readonly fetchImpl?: typeof fetch } = {},
) {
  const db = deps.db ?? await defaultDatabase();
  const source = await followupSource(db, id);
  if(source?.route_owner==='meta' && !await isPilotConversationAllowed(db,{workspaceId:source.workspace_id,contactId:source.contact_id,conversationId:source.conversation_id},source.botpress_conversation_id,'followup')) return {scheduled:false as const,provider_event_id:null};
  if (source?.route_owner === 'meta' && process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return {scheduled:false as const,provider_event_id:null};
  if (source?.route_current && source.route_owner === 'meta' && source.due_at.getTime() <= Date.now()) {
    const claim = await claimCommercialFollowupV1(id, source.botpress_conversation_id, `meta:${id}`, {db,consumer:'meta'});
    if (!claim.claimed) return {scheduled:false as const,provider_event_id:null};
    const composedAfter = new Date();
    try {
      const { composeCommercialFollowupNarrative } = await import('./compose-commercial-followup');
      const { executeCommercialFollowup } = await import('@/shared/conversation/commercial-followup-generation');
      const delivered = await executeCommercialFollowup({claim,
        generate:()=>source.whatsapp_narrative ? Promise.resolve(CommercialFollowupNarrativeSchema.parse(source.whatsapp_narrative)) : composeCommercialFollowupNarrative(claim,deps.fetchImpl),
        deliver:narrative=>deliverCommercialFollowupV1(id,{claim_token:claim.claim_token,botpress_conversation_id:source.botpress_conversation_id,narrative,composed_after:composedAfter},{db,consumer:'meta'}),
      });
      return {scheduled:delivered.outcome === 'sent' || delivered.outcome === 'queued',provider_event_id:null,...(delivered.outcome==='held'?{held:true}:{} )};
    } catch {
      await releaseCommercialFollowupV1(id,claim.claim_token,{db});
      return {scheduled:false as const,provider_event_id:null};
    }
  }
  if (!source?.route_current || !['legacy','botpress'].includes(source.route_owner) || !source.botpress_conversation_id) return { scheduled: false as const, provider_event_id: null };
  const { loadBotpressManagedMessagingConfig } = await import('@/lib/config');
  const managed = loadBotpressManagedMessagingConfig();
  if (!managed) return { scheduled: false as const, provider_event_id: null };
  const response = await (deps.fetchImpl ?? fetch)(`${managed.apiUrl}/v1/chat/events`, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${managed.token}`,
      'x-bot-id': managed.botId,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      type: 'studyxCommercialFollowup',
      payload: { followup_id: id },
      conversationId: source.botpress_conversation_id,
      schedule: { delay: Math.max(0, delayMs) },
    }),
  });
  if (!response.ok) return { scheduled: false as const, provider_event_id: null };
  const payload = await response.json().catch(() => null) as {
    id?: unknown;
    event?: { id?: unknown };
  } | null;
  const providerEventId = typeof payload?.event?.id === 'string'
    ? payload.event.id
    : typeof payload?.id === 'string' ? payload.id : null;
  if (providerEventId) await recordCommercialFollowupScheduledV1(id, providerEventId, { db });
  return { scheduled: true as const, provider_event_id: providerEventId };
}

export async function recordCommercialFollowupScheduledV1(
  id: string,
  providerEventId: string,
  deps: { readonly db?: postgres.Sql } = {},
) {
  const db = deps.db ?? await defaultDatabase();
  const rows = await db<Array<{ provider_event_id: string }>>`
    UPDATE course_bonus_followups
    SET provider_event_id = COALESCE(provider_event_id, ${providerEventId}),
        terminal_reason = NULL
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid
      AND status = 'pending'
      AND (provider_event_id IS NULL OR provider_event_id = ${providerEventId})
    RETURNING provider_event_id
  `;
  return rows[0]
    ? { recorded: true as const, provider_event_id: rows[0].provider_event_id }
    : { recorded: false as const, provider_event_id: null };
}

export interface CommercialFollowupDispatchResultV1 {
  reserved: number;
  scheduled: number;
  failed: number;
  ambiguous: number;
}

export async function dispatchDueCommercialFollowupsV1(
  input: { readonly limit?: number; readonly lookahead_seconds?: number; readonly retry_after_seconds?: number;readonly scope_followup_ids?:readonly string[] } = {},
  deps: {
    readonly db?: postgres.Sql;
    readonly schedule?: (id: string, delayMs: number) => Promise<{
      readonly scheduled: boolean;
      readonly provider_event_id: string | null;
    }>;
  } = {},
): Promise<CommercialFollowupDispatchResultV1> {
  const result: CommercialFollowupDispatchResultV1 = { reserved: 0, scheduled: 0, failed: 0, ambiguous: 0 };
  if (!isCentralCargaBonusConfigured(loadCentralCargaBonusConfig())) return result;
  const db = deps.db ?? await defaultDatabase();
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const lookaheadSeconds = Math.min(Math.max(input.lookahead_seconds ?? 60, 0), 300);
  const retryAfterSeconds = Math.min(Math.max(input.retry_after_seconds ?? 30, 0), 600);
  if(!input.scope_followup_ids)await quarantinePilotEffectQueue(db,'followup');
  // A pilot invocation may never sweep unrelated Botpress work. Preserve the
  // legacy scheduler only when no direct pilot configuration is in use.
  const pilotOnly = process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON !== undefined
    || process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true';
  const line = loadDeploymentLine();
  const pilot = loadWhatsAppPilotScope();
  if (pilotOnly && (!pilot || process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true'
    || !pilot.allowedEffects.includes('followup'))) return result;
  const exhaustedClaims = await db<Array<{ id: string }>>`
    UPDATE course_bonus_followups
    SET status = 'ambiguous', claim_token = NULL, claimed_by = NULL, lease_until = NULL,
      provider_event_id = NULL, terminal_reason = 'CLAIM_ATTEMPTS_EXHAUSTED'
    WHERE pilot_quarantined_at IS NULL AND (${input.scope_followup_ids??null}::uuid[] IS NULL OR id=ANY(${input.scope_followup_ids??null}::uuid[])) AND status = 'processing' AND lease_until <= now() AND attempt_count >= max_attempts
      AND EXISTS (SELECT 1 FROM promotion_offers line_offer WHERE line_offer.id=course_bonus_followups.offer_id
        AND studyx_private.whatsapp_line_owns(line_offer.workspace_id,line_offer.contact_id,line_offer.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean))
      AND (${!pilotOnly} OR (whatsapp_route->>'owner'='meta' AND EXISTS (
        SELECT 1 FROM promotion_offers o WHERE o.id=course_bonus_followups.offer_id
          AND studyx_private.followup_route_current(o.conversation_id,course_bonus_followups.whatsapp_route)
          AND studyx_private.whatsapp_pilot_conversation_allowed(o.workspace_id,o.contact_id,o.conversation_id,${jsonbParam(db,pilot)},'followup'))))
    RETURNING id
  `;
  const exhaustedSchedules = await db<Array<{ id: string }>>`
    UPDATE course_bonus_followups
    SET status = 'ambiguous', claim_token = NULL, claimed_by = NULL, lease_until = NULL,
      provider_event_id = NULL, terminal_reason = 'EVENT_SCHEDULE_UNCONFIRMED'
    WHERE pilot_quarantined_at IS NULL AND (${input.scope_followup_ids??null}::uuid[] IS NULL OR id=ANY(${input.scope_followup_ids??null}::uuid[])) AND ((status = 'pending' AND provider_event_id IS NULL)
        OR (status = 'processing' AND lease_until <= now()))
      AND schedule_attempt_count >= max_schedule_attempts
      AND EXISTS (SELECT 1 FROM promotion_offers line_offer WHERE line_offer.id=course_bonus_followups.offer_id
        AND studyx_private.whatsapp_line_owns(line_offer.workspace_id,line_offer.contact_id,line_offer.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean))
      AND (${!pilotOnly} OR (whatsapp_route->>'owner'='meta' AND EXISTS (
        SELECT 1 FROM promotion_offers o WHERE o.id=course_bonus_followups.offer_id
          AND studyx_private.followup_route_current(o.conversation_id,course_bonus_followups.whatsapp_route)
          AND studyx_private.whatsapp_pilot_conversation_allowed(o.workspace_id,o.contact_id,o.conversation_id,${jsonbParam(db,pilot)},'followup'))))
    RETURNING id
  `;
  result.ambiguous = exhaustedClaims.length + exhaustedSchedules.length;
  const reserved = await db<Array<{
    id: string;
    due_at: Date;
    schedule_attempt_count: number;
    max_schedule_attempts: number;
  }>>`
    WITH candidates AS (
      SELECT followup.id
      FROM course_bonus_followups followup
      JOIN promotion_offers owner_offer ON owner_offer.id=followup.offer_id
      WHERE followup.pilot_quarantined_at IS NULL AND (${input.scope_followup_ids??null}::uuid[] IS NULL OR followup.id=ANY(${input.scope_followup_ids??null}::uuid[])) AND (followup.whatsapp_route->>'owner' IS DISTINCT FROM 'meta' OR studyx_private.whatsapp_pilot_conversation_allowed(owner_offer.workspace_id,owner_offer.contact_id,owner_offer.conversation_id,${jsonbParam(db,loadWhatsAppPilotScope())},'followup')) AND studyx_private.whatsapp_line_owns(owner_offer.workspace_id,owner_offer.contact_id,owner_offer.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean) AND studyx_private.followup_route_current(owner_offer.conversation_id,followup.whatsapp_route) AND (
          (followup.status = 'pending' AND followup.provider_event_id IS NULL)
          OR (followup.status = 'processing' AND followup.lease_until <= now()
            AND followup.attempt_count < followup.max_attempts)
        )
        AND (${!pilotOnly} OR (followup.whatsapp_route->>'owner'='meta'
          AND studyx_private.whatsapp_pilot_conversation_allowed(owner_offer.workspace_id,owner_offer.contact_id,owner_offer.conversation_id,${jsonbParam(db,pilot)},'followup')))
        AND (followup.whatsapp_route->>'owner' IS DISTINCT FROM 'meta' OR (${process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true'} AND followup.due_at <= now()))
        AND followup.schedule_attempt_count < followup.max_schedule_attempts
        AND followup.due_at <= now() + make_interval(secs => ${lookaheadSeconds})
        AND (followup.status = 'processing' OR followup.last_schedule_at IS NULL
          OR followup.last_schedule_at <= now() - make_interval(secs => ${retryAfterSeconds}))
      ORDER BY followup.due_at, followup.created_at, followup.id
      FOR UPDATE OF followup SKIP LOCKED
      LIMIT ${limit}
    )
    UPDATE course_bonus_followups followup
    SET status = 'pending', claim_token = NULL, claimed_by = NULL, lease_until = NULL,
        provider_event_id = NULL,
        schedule_attempt_count = followup.schedule_attempt_count + 1,
        last_schedule_at = now(),
        terminal_reason = 'EVENT_SCHEDULE_RESERVED'
    FROM candidates
    WHERE followup.pilot_quarantined_at IS NULL AND followup.id = candidates.id
    RETURNING followup.id, followup.due_at, followup.schedule_attempt_count,
      followup.max_schedule_attempts
  `;
  result.reserved = reserved.length;
  const schedule = deps.schedule ?? ((id, delayMs) => scheduleCommercialFollowupRetryV1(id, delayMs, { db }));
  for (const followup of reserved) {
    const delayMs = Math.max(0, followup.due_at.getTime() - Date.now());
    try {
      const outcome = await schedule(followup.id, delayMs);
      if ('held' in outcome && outcome.held) {
        await db`UPDATE course_bonus_followups SET schedule_attempt_count=greatest(schedule_attempt_count-1,0),last_schedule_at=NULL
          WHERE id=${followup.id}::uuid AND status='pending'`;
        continue;
      }
      if (outcome.scheduled) {
        if (outcome.provider_event_id) {
          await recordCommercialFollowupScheduledV1(followup.id, outcome.provider_event_id, { db });
        } else {
          await db`
            UPDATE course_bonus_followups SET terminal_reason = 'EVENT_SCHEDULED_UNCONFIRMED'
            WHERE id = ${followup.id}::uuid AND status = 'pending' AND provider_event_id IS NULL
          `;
        }
        result.scheduled += 1;
        continue;
      }
    } catch {
      // A thrown request is as uncertain as a false response. Retry only while
      // the persisted scheduling budget remains.
    }
    const terminal = followup.schedule_attempt_count >= followup.max_schedule_attempts;
    await db`
      UPDATE course_bonus_followups
      SET status = CASE WHEN ${terminal} THEN 'ambiguous' ELSE status END,
          terminal_reason = CASE WHEN ${terminal}
            THEN 'EVENT_SCHEDULE_UNCONFIRMED' ELSE 'EVENT_SCHEDULE_FAILED' END
      WHERE id = ${followup.id}::uuid AND status = 'pending' AND provider_event_id IS NULL
    `;
    result.failed += 1;
    if (terminal) result.ambiguous += 1;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Per-chat WhatsApp lane (STUDYX_LANE_COURSE_BONUS). With the flag on and a Meta-owned route, deliver composes and
// claims as always but queues the send as a 'course_bonus' system job; the lane drain performs it behind Emma's
// turns. The ledger row stays 'ambiguous' (the same lock the direct send takes) until the settler closes it.
// ---------------------------------------------------------------------------------------------------------------
const COURSE_BONUS_LANE_QUEUED = 'COURSE_BONUS_LANE_QUEUED';
export const courseBonusLaneEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  laneOn('COURSE_BONUS', env);

type CourseBonusLanePayload = {
  followupId: string; claimToken: string; kind: FollowupKind; offerId: string; workspaceId: string; contactId: string;
  conversationId: string; pinnedDestination: string; message: string; authorization: ReturnType<typeof buildAuthorizedEgress>;
};

async function queueOnWhatsAppLane(tx: postgres.TransactionSql, input: {
  id: string; source: FollowupSource; route: OwnedWhatsAppRoute; claimToken: string; message: string;
  authorization: ReturnType<typeof buildAuthorizedEgress>; composedAfter: Date;
}) {
  const { id, source, route } = input;
  const payload: CourseBonusLanePayload = {
    followupId: id, claimToken: input.claimToken, kind: source.kind, offerId: source.offer_id, workspaceId: source.workspace_id,
    contactId: source.contact_id, conversationId: source.conversation_id, pinnedDestination: source.botpress_conversation_id,
    message: input.message, authorization: input.authorization,
  };
  await tx`SELECT studyx_private.whatsapp_system_enqueue(${source.workspace_id}::uuid,${route.scope.wabaId},${route.scope.phoneNumberId},
    ${source.contact_id}::uuid,'course_bonus',${id}::uuid,${'course-bonus-followup:' + id},${tx.json(payload as never)},
    ${tx.json({ owner: route.owner, revision: route.revision })},${input.composedAfter.toISOString()}::timestamptz,'contact_hours',
    ${route.windowExpiresAt}::timestamptz,${source.expires_at ? source.expires_at.toISOString() : null}::timestamptz)`;
}

/** Closes the ledger row (and the pending_review offer) for a follow-up that will not be sent. Guarded on the queued lock. */
async function cancelQueuedFollowup(db: DbClient, payload: CourseBonusLanePayload, reason: string) {
  await db`UPDATE course_bonus_followups SET status = 'cancelled', terminal_reason = ${reason},
    claim_token = NULL, claimed_by = NULL, lease_until = NULL
    WHERE pilot_quarantined_at IS NULL AND id = ${payload.followupId}::uuid AND status = 'ambiguous'
      AND claim_token = ${payload.claimToken}::uuid`;
  if (payload.kind === 'promotion_review') await db`
    UPDATE promotion_offers SET status = 'cancelled', cancel_reason = ${reason}
    WHERE id = ${payload.offerId}::uuid AND status = 'pending_review'
    AND EXISTS (SELECT 1 FROM course_bonus_followups WHERE id = ${payload.followupId}::uuid AND status = 'cancelled' AND terminal_reason = ${reason})`;
}

/** Lane handler: re-checks the follow-up against what changed while it queued, then sends once on its existing key. */
export async function sendQueuedCourseBonusFollowupV1(job: WhatsAppSystemJob,
  deps: { readonly db?: postgres.Sql; readonly sender?: ManagedOutboundSender } = {}): Promise<SystemSendResult> {
  const db = deps.db ?? await defaultDatabase();
  const payload = job.payload as CourseBonusLanePayload;
  const [ledger] = await db<Array<{ status: string; claim_token: string | null; quarantined: boolean }>>`
    SELECT status, claim_token, pilot_quarantined_at IS NOT NULL AS quarantined FROM course_bonus_followups WHERE id = ${payload.followupId}::uuid`;
  if (ledger?.quarantined) return { outcome: 'rejected_by_policy', reason: 'PILOT_SCOPE_DENIED' };
  if (ledger?.status === 'sent') return { outcome: 'sent', reason: null };
  if (ledger?.status !== 'ambiguous' || ledger.claim_token !== payload.claimToken) {
    return { outcome: 'rejected_by_policy', reason: 'COURSE_BONUS_LEDGER_CLOSED' };
  }
  // A retry follows an attempt of our own, which registered an outbound message: it is not newer conversation activity.
  await db`UPDATE course_bonus_followups SET expected_conversation_seq = greatest(expected_conversation_seq,
      (SELECT m.conversation_seq FROM outbound_deliveries d JOIN messages m ON m.id = d.message_id
        WHERE d.contact_id = ${payload.contactId}::uuid AND d.idempotency_key = ${job.idempotencyKey}))
    WHERE id = ${payload.followupId}::uuid AND expected_conversation_seq IS NOT NULL`;
  const source = await followupSource(db, payload.followupId);
  if (!source) return { outcome: 'rejected_by_policy', reason: 'FOLLOWUP_CONTEXT_MISSING' };
  if (source.route_owner === 'meta' && !await isPilotConversationAllowed(db, { workspaceId: source.workspace_id,
    contactId: source.contact_id, conversationId: source.conversation_id }, source.botpress_conversation_id, 'followup')) {
    return { outcome: 'rejected_by_policy', reason: 'PILOT_SCOPE_DENIED' };
  }
  const cancelled = await cancellationReason(db, source);
  if (cancelled) {
    await cancelQueuedFollowup(db, payload, cancelled);
    return { outcome: 'rejected_by_policy', reason: cancelled };
  }
  if (!verifyAuthorizedEgress({ content: payload.message, manifest: payload.authorization }).ok) {
    return { outcome: 'rejected_by_policy', reason: 'PROMOTION_EGRESS_INVALID' };
  }
  const sender = deps.sender ?? (await import('@/features/messaging/adapters/managed-outbound'))
    .createManagedOutboundSender(db, payload.pinnedDestination, undefined, false, undefined, true);
  try {
    const result = await sender({
      workspaceId: payload.workspaceId, contactId: payload.contactId, conversationId: payload.conversationId,
      text: payload.message, authorizedEgress: payload.authorization, idempotencyKey: job.idempotencyKey,
      preferredChannel: 'whatsapp', purpose: 'conversational', leaseGuard: job.leaseOwned,
    });
    return { outcome: result.outcome, reason: result.reason };
  } catch {
    return { outcome: 'retryable', reason: 'LOGICAL_SEND_UNCERTAIN' };
  }
}

/** Lane settler: the post-send ledger branches (sent / terminal / superseded / expired). Idempotent via the status guards. */
export async function settleQueuedCourseBonusFollowupV1(job: WhatsAppSystemJob, settlement: WhatsAppSystemSettlement,
  deps: { readonly db?: postgres.Sql } = {}): Promise<void> {
  const db = deps.db ?? await defaultDatabase();
  const payload = job.payload as CourseBonusLanePayload;
  const { state, classification, reason } = settlement;
  // A retry/reschedule leaves the row exactly as queued (the job carries the reason): the queued marker must survive.
  if (state === 'pending') return;
  if (classification === 'superseded') {
    await cancelQueuedFollowup(db, payload, 'NEWER_CONVERSATION_ACTIVITY');
  } else if (classification === 'expired') {
    await cancelQueuedFollowup(db, payload, reason);
  } else if (state === 'dead') {
    await db`UPDATE course_bonus_followups SET status = 'dead_letter', terminal_reason = ${reason}, lease_until = NULL
      WHERE pilot_quarantined_at IS NULL AND id = ${payload.followupId}::uuid AND status = 'ambiguous'
        AND claim_token = ${payload.claimToken}::uuid`;
  } else if (state === 'completed') {
    const [delivery] = await db<Array<{ message_id: string }>>`
      SELECT message_id FROM outbound_deliveries WHERE contact_id = ${payload.contactId}::uuid
        AND idempotency_key = ${job.idempotencyKey} AND state IN ('submitted','delivered') LIMIT 1`;
    let deliveredMessageId = delivery?.message_id ?? null;
    if (!deliveredMessageId) {
      // A re-run (settler retry or sweep) after registerMessage already succeeded must not record the message twice.
      const [existing] = await db<Array<{ id: string }>>`
        SELECT id FROM messages WHERE conversation_id = ${payload.conversationId}::uuid AND direction = 'outbound'
          AND metadata->>'commercial_followup_id' = ${payload.followupId} LIMIT 1`;
      deliveredMessageId = existing?.id ?? null;
    }
    if (!deliveredMessageId) {
      // A failure propagates: the drain retries the settler and, if it keeps failing, flags the job (settler_pending)
      // so a later drain runs it again. The ledger stays 'ambiguous' until one of those attempts records the message.
      const { registerMessage } = await import('@/lib/services/message.service');
      const created = await registerMessage({ conversation_id: payload.conversationId, direction: 'outbound', content: payload.message,
        metadata: { commercial_followup_id: payload.followupId } }, { db, embedding: 'skip' });
      deliveredMessageId = created.message.id;
    }
    await db.begin(async (tx) => {
      const sent = await tx<Array<{ id: string }>>`
        UPDATE course_bonus_followups SET status = 'sent', delivered_message_id = ${deliveredMessageId}::uuid,
          sent_at = now(), lease_until = NULL, terminal_reason = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${payload.followupId}::uuid AND status = 'ambiguous'
          AND claim_token = ${payload.claimToken}::uuid RETURNING id`;
      if (sent[0] && payload.kind === 'promotion_review') await tx`
        UPDATE promotion_offers SET status = 'offered', offered_at = now(), offered_outbound_message_id = ${deliveredMessageId}::uuid
        WHERE id = ${payload.offerId}::uuid AND status = 'pending_review'`;
    });
  }
}
