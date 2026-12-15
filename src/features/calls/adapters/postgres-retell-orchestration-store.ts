import { lockSupportContactV1 } from '@/lib/repositories/contact-support-hold.repository';
import { officialVoiceMaterial } from '../domain/retell-material';
import { loadBotpressManagedMessagingConfig, loadMessagingChannelsConfig } from '@/lib/config';
import type postgres from 'postgres';
import { acceptDirectCourseBonusByVoiceV1 } from '@/features/promotions/application/direct-course-bonus-service';
import { loadCourseBonusFlowConfig } from '@/features/promotions/application/course-bonus-flow-config';
import { appointmentTemplateConfig, CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES, callAppointmentsEnabled } from '../domain/call-appointments';
import { cancelOpenCourseBonusOffersForCourseChangeV1, CourseChangeBlockedByPaymentError } from '@/features/promotions/application/commercial-followup-service';
import {
  buildAuthorizedEgress,
  protectedFactsInContentV1,
  verifyAuthorizedEgress,
  type AuthorizedEgressV1,
  type ProtectedFactRef,
} from '@/features/orchestration/domain/egress-guard';
import { sanitizeRetrievedText } from '@/features/orchestration/domain/retrieved-context';
import {
  type PaymentOptionView,
  type PaymentPlanCode,
} from '@/features/orchestration/domain/business-context';
import type { sendOutboundMessage, SendOutboundMessageResult } from '@/features/messaging/application/send-outbound-message';
import {
  createConfigPaymentLinkResolver,
  type PaymentLinkResolver,
} from '@/features/payments/adapters/config-payment-link.resolver';
import { PAYMENT_PLAN_PRESENTATIONS } from '@/features/payments/domain/payment-link';
import {
  PaymentLinkReservationError,
  reservePaymentLink,
} from '@/features/payments/application/reserve-payment-link';
import type { RetellOrchestrationStore } from '../application/retell-tools';
import type { RetellPaymentPlanRequest } from '../application/retell-tools';
import { logger } from '@/lib/observability/structured-log';
import { splitFullName } from '@/lib/heuristics/contact-identity';
import {
  loadCentralCargaBonusConfig,
} from '@/features/fulfillment/central-carga/config';
import { isCentralCargaBonusEnabledForStoredContact } from '@/features/fulfillment/central-carga/bonus-contact-permission';
import { reserveVoicePromotionCheckoutV4 } from '../application/reserve-voice-promotion-checkout-v4';
import type { CallEvent } from '@/lib/contracts/call-event';
import type { CallProjection } from '../domain/call-state';

type SqlExecutor = postgres.Sql | postgres.TransactionSql;

class RetellAnalyzedResultError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type RetellOutboundSender = (
  input: Parameters<typeof sendOutboundMessage>[0],
) => Promise<SendOutboundMessageResult>;

export interface PostgresRetellOrchestrationStoreOptions {
  readonly paymentLinkResolver?: PaymentLinkResolver;
  readonly sendOutbound?: RetellOutboundSender;
  readonly callEvents?: {
    inspectEventInTransaction(
      tx: postgres.TransactionSql,
      event: CallEvent,
    ): Promise<'new' | 'duplicate'>;
    appendEventInTransaction(
      tx: postgres.TransactionSql,
      event: CallEvent,
    ): Promise<{ readonly persistence: 'recorded' | 'duplicate'; readonly projection: CallProjection }>;
    recomputeProjectionInTransaction(
      tx: postgres.TransactionSql,
      callId: string,
    ): Promise<CallProjection>;
  };
}

/**
 * Canonical adapter for the five Retell side-effect tools. Retell only supplies
 * bounded intent; this class resolves workspace/contact/catalog/payment/assets
 * from PostgreSQL and delegates physical delivery to the existing outbox path.
 */
export class PostgresRetellOrchestrationStore implements RetellOrchestrationStore {
  constructor(
    private readonly db: postgres.Sql,
    private readonly options: PostgresRetellOrchestrationStoreOptions = {},
  ) {}

  async readCourseBonusPromotion(
    input: Parameters<NonNullable<RetellOrchestrationStore['readCourseBonusPromotion']>>[0],
  ) {
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace || workspace.conversation_id !== input.conversationId) return null;
    const [voicePackage] = await this.db<Array<{
      id: string;
      bonuses: Array<{ code: string; display_name: string }>;
    }>>`SELECT package.id,(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'code',offering.code,'display_name',offering.display_name) ORDER BY requested.position),'[]'::jsonb)
        FROM unnest(package.bonus_offering_ids) WITH ORDINALITY requested(offering_id,position)
        JOIN offerings offering ON offering.id=requested.offering_id) AS bonuses
      FROM voice_checkout_packages_v4 package
      JOIN payments payment ON payment.voice_checkout_package_id=package.id
      JOIN offerings paid ON paid.id=package.paid_offering_id
      WHERE package.workspace_id=${workspace.id}::uuid
        AND package.contact_id=${input.contactId}::uuid AND package.conversation_id=${input.conversationId}::uuid
        AND paid.code=${input.course}
        AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions retired WHERE retired.payment_id=payment.id)
      ORDER BY payment.created_at DESC LIMIT 1`;
    if (voicePackage) return voicePackage.bonuses.length===0 ? null : {
      promotionCode:`voice_v4_${voicePackage.id.replaceAll('-','')}`,
      bonusOfferings:voicePackage.bonuses.map((bonus)=>({code:bonus.code,displayName:bonus.display_name})),
    };
    // Direct packages belong to the original text cycle. Reading never seals,
    // exposes, appends or creates a replacement package.
    const [direct] = await this.db<Array<{
      id: string;
      promotion_code: string;
      promotion_cycle_id: string;
      offer_version: number;
      bonuses: Array<{ code: string; display_name: string }>;
    }>>`SELECT offer.id,promotion.promotion_code,offer.promotion_cycle_id,offer.offer_version,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('code',b.offering_code_snapshot,
          'display_name',b.offering_display_name_snapshot) ORDER BY b.position),'[]'::jsonb)
          FROM promotion_offer_bonus_offerings b WHERE b.offer_id=offer.id) AS bonuses
      FROM promotion_offers offer JOIN promotions promotion ON promotion.id=offer.promotion_id
      JOIN offerings paid ON paid.id=offer.paid_offering_id
      WHERE offer.workspace_id=${workspace.id}::uuid AND offer.contact_id=${input.contactId}::uuid
        AND offer.conversation_id=${input.conversationId}::uuid AND paid.code=${input.course}
        AND offer.package_mode='direct' AND offer.status IN ('offered','accepted','attached')
        AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions superseded WHERE superseded.payment_id=offer.payment_id)
        AND (offer.status IN ('accepted','attached') OR (promotion.active=true AND paid.status='active'
          AND (promotion.valid_from IS NULL OR promotion.valid_from<=now())
          AND (promotion.valid_until IS NULL OR promotion.valid_until>now())
          AND (offer.expires_at IS NULL OR offer.expires_at>now())))
      ORDER BY offer.created_at DESC LIMIT 1`;
    if (direct) {
      const bonuses = direct.bonuses;
      if (bonuses.length < 1 || bonuses.length > 3 || bonuses.some((bonus) => [bonus.code, bonus.display_name].some((value) => {
        const safe = sanitizeRetrievedText(value, 128);
        return safe.injection_suspected || safe.truncated || safe.text !== value;
      }))) return null;
      return {
        promotionCode: direct.promotion_code,
        promotionCycleId: direct.promotion_cycle_id,
        offerVersion: direct.offer_version,
        bonusOfferings: bonuses.map((bonus) => ({ code: bonus.code, displayName: bonus.display_name })),
      };
    }
    if (loadCourseBonusFlowConfig().mode === 'direct') return null;
    if (!await isCentralCargaBonusEnabledForStoredContact(loadCentralCargaBonusConfig(),
      { contactId: input.contactId, workspaceId: workspace.id }, this.db)) return null;
    const promotion = await this.db.begin(async (tx) => {
      await tx`
        UPDATE promotion_offers offer
        SET status = CASE
            WHEN offer.expires_at IS NOT NULL AND offer.expires_at <= now()
              THEN 'expired'
            ELSE 'cancelled'
          END,
          updated_at = now()
        FROM promotions promotion, offerings paid
        WHERE promotion.id = offer.promotion_id
          AND promotion.workspace_id = offer.workspace_id
          AND paid.id = offer.paid_offering_id
          AND paid.workspace_id = offer.workspace_id
          AND offer.workspace_id = ${workspace.id}::uuid
          AND offer.contact_id = ${input.contactId}::uuid
          AND offer.conversation_id = ${input.conversationId}::uuid
          AND paid.code = ${input.course}
          AND offer.status IN ('pending_review','offered','accepted')
          AND offer.payment_id IS NULL
          AND (
            (offer.expires_at IS NOT NULL AND offer.expires_at <= now())
            OR promotion.active = false
            OR (promotion.valid_from IS NOT NULL AND promotion.valid_from > now())
            OR (promotion.valid_until IS NOT NULL AND promotion.valid_until <= now())
          )
      `;
      const liveOffers = await tx<Array<{
        id: string;
        promotion_code: string;
        status: 'pending_review' | 'offered' | 'accepted';
        bonus_snapshot_sealed_at: Date | null;
        voice_exposed_at: Date | null;
      }>>`
        SELECT offer.id, promotion.promotion_code, offer.status,
          offer.bonus_snapshot_sealed_at, offer.voice_exposed_at
        FROM promotion_offers offer
        JOIN promotions promotion ON promotion.id = offer.promotion_id
          AND promotion.workspace_id = offer.workspace_id
        JOIN offerings paid ON paid.id = offer.paid_offering_id
          AND paid.workspace_id = offer.workspace_id
        WHERE offer.workspace_id = ${workspace.id}::uuid
          AND offer.contact_id = ${input.contactId}::uuid
          AND offer.conversation_id = ${input.conversationId}::uuid
          AND paid.code = ${input.course}
          AND paid.status = 'active'
          AND promotion.active = true
          AND (promotion.valid_from IS NULL OR promotion.valid_from <= now())
          AND (promotion.valid_until IS NULL OR promotion.valid_until > now())
          AND offer.status IN ('pending_review','offered','accepted')
          AND offer.payment_id IS NULL
          AND (offer.expires_at IS NULL OR offer.expires_at > now())
        ORDER BY
          CASE offer.status WHEN 'accepted' THEN 0 WHEN 'offered' THEN 1 ELSE 2 END,
          offer.created_at DESC
        LIMIT 1
        FOR UPDATE OF offer
      `;
      const liveOffer = liveOffers[0];
      if (liveOffer) {
        if (!liveOffer.bonus_snapshot_sealed_at) return null;
        if (liveOffer.status === 'pending_review' && !liveOffer.voice_exposed_at) return null;
        const bonuses = await tx<Array<{ code: string; display_name: string; position: number }>>`
          SELECT offering_code_snapshot AS code,
            offering_display_name_snapshot AS display_name, position
          FROM promotion_offer_bonus_offerings
          WHERE offer_id = ${liveOffer.id}::uuid
          ORDER BY position
        `;
        if (bonuses.length < 1 || bonuses.length > 3) return null;
        const safe = bonuses.every((bonus) => {
          const code = sanitizeRetrievedText(bonus.code, 128);
          const name = sanitizeRetrievedText(bonus.display_name, 128);
          return !code.injection_suspected && !code.truncated && code.text === bonus.code
            && !name.injection_suspected && !name.truncated && name.text === bonus.display_name;
        });
        if (!safe) return null;
        await tx`
          UPDATE promotion_offers SET voice_exposed_at = COALESCE(voice_exposed_at, now())
          WHERE id = ${liveOffer.id}::uuid AND bonus_snapshot_sealed_at IS NOT NULL
        `;
        return { promotion_code: liveOffer.promotion_code, bonus_offerings: bonuses };
      }
      const promotions = await tx<Array<{
        id: string;
        promotion_code: string;
        paid_offering_id: string;
      }>>`
        SELECT promotion.id, promotion.promotion_code, promotion.paid_offering_id
        FROM promotions promotion
        JOIN offerings paid ON paid.id = promotion.paid_offering_id
        WHERE promotion.workspace_id = ${workspace.id}::uuid
          AND paid.code = ${input.course}
          AND paid.status = 'active'
          AND promotion.active = true
          AND 'voice' = ANY(promotion.channels)
          AND (promotion.valid_from IS NULL OR promotion.valid_from <= now())
          AND (promotion.valid_until IS NULL OR promotion.valid_until > now())
          AND (SELECT count(*) FROM promotion_bonus_offerings item
            WHERE item.promotion_id = promotion.id) BETWEEN 1 AND 3
          AND (SELECT count(*) FROM promotion_offers used
            WHERE used.promotion_id = promotion.id
              AND used.contact_id = ${input.contactId}::uuid
              AND used.status = 'attached') < promotion.max_redemptions_per_contact
        ORDER BY promotion.created_at DESC
        LIMIT 1
        FOR UPDATE OF promotion
      `;
      const configured = promotions[0];
      if (!configured) return null;
      const offers = await tx<Array<{ id: string; bonus_snapshot_sealed_at: Date | null }>>`
        INSERT INTO promotion_offers (
          workspace_id, contact_id, conversation_id, promotion_id, paid_offering_id,
          status, source_turn_id, source_conversation_version, source_state_version,
          expires_at
        ) VALUES (
          ${workspace.id}::uuid, ${input.contactId}::uuid, ${input.conversationId}::uuid,
          ${configured.id}::uuid, ${configured.paid_offering_id}::uuid, 'pending_review',
          ${workspace.source_turn_id}::uuid, ${workspace.source_conversation_version},
          ${workspace.state_version}, now() + interval '48 hours'
        )
        ON CONFLICT (conversation_id, promotion_id)
          WHERE status IN ('pending_review','offered','accepted')
        DO UPDATE SET updated_at = now()
        RETURNING id, bonus_snapshot_sealed_at
      `;
      const offer = offers[0];
      if (!offer) return null;
      if (!offer.bonus_snapshot_sealed_at) {
        await tx`
          INSERT INTO promotion_offer_bonus_offerings (
            offer_id, promotion_id, offering_id, promotion_code_snapshot,
            offering_code_snapshot, offering_display_name_snapshot, position
          )
          SELECT ${offer.id}::uuid, promotion.id, bonus.id, promotion.promotion_code,
            bonus.code, bonus.display_name, configured_bonus.position
          FROM promotions promotion
          JOIN promotion_bonus_offerings configured_bonus
            ON configured_bonus.promotion_id = promotion.id
          JOIN offerings bonus ON bonus.id = configured_bonus.offering_id
          WHERE promotion.id = ${configured.id}::uuid
          ORDER BY configured_bonus.position
          ON CONFLICT DO NOTHING
        `;
        await tx`
          UPDATE promotion_offers
          SET bonus_snapshot_sealed_at = now()
          WHERE id = ${offer.id}::uuid AND bonus_snapshot_sealed_at IS NULL
        `;
      }
      const bonuses = await tx<Array<{ code: string; display_name: string; position: number }>>`
        SELECT offering_code_snapshot AS code,
          offering_display_name_snapshot AS display_name, position
        FROM promotion_offer_bonus_offerings
        WHERE offer_id = ${offer.id}::uuid
        ORDER BY position
      `;
      if (bonuses.length < 1 || bonuses.length > 3) return null;
      const safe = bonuses.every((bonus) => {
        const code = sanitizeRetrievedText(bonus.code, 128);
        const name = sanitizeRetrievedText(bonus.display_name, 128);
        return !code.injection_suspected && !code.truncated && code.text === bonus.code
          && !name.injection_suspected && !name.truncated && name.text === bonus.display_name;
      });
      if (!safe) return null;
      await tx`
        UPDATE promotion_offers SET voice_exposed_at = COALESCE(voice_exposed_at, now())
        WHERE id = ${offer.id}::uuid AND bonus_snapshot_sealed_at IS NOT NULL
      `;
      return { promotion_code: configured.promotion_code, bonus_offerings: bonuses };
    });
    if (!promotion || promotion.bonus_offerings.length === 0) return null;
    return {
      promotionCode: promotion.promotion_code,
      bonusOfferings: promotion.bonus_offerings.map((bonus) => ({
        code: bonus.code,
        displayName: bonus.display_name,
      })),
    };
  }

  async recordConfirmedSelection(input: Parameters<RetellOrchestrationStore['recordConfirmedSelection']>[0]) {
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) return { recorded: false, reason: 'CONTACT_UNAVAILABLE' };
    if (workspace.route_current === false) return {recorded:false,reason:'WHATSAPP_SCHEDULE_OWNER_CHANGED'};
    if (workspace.conversation_id !== input.conversationId) {
      return { recorded: false, reason: 'CONVERSATION_MISMATCH' };
    }
    if (
      input.paymentPlan !== undefined
      && !(['monthly_12', 'monthly_6', 'one_time'] as const).includes(input.paymentPlan as PaymentPlanCode)
    ) {
      return { recorded: false, reason: 'PAYMENT_PLAN_UNAVAILABLE' };
    }
    if (input.course !== undefined) {
      const offerings = await this.db<Array<{ code: string }>>`
        SELECT code FROM offerings
        WHERE workspace_id = ${workspace.id}::uuid
          AND code = ${input.course}
          AND status = 'active'
        LIMIT 1
      `;
      if (!offerings[0]) return { recorded: false, reason: 'COURSE_UNAVAILABLE' };
    }
    try {
      return await this.db.begin((tx) => this.recordConfirmedSelectionInTransaction(tx, workspace, input));
    } catch (error) {
      // A processing, paid, reconciling or uncertain checkout keeps its course; the whole selection rolls back.
      if (error instanceof CourseChangeBlockedByPaymentError) return { recorded: false, reason: 'COURSE_CHANGE_BLOCKED_BY_CHECKOUT' };
      throw error;
    }
  }

  async recordAnalyzedResult(input: Parameters<RetellOrchestrationStore['recordAnalyzedResult']>[0]) {
    const callEvents = this.options.callEvents;
    if (!callEvents) return { recorded: false, reason: 'TOOL_UNAVAILABLE' };
    try {
      return await this.db.begin(async (tx) => {
        const workspace = await this.workspaceForContact(
          input.workspaceSlug,
          input.contactId,
          input.callId,
          tx,
        );
        if (!workspace) throw new RetellAnalyzedResultError('CONTACT_UNAVAILABLE');
        if (workspace.conversation_id !== input.conversationId) {
          throw new RetellAnalyzedResultError('CONVERSATION_MISMATCH');
        }
        // Keep the same state -> call lock order as checkout creation. Event
        // append reuses this call lock later in the transaction.
        const state = await tx<Array<{ locked: boolean }>>`
          SELECT TRUE AS locked
          FROM conversation_sales_context_states_v1
          WHERE workspace_id = ${workspace.id}::uuid
            AND contact_id = ${input.contactId}::uuid
            AND conversation_id = ${input.conversationId}::uuid
          FOR UPDATE
        `;
        if (!state[0]?.locked) throw new RetellAnalyzedResultError('CALL_UNAVAILABLE');
        const call = await tx<Array<{ id: string }>>`
          SELECT id FROM call_sessions WHERE id = ${input.callId}::uuid FOR UPDATE
        `;
        if (!call[0]) throw new RetellAnalyzedResultError('CALL_UNAVAILABLE');
        const eventRevision = input.event.payload.event_type === 'analyzed'
          ? input.event.payload.revision ?? 0
          : 0;
        const latest = await tx<Array<{ revision: number }>>`
          SELECT COALESCE(MAX(
            CASE WHEN payload ->> 'revision' ~ '^[1-9][0-9]{0,2}$'
              THEN (payload ->> 'revision')::integer ELSE 0 END
          ), -1)::integer AS revision
          FROM call_events
          WHERE call_id = ${input.callId}::uuid
            AND provider = 'retell'
            AND event_type = 'analyzed'
            AND event_id LIKE 'retell:tool:call_analyzed:%'
        `;
        if (eventRevision < (latest[0]?.revision ?? -1)) {
          throw new RetellAnalyzedResultError('RESULT_REVISION_STALE');
        }
        const eventState = await callEvents.inspectEventInTransaction(tx, input.event);
        if (eventState === 'duplicate') {
          return {
            recorded: true,
            projection: await callEvents.recomputeProjectionInTransaction(tx, input.callId),
          };
        }
        if (workspace.route_current !== false) {
        if (
          input.paymentPlan !== undefined
          && !(['monthly_12', 'monthly_6', 'one_time'] as const)
            .includes(input.paymentPlan as PaymentPlanCode)
        ) {
          throw new RetellAnalyzedResultError('PAYMENT_PLAN_UNAVAILABLE');
        }
        if (input.course !== undefined) {
          const offerings = await tx<Array<{ code: string }>>`
            SELECT code FROM offerings
            WHERE workspace_id = ${workspace.id}::uuid
              AND code = ${input.course}
              AND status = 'active'
            LIMIT 1
          `;
          if (!offerings[0]) throw new RetellAnalyzedResultError('COURSE_UNAVAILABLE');
        }

        const selection = await this.recordConfirmedSelectionInTransaction(tx, workspace, input);
        if (!selection.recorded && selection.reason) {
          throw new RetellAnalyzedResultError(selection.reason);
        }
        }
        const event = await callEvents.appendEventInTransaction(tx, input.event);
        return { recorded: true, projection: event.projection };
      });
    } catch (error) {
      if (error instanceof RetellAnalyzedResultError) {
        return { recorded: false, reason: error.code };
      }
      if (error instanceof CourseChangeBlockedByPaymentError) {
        return { recorded: false, reason: 'COURSE_CHANGE_BLOCKED_BY_CHECKOUT' };
      }
      if (error instanceof Error && error.message === 'CALL_EVENT_REPLAY_CONFLICT') {
        return { recorded: false, reason: 'RESULT_REVISION_CONFLICT' };
      }
      throw error;
    }
  }

  private async recordConfirmedSelectionInTransaction(
    tx: postgres.TransactionSql,
    workspace: { readonly id: string; readonly course_code: string },
    input: Parameters<RetellOrchestrationStore['recordConfirmedSelection']>[0],
  ) {
    const [current] = await tx<Array<{ selected_offering_code: string | null; version: number }>>`
      SELECT state.selected_offering_code,state.version
      FROM conversation_sales_context_states_v1 state
      JOIN call_sessions call ON call.workspace_id=state.workspace_id AND call.contact_id=state.contact_id
        AND call.conversation_id=state.conversation_id
      WHERE state.workspace_id=${workspace.id}::uuid AND state.contact_id=${input.contactId}::uuid
        AND state.conversation_id=${input.conversationId}::uuid AND call.id=${input.callId}::uuid
        AND call.provider='retell' AND call.provider_call_id IS NOT NULL
        AND call.status IN ('provider_accepted','in_progress','completed')
        AND NOT EXISTS (SELECT 1 FROM call_sessions later WHERE later.workspace_id=call.workspace_id
          AND later.contact_id=call.contact_id AND later.conversation_id=call.conversation_id AND later.requested_at>call.requested_at)
      FOR UPDATE OF state FOR SHARE OF call`;
    if (!current) return { recorded: false, reason: 'CALL_UNAVAILABLE' };
    const course = input.course ?? current.selected_offering_code ?? workspace.course_code;
    if (input.paymentPlan !== undefined && !course) {
      return { recorded: false, reason: 'COURSE_SELECTION_REQUIRED' };
    }
    const plan = input.paymentPlan as PaymentPlanCode | undefined;
    if (input.course !== undefined && course !== current.selected_offering_code) {
      const [evidence] = await tx<Array<{ id: string }>>`INSERT INTO voice_course_selections(
        call_id,workspace_id,contact_id,conversation_id,previous_offering_code,selected_offering_code,expected_state_version)
        VALUES (${input.callId}::uuid,${workspace.id}::uuid,${input.contactId}::uuid,${input.conversationId}::uuid,
          ${current.selected_offering_code},${course},${current.version}) RETURNING id`;
      await cancelOpenCourseBonusOffersForCourseChangeV1(tx, {
        workspace_id: workspace.id, contact_id: input.contactId, conversation_id: input.conversationId,
        selected_offering_code: course, source_voice_selection_id: evidence.id,
      });
    }
    const changed = await tx<Array<{ changed: boolean }>>`
      WITH updated AS (
        UPDATE conversation_sales_context_states_v1 AS state
        SET selected_offering_code = COALESCE(${course || null}::text, state.selected_offering_code),
            selected_payment_plan = COALESCE(${plan ?? null}::text, state.selected_payment_plan),
            stage = CASE
              WHEN state.stage IN ('payment_link_sent', 'handoff', 'closed') THEN state.stage
              WHEN ${plan ?? null}::text IS NOT NULL THEN 'plan_selected'
              WHEN ${input.course ?? null}::text IS NOT NULL THEN 'course_selected'
              ELSE state.stage
            END,
            version = state.version + 1,
            updated_at = now()
        WHERE state.workspace_id = ${workspace.id}::uuid
          AND state.conversation_id = ${input.conversationId}::uuid
          AND state.contact_id = ${input.contactId}::uuid
          AND (
            (${course || null}::text IS NOT NULL AND state.selected_offering_code IS DISTINCT FROM ${course || null}::text)
            OR (${plan ?? null}::text IS NOT NULL AND state.selected_payment_plan IS DISTINCT FROM ${plan ?? null}::text)
          )
        RETURNING state.*
      ), conversation_event AS (
        INSERT INTO conversation_sales_context_state_events_v1 (
          workspace_id, conversation_id, contact_id, state_version, source_turn_id,
          selected_offering_code, selected_payment_plan, stage,
          call_preference, call_offer_status, call_offer_count, awaiting_reply,
          payment_reported_at, human_review_requested_at, consecutive_technical_fallbacks
        )
        SELECT
          workspace_id, conversation_id, contact_id, version, NULL,
          selected_offering_code, selected_payment_plan, stage,
          call_preference, call_offer_status, call_offer_count, awaiting_reply,
          payment_reported_at, human_review_requested_at, consecutive_technical_fallbacks
        FROM updated
        ON CONFLICT DO NOTHING
      ), updated_sales AS (
        UPDATE sales_context_states AS state
        SET conversation_id = ${input.conversationId}::uuid,
            selected_offering_code = COALESCE(${course || null}::text, state.selected_offering_code),
            selected_payment_plan = COALESCE(${plan ?? null}::text, state.selected_payment_plan),
            stage = CASE
              WHEN state.stage IN ('payment_link_sent', 'handoff', 'closed') THEN state.stage
              WHEN ${plan ?? null}::text IS NOT NULL THEN 'plan_selected'
              WHEN ${input.course ?? null}::text IS NOT NULL THEN 'course_selected'
              ELSE state.stage
            END,
            version = state.version + 1,
            updated_at = now()
        WHERE state.workspace_id = ${workspace.id}::uuid
          AND state.contact_id = ${input.contactId}::uuid
          AND (
            state.conversation_id IS DISTINCT FROM ${input.conversationId}::uuid
            OR (${course || null}::text IS NOT NULL AND state.selected_offering_code IS DISTINCT FROM ${course || null}::text)
            OR (${plan ?? null}::text IS NOT NULL AND state.selected_payment_plan IS DISTINCT FROM ${plan ?? null}::text)
          )
        RETURNING state.*
      ), sales_event AS (
        INSERT INTO sales_context_state_events (
          workspace_id, contact_id, state_version, source_turn_id,
          selected_offering_code, selected_payment_plan, stage
        )
        SELECT
          workspace_id, contact_id, version, source_turn_id,
          selected_offering_code, selected_payment_plan, stage
        FROM updated_sales
        ON CONFLICT DO NOTHING
      )
      SELECT EXISTS(SELECT 1 FROM updated) AS changed
    `;
    return { recorded: changed[0]?.changed ?? false };
  }

  async requestAgentAPaymentLink(input: Parameters<RetellOrchestrationStore['requestAgentAPaymentLink']>[0]) {
    if (!this.options.sendOutbound) return { sent: false, reference: null, reason: 'OUTBOUND_UNAVAILABLE' };
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) return { sent: false, reference: null, reason: 'CONTACT_UNAVAILABLE' };
    if (workspace.route_current === false) return {sent:false,reference:null,reason:'WHATSAPP_SCHEDULE_OWNER_CHANGED'};
    if (workspace.conversation_id !== input.conversationId) {
      return { sent: false, reference: null, reason: 'CONVERSATION_MISMATCH' };
    }
    const [{ loadContactRegistrationIdentityV1 }, { loadPaymentContactRequirementsV1 }] = await Promise.all([
      import('@/lib/repositories/contact-intake.repository'),
      import('@/lib/repositories/call-intake-readiness.repository'),
    ]);
    const contactRejection = async (db: SqlExecutor): Promise<string | null> => {
      const registration = await loadContactRegistrationIdentityV1(input.contactId, db);
      const identity = registration.name ? splitFullName(registration.name) : null;
      if (!identity?.nombre.trim() || !identity.apellido.trim()) return 'CONTACT_NAME_REQUIRED';
      if (!registration.email?.trim()) return 'CONTACT_EMAIL_REQUIRED';
      // A dictated email alone never authorizes a payment link.
      return (await loadPaymentContactRequirementsV1(input.contactId, db)).length > 0
        ? 'CONTACT_EMAIL_WRITTEN_REQUIRED' : null;
    };
    const precheck = await contactRejection(this.db);
    if (precheck) return { sent: false, reference: null, reason: precheck };
    const offerings = await this.db<Array<{ id: string; code: string; display_name: string }>>`
      SELECT o.id, o.code, o.display_name
      FROM offerings AS o
      WHERE o.workspace_id = ${workspace.id}::uuid
        AND o.code = ${input.course}
        AND o.status = 'active'
    `;
    const offering = offerings[0];
    if (!offering) return { sent: false, reference: null, reason: 'COURSE_UNAVAILABLE' };
    const hasDirectIdentity = input.promotionCycleId !== undefined
      || input.acceptedOfferVersion !== undefined || input.acceptPromotion !== undefined;
    if (hasDirectIdentity) {
      if (!input.promotionCode || !input.promotionCycleId || !input.acceptedOfferVersion || input.acceptPromotion !== true) {
        return { sent: false, reference: null, reason: 'PROMOTION_NOT_AUTHORIZED' };
      }
    }
    const paymentLinkResolver = this.options.paymentLinkResolver ?? createConfigPaymentLinkResolver();
    let checkout: {
      readonly payment: Awaited<ReturnType<typeof reservePaymentLink>>;
      readonly planCode: PaymentPlanCode;
      readonly voiceBonusOfferings: ReadonlyArray<{ readonly code: string; readonly displayName: string }>;
      readonly usedVoicePackage: boolean;
    };
    const idempotencyKey = `retell-payment-link:${workspace.id}:${input.callId}`;
    try {
      checkout = await this.db.begin(async (tx) => {
        // Shared order with support and checkout: contact → sales context → sale.
        await lockSupportContactV1(tx, input.contactId);
        const contactReason = await contactRejection(tx);
        if (contactReason) throw new PaymentLinkReservationError(contactReason);
        await tx`SELECT conversation_id FROM conversation_sales_context_states_v1
          WHERE workspace_id=${workspace.id}::uuid AND contact_id=${input.contactId}::uuid
            AND conversation_id=${input.conversationId}::uuid FOR UPDATE`;
        const [existingVoicePackage] = input.promotionalCourses === undefined
          ? await tx<Array<{ id: string; bonus_codes: string[] }>>`SELECT package.id,package.bonus_codes
              FROM payments payment
              JOIN voice_checkout_packages_v4 package ON package.id=payment.voice_checkout_package_id
              WHERE payment.workspace_id=${workspace.id}::uuid AND payment.contact_id=${input.contactId}::uuid
                AND payment.source_conversation_id=${input.conversationId}::uuid
                AND payment.offering_id=${offering.id}::uuid
                AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions retired WHERE retired.payment_id=payment.id)
              ORDER BY payment.created_at DESC LIMIT 1`
          : [];
        const promotionalCourses = input.promotionalCourses ?? existingVoicePackage?.bonus_codes;
        const resolvedPaymentPlan = resolveRetellPaymentPlanRequest(
          input.paymentPlan,
          workspace.selected_payment_plan,
        );
        const planCode = resolvedPaymentPlan.ok
          ? resolvedPaymentPlan.planCode
          : resolvedPaymentPlan.reason === 'PLAN_SELECTION_CONFLICT'
            && promotionalCourses !== undefined && input.paymentPlan !== 'cuotas'
            ? input.paymentPlan
            : null;
        if (!planCode) {
          throw new PaymentLinkReservationError(resolvedPaymentPlan.ok
            ? 'PLAN_SELECTION_REQUIRED'
            : resolvedPaymentPlan.reason);
        }
        const configuredUrl = paymentLinkResolver.resolve(planCode);
        if (!configuredUrl) throw new PaymentLinkReservationError('PAYMENT_LINK_NOT_CONFIGURED');
        const selection = await this.recordConfirmedSelectionInTransaction(tx, workspace, {
          callId: input.callId, contactId: input.contactId, conversationId: input.conversationId,
          workspaceSlug: input.workspaceSlug, course: input.course, paymentPlan: planCode,
        });
        if (!selection.recorded && selection.reason) throw new PaymentLinkReservationError(selection.reason);
        if (promotionalCourses !== undefined) {
          const retainedVoicePromotionCode = existingVoicePackage
            ? `voice_v4_${existingVoicePackage.id.replaceAll('-','')}`
            : null;
          if (hasDirectIdentity || (input.promotionCode !== undefined
            && input.promotionCode !== retainedVoicePromotionCode)) {
            throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
          }
          const voice = await reserveVoicePromotionCheckoutV4(tx,{
            call_id:input.callId,workspace_id:workspace.id,contact_id:input.contactId,
            conversation_id:input.conversationId,paid_offering_id:offering.id,
            paid_offering_code:offering.code,plan_code:planCode,
            payment_link_url:configuredUrl,promotional_course_codes:promotionalCourses,
          });
          return {
            payment:{payment_id:voice.payment_id,status:voice.status,url:voice.url},
            planCode,
            voiceBonusOfferings:voice.bonus_offerings,
            usedVoicePackage:true,
          };
        }
        const [direct] = await tx<Array<{
          promotion_code: string; promotion_cycle_id: string; offer_version: number;
          status: string; bonus_snapshot_sealed_at: Date | null; superseded: boolean;
        }>>`SELECT p.promotion_code,o.promotion_cycle_id,o.offer_version,o.status,o.bonus_snapshot_sealed_at,
            EXISTS(SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=o.payment_id) AS superseded
          FROM promotion_offers o JOIN promotions p ON p.id=o.promotion_id
          WHERE o.workspace_id=${workspace.id}::uuid AND o.contact_id=${input.contactId}::uuid
            AND o.conversation_id=${input.conversationId}::uuid AND o.paid_offering_id=${offering.id}::uuid
            AND o.package_mode='direct' AND o.status IN ('offered','accepted','attached')
          ORDER BY o.created_at DESC LIMIT 1 FOR UPDATE OF o`;
        if (direct?.superseded) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
        let promotionCode = input.promotionCode;
        let promotionCycleId = input.promotionCycleId;
        let acceptedOfferVersion = input.acceptedOfferVersion;
        if (direct && !hasDirectIdentity) {
          if (promotionCode) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
          if (direct.status === 'offered') throw new PaymentLinkReservationError('PROMOTION_ACCEPTANCE_REQUIRED');
          if (!direct.bonus_snapshot_sealed_at) throw new PaymentLinkReservationError('PROMOTION_NOT_AUTHORIZED');
          // Honor a sealed obligation even if the model omitted every promotion field.
          promotionCode = direct.promotion_code;
          promotionCycleId = direct.promotion_cycle_id;
          acceptedOfferVersion = direct.offer_version;
        }
        if (hasDirectIdentity) {
          const accepted = await acceptDirectCourseBonusByVoiceV1(tx, {
            workspace_id: workspace.id, contact_id: input.contactId, conversation_id: input.conversationId,
            paid_offering_code: input.course, source_turn_id: workspace.source_turn_id, call_id: input.callId,
            promotion_code: input.promotionCode!, promotion_cycle_id: input.promotionCycleId!,
            expected_offer_version: input.acceptedOfferVersion!,
          });
          if (!accepted.ok) throw new PaymentLinkReservationError(accepted.reason);
        }
        const payment = await reservePaymentLink(tx, {
          workspace_id: workspace.id,
          contact_id: input.contactId,
          offering_id: offering.id,
          conversation_id: input.conversationId,
          plan_code: planCode,
          idempotency_key: idempotencyKey,
          payment_link_url: configuredUrl,
          ...(promotionCode ? {
            promotion_code: promotionCode,
            promotion_channel: 'voice' as const,
            ...(promotionCycleId ? {
              promotion_cycle_id: promotionCycleId,
              accepted_offer_version: acceptedOfferVersion,
            } : {}),
          } : {}),
        });
        return { payment, planCode, voiceBonusOfferings:[], usedVoicePackage:false };
      });
    } catch (error) {
      if (error instanceof PaymentLinkReservationError) {
        return { sent: false, reference: null, reason: error.code };
      }
      throw error;
    }
    const { payment, planCode, voiceBonusOfferings, usedVoicePackage } = checkout;
    const url = payment.url;
    const presentation = PAYMENT_PLAN_PRESENTATIONS[planCode];
    const included = voiceBonusOfferings.length===0 ? ''
      : `\n\nEl pack incluye también: ${voiceBonusOfferings.map((bonus)=>bonus.displayName).join(', ')}.`;
    const text = `Te dejo el link para inscribirte en ${offering.display_name} con la opción de ${presentation.label}: ${url}${included}\n\nCuando completes el pago, avísame por acá.`;
    const sent = await this.options.sendOutbound({
      workspaceId: workspace.id,
      contactId: input.contactId,
      conversationId: input.conversationId,
      ...(workspace.whatsapp_route && ['meta','botpress'].includes(workspace.whatsapp_route.owner) ? {expectedWhatsAppRoute:workspace.whatsapp_route} : {}),
      text,
      authorizedEgress: buildAuthorizedEgress({
        content: text,
        authorized_urls: [url],
        protected_facts: protectedFactsInContentV1(text),
      }),
      idempotencyKey: usedVoicePackage
        ? `agent-a:retell-payment-link:${payment.payment_id}`
        : `agent-a:retell-payment-link:${input.callId}`,
      purpose: 'transactional',
    });
    logger.info({
      event: 'retell.payment_link.outcome',
      call_id: input.callId,
      lead_id: input.contactId,
      conversation_id: input.conversationId,
      channel: sent.channel,
      delivery_id: sent.deliveryId,
      provider_message_id: sent.providerMessageId,
      outcome: sent.outcome,
      error_code: sent.reason,
    });
    if (sent.outcome !== 'sent') {
      return {
        sent: false,
        reference: sent.deliveryId,
        channel: sent.channel,
        reason: sent.reason ?? 'OUTBOUND_UNAVAILABLE',
      };
    }

    // The delivery key is call-scoped. If Retell replays the tool with a
    // different course/plan, sendOutbound returns the original delivery; do
    // not rewrite commercial state to describe a link that was never sent.
    if (sent.deliveryId) {
      const delivered = await this.db<Array<{ content: string }>>`
        SELECT message.content
        FROM outbound_deliveries AS delivery
        JOIN messages AS message ON message.id = delivery.message_id
        WHERE delivery.id = ${sent.deliveryId}::uuid
        LIMIT 1
      `;
      if (delivered[0] && delivered[0].content !== text) {
        return {
          sent: false,
          reference: sent.deliveryId,
          channel: sent.channel,
          reason: 'PAYMENT_LINK_ALREADY_SENT',
        };
      }
    }

    const current = await this.recordPaymentLinkSelection({
      workspaceId: workspace.id,
      conversationId: input.conversationId,
      contactId: input.contactId,
      course: input.course,
      plan: planCode,
      paymentId: payment.payment_id,
      checkoutUrl: payment.url,
    });
    if (!current) return {
      sent: false, reference: sent.deliveryId, channel: sent.channel, reason: 'PAYMENT_LINK_STALE',
    };
    return { sent: true, reference: sent.deliveryId, channel: sent.channel };
  }

  async verifyPayment(input: Parameters<RetellOrchestrationStore['verifyPayment']>[0]) {
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) return { found: false as const, reason: 'PAYMENT_NOT_FOUND' };
    const rows = input.reference
      ? await this.db<Array<{ status: string }>>`
          SELECT p.status
          FROM payments AS p
          JOIN offerings AS o
            ON o.id = p.offering_id
           AND o.workspace_id = p.workspace_id
           AND o.code = ${workspace.course_code}
          WHERE p.workspace_id = ${workspace.id}::uuid
            AND p.contact_id = ${input.contactId}::uuid
            AND (p.id::text = ${input.reference} OR p.provider_session_id = ${input.reference})
          ORDER BY p.created_at DESC LIMIT 1
        `
      : await this.db<Array<{ status: string }>>`
          SELECT p.status
          FROM payments AS p
          JOIN offerings AS o
            ON o.id = p.offering_id
           AND o.workspace_id = p.workspace_id
           AND o.code = ${workspace.course_code}
          WHERE p.workspace_id = ${workspace.id}::uuid
            AND p.contact_id = ${input.contactId}::uuid
          ORDER BY p.created_at DESC LIMIT 1
        `;
    return rows[0]
      ? { found: true as const, state: rows[0].status }
      : { found: false as const, reason: 'PAYMENT_NOT_FOUND' };
  }

  async sendMaterial(input: Parameters<RetellOrchestrationStore['sendMaterial']>[0]) {
    if (!this.options.sendOutbound) return { sent: false, reference: null, reason: 'OUTBOUND_UNAVAILABLE' };
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) return { sent: false, reference: null, reason: 'CONTACT_UNAVAILABLE' };
    if (workspace.route_current === false) return {sent:false,reference:null,reason:'WHATSAPP_SCHEDULE_OWNER_CHANGED'};
    if (workspace.conversation_id !== input.conversationId) {
      return { sent: false, reference: null, reason: 'CONVERSATION_MISMATCH' };
    }
    const isCourseMaterial = input.type === 'temario' || input.type === 'testimonios';
    const course = isCourseMaterial ? input.course ?? workspace.course_code : input.course;
    if (isCourseMaterial && course) {
      const [active] = await this.db`SELECT 1 FROM offerings WHERE workspace_id=${workspace.id}::uuid
        AND code=${course} AND offering_type='course' AND status='active'`;
      if (!active) return { sent: false, reference: null, reason: 'MATERIAL_UNAVAILABLE' };
    }
    if (input.type === 'temario' && !course) return { sent: false, reference: null, reason: 'MATERIAL_UNAVAILABLE' };
    // The full catalog is generated only on explicit request by the voice tool.
    // Never substitute a course syllabus or a model-provided URL for it.
    const rows = input.type === 'catalogo'
      ? await this.db<Array<{ id: string; content: string; metadata: Record<string, unknown> }>>`
        SELECT 'catalogo' AS id, 'Diplomados disponibles en Studyx' || chr(10) || chr(10) ||
          string_agg('• ' || display_name, chr(10) ORDER BY display_name, code) AS content,
          '{"protected_facts":[{"kind":"certification","value":"diploma"},{"kind":"modality","value":"online"}]}'::jsonb AS metadata
        FROM offerings WHERE workspace_id = ${workspace.id}::uuid
          AND status = 'active' AND offering_type = 'course' AND btrim(display_name) <> ''
        HAVING count(*) > 0`
      : await this.db<Array<{ id: string; content: string; metadata: Record<string, unknown> }>>`
      SELECT ks.id, ks.content, ks.metadata
      FROM knowledge_sources AS ks
      WHERE ks.workspace_id = ${workspace.id}::uuid
        AND ks.status = 'active'
        AND ks.metadata ->> 'material_type' = ${input.type}
        AND (CASE WHEN ${isCourseMaterial} THEN (ks.metadata ->> 'course_code') IS NOT DISTINCT FROM ${course || null}::text
            ELSE (${course ?? null}::text IS NULL OR ks.metadata ->> 'course_code' = ${course ?? null}) END)
      ORDER BY ks.updated_at DESC, ks.id
      LIMIT 1
    `;
    // An invalid configured source must still fail authorization, never bypass it.
    const asset = rows[0] ?? (input.type === 'temario' || input.type === 'testimonios'
      ? officialVoiceMaterial(input.type, course ?? '') : null);
    if (!asset || asset.content.trim().length === 0) return { sent: false, reference: null, reason: 'MATERIAL_UNAVAILABLE' };
    const authorized = buildRetellMaterialAuthorization(asset.content, asset.metadata);
    if (!authorized) return { sent: false, reference: null, reason: 'MATERIAL_UNAVAILABLE' };
    const sent = await this.options.sendOutbound({
      workspaceId: workspace.id,
      contactId: input.contactId,
      conversationId: input.conversationId,
      ...(workspace.whatsapp_route && ['meta','botpress'].includes(workspace.whatsapp_route.owner) ? {expectedWhatsAppRoute:workspace.whatsapp_route} : {}),
      text: authorized.content,
      authorizedEgress: authorized.manifest,
      idempotencyKey: `retell:material:${input.callId}:${asset.id}`,
      purpose: 'support',
    });
    return sent.outcome === 'sent'
      ? { sent: true, reference: sent.deliveryId, channel: sent.channel }
      : {
          sent: false,
          reference: sent.deliveryId,
          channel: sent.channel,
          reason: sent.reason ?? 'OUTBOUND_UNAVAILABLE',
        };
  }

  async requestHumanHandoff(input: Parameters<RetellOrchestrationStore['requestHumanHandoff']>[0]) {
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) throw new Error('CONTACT_UNAVAILABLE');
    const rows = await this.db<Array<{ id: string; available: boolean | null }>>`
      INSERT INTO retell_handoff_requests (
        workspace_id, contact_id, call_id, reason, detail, urgency, available
      )
      SELECT ${workspace.id}::uuid, ${input.contactId}::uuid, ${input.callId}::uuid,
             ${input.reason}, ${input.detail}, ${input.urgency},
             CASE WHEN (w.metadata ->> 'human_available') IN ('true', 'false')
                  THEN (w.metadata ->> 'human_available')::boolean ELSE NULL END
      FROM workspaces AS w
      WHERE w.id = ${workspace.id}::uuid
      ON CONFLICT (workspace_id, contact_id, call_id)
      DO UPDATE SET updated_at = now()
      RETURNING id, available
    `;
    if (!rows[0]) throw new Error('HANDOFF_UNAVAILABLE');
    return { requestId: rows[0].id, available: rows[0].available };
  }

  async scheduleFollowup(input: Parameters<RetellOrchestrationStore['scheduleFollowup']>[0]) {
    const workspace = await this.workspaceForContact(input.workspaceSlug, input.contactId, input.callId);
    if (!workspace) throw new Error('CONTACT_UNAVAILABLE');
    if (workspace.route_current === false) throw new Error('WHATSAPP_SCHEDULE_OWNER_CHANGED');
    const scheduledAt = resolveRetellFollowupTimestamp(input.whenText);
    const { resolveOwnedWhatsAppRoute } = await import('@/features/messaging/adapters/whatsapp-owned-outbound');
    const route = await resolveOwnedWhatsAppRoute(this.db,{workspaceId:workspace.id,contactId:input.contactId,conversationId:workspace.conversation_id} as Parameters<typeof resolveOwnedWhatsAppRoute>[1],'followup');
    let available = false;
    try {
      if (route && route !== 'hold' && route.owner === 'meta') {
        const direct = loadMessagingChannelsConfig().whatsapp;
        available = process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true' && direct?.phoneNumberId === route.scope.phoneNumberId
          && process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() === route.scope.wabaId;
      } else if (!route || (route !== 'hold' && route.owner === 'botpress')) available = !!loadBotpressManagedMessagingConfig();
    } catch { /* Missing owner configuration cannot create an executable appointment. */ }

    if (input.confirmedByCustomer && input.channel === 'llamada' && callAppointmentsEnabled()
      && scheduledAt && available) {
      const template = appointmentTemplateConfig();
      const [appointment] = await this.db<Array<{
        id: string; scheduled_at: string; when_text: string; reason: string; appointment_state: string;
      }>>`
        INSERT INTO retell_followup_requests AS prior (
          workspace_id, contact_id, call_id, when_text, channel, reason, scheduled_at,
          needs_resolution, appointment_revision, appointment_state
        )
        SELECT ${workspace.id}::uuid, ${input.contactId}::uuid, cs.id, ${input.whenText},
          'llamada', ${input.reason}, ${scheduledAt}::timestamptz, false, 1, 'planned'
        FROM call_sessions cs
        JOIN contacts contact ON contact.id = cs.contact_id AND contact.deleted_at IS NULL
          AND contact.lifecycle_status = 'active' AND contact.status <> 'inactivo'
        JOIN conversations conv ON conv.id = cs.conversation_id AND conv.contact_id = cs.contact_id
          AND conv.channel = 'whatsapp' AND conv.status = 'open'
        JOIN channel_threads thread ON thread.id = conv.channel_thread_id AND thread.provider IN ('botpress','whatsapp_cloud')
          AND thread.unusable_at IS NULL AND (NULLIF(thread.metadata->>'botpress_conversation_id', '') IS NOT NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id))
        LEFT JOIN channel_account_thread_bindings binding ON binding.canonical_thread_id = thread.id
          AND binding.workspace_id = cs.workspace_id AND binding.contact_id = cs.contact_id
        JOIN contact_channel_permissions permission ON permission.contact_id = cs.contact_id
          AND permission.channel = 'whatsapp' AND permission.consent_status <> 'revoked'
        WHERE cs.id = ${input.callId}::uuid AND cs.workspace_id = ${workspace.id}::uuid
          AND (binding.canonical_thread_id IS NOT NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.workspace_id=cs.workspace_id AND si.contact_id=cs.contact_id))
          AND ${scheduledAt}::timestamptz > now()
          AND NOT EXISTS (
            SELECT 1 FROM contact_channel_permissions AS denied WHERE denied.contact_id = cs.contact_id
              AND denied.consent_status = 'revoked'
          )
          AND (${scheduledAt}::timestamptz + make_interval(mins => ${CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES}) < CASE WHEN ${!!route} THEN ${route && route !== 'hold' ? route.windowExpiresAt : null}::timestamptz ELSE permission.reply_window_expires_at END
            OR COALESCE((SELECT si.phone_number_id FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id),binding.bot_phone_number_id) = ${template?.botPhoneNumberId ?? null})
        ON CONFLICT (workspace_id, contact_id, call_id) DO UPDATE SET
          when_text = EXCLUDED.when_text, channel = 'llamada', reason = EXCLUDED.reason,
          scheduled_at = EXCLUDED.scheduled_at, needs_resolution = false,
          appointment_revision = CASE WHEN prior.appointment_state <> 'legacy' AND prior.scheduled_at = EXCLUDED.scheduled_at
            THEN prior.appointment_revision ELSE prior.appointment_revision + 1 END,
          appointment_state = CASE WHEN prior.appointment_state <> 'legacy' AND prior.scheduled_at = EXCLUDED.scheduled_at
            THEN prior.appointment_state ELSE 'planned' END,
          reminder_text = CASE WHEN prior.scheduled_at = EXCLUDED.scheduled_at THEN prior.reminder_text ELSE NULL END,
          reminder_uses_template = CASE WHEN prior.scheduled_at = EXCLUDED.scheduled_at THEN prior.reminder_uses_template ELSE NULL END,
          reminder_delivery_id = CASE WHEN prior.scheduled_at = EXCLUDED.scheduled_at THEN prior.reminder_delivery_id ELSE NULL END,
          appointment_reason = CASE WHEN prior.scheduled_at = EXCLUDED.scheduled_at THEN prior.appointment_reason ELSE NULL END,
          updated_at = now()
        WHERE COALESCE(prior.reminder_lease_until, '-infinity'::timestamptz) <= now()
          AND prior.appointment_state <> 'reserved'
        RETURNING id, scheduled_at::text, when_text, reason, appointment_state
      `;
      if (appointment) return {
        requestId: appointment.id, scheduledAt, whenText: appointment.when_text,
        channel: 'llamada' as const, reason: appointment.reason,
        needsResolution: !['planned', 'queued', 'reminded'].includes(appointment.appointment_state),
        executable: ['planned', 'queued', 'reminded'].includes(appointment.appointment_state),
      };
    }
    if (input.confirmedByCustomer && callAppointmentsEnabled()) {
      // A later confirmed channel/time supersedes the previous plan even if
      // the new follow-up cannot be executed automatically in this environment.
      await this.db`
        UPDATE retell_followup_requests SET appointment_state = 'cancelled',
          appointment_reason = 'REPLACED_WITHOUT_AUTOMATION', updated_at = now()
        WHERE workspace_id = ${workspace.id}::uuid AND contact_id = ${input.contactId}::uuid
          AND call_id = ${input.callId}::uuid AND appointment_state IN ('planned', 'queued', 'reminded')
          AND (scheduled_at IS DISTINCT FROM ${scheduledAt}::timestamptz OR channel <> ${input.channel})
      `;
    }
    const rows = await this.db<Array<{
      id: string;
      scheduled_at: string | null;
      needs_resolution: boolean;
      when_text: string;
      channel: 'llamada' | 'whatsapp';
      reason: string;
    }>>`
      INSERT INTO retell_followup_requests (
        workspace_id, contact_id, call_id, when_text, channel, reason,
        scheduled_at, needs_resolution
      ) VALUES (
        ${workspace.id}::uuid, ${input.contactId}::uuid, ${input.callId}::uuid,
        ${input.whenText}, ${input.channel}, ${input.reason},
        ${scheduledAt}::timestamptz, ${scheduledAt === null}
      )
      ON CONFLICT (workspace_id, contact_id, call_id)
      DO UPDATE SET updated_at = now()
      RETURNING id, scheduled_at, needs_resolution, when_text, channel, reason
    `;
    if (!rows[0]) throw new Error('FOLLOWUP_UNAVAILABLE');
    return {
      requestId: rows[0].id,
      scheduledAt: rows[0].scheduled_at,
      needsResolution: rows[0].needs_resolution || input.confirmedByCustomer === true,
      whenText: rows[0].when_text,
      channel: rows[0].channel,
      reason: rows[0].reason,
      executable: false,
    };
  }

  private async workspaceForContact(
    workspaceSlug: string,
    contactId: string,
    callId: string,
    db: SqlExecutor = this.db,
  ) {
    const rows = await db<Array<{
      id: string;
      slug: string;
      metadata: Record<string, unknown> | null;
      conversation_id: string;
      course_code: string;
      selected_payment_plan: PaymentPlanCode | null;
      contact_name: string | null;
      contact_email: string | null;
      source_turn_id: string;
      source_conversation_version: number;
      state_version: number;
      whatsapp_route: {owner:'meta'|'botpress';revision:number} | null;
      route_current: boolean;
    }>>`
      SELECT w.id, w.slug, w.metadata, cs.conversation_id, cs.source_turn_id, cs.whatsapp_route, studyx_private.followup_route_current(cs.conversation_id,cs.whatsapp_route) AS route_current,
             source.conversation_seq AS source_conversation_version,
             state.version AS state_version,
             contact.name AS contact_name, contact.email AS contact_email,
             state.selected_payment_plan,
             COALESCE(
               NULLIF(btrim(state.selected_offering_code), ''),
               NULLIF(btrim(cs.context_snapshot ->> 'curso_interes'), ''),
               ''
             ) AS course_code
      FROM call_sessions AS cs
      JOIN workspaces AS w ON w.id = cs.workspace_id
      JOIN messages AS source ON source.id = cs.source_turn_id
      JOIN contacts AS contact ON contact.id = cs.contact_id AND contact.deleted_at IS NULL
      JOIN workspace_contacts AS wc
        ON wc.workspace_id = cs.workspace_id
       AND wc.contact_id = cs.contact_id
       AND wc.lifecycle_status = 'active'
      JOIN conversation_sales_context_states_v1 AS state
        ON state.workspace_id = cs.workspace_id
       AND state.conversation_id = cs.conversation_id
       AND state.contact_id = cs.contact_id
      WHERE cs.id = ${callId}::uuid
        AND cs.provider = 'retell'
        AND w.slug = ${workspaceSlug}
        AND w.status = 'active'
        AND cs.contact_id = ${contactId}::uuid
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  private async recordPaymentLinkSelection(input: {
    readonly workspaceId: string;
    readonly conversationId: string;
    readonly contactId: string;
    readonly course: string;
    readonly plan: PaymentPlanCode;
    readonly paymentId: string;
    readonly checkoutUrl: string;
  }): Promise<boolean> {
    // Course/plan can return to the same values after a newer selection.
    // Revalidate the exact checkout under the same locks used by selection
    // and supersession before changing any commercial projection.
    return this.db.begin(async (tx) => {
      const [state] = await tx<Array<{ selected_offering_code: string | null; selected_payment_plan: string | null }>>`
        SELECT selected_offering_code,selected_payment_plan FROM conversation_sales_context_states_v1
        WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid
          AND conversation_id=${input.conversationId}::uuid FOR UPDATE`;
      if (state?.selected_offering_code !== input.course || state.selected_payment_plan !== input.plan) return false;
      const [payment] = await tx`SELECT p.id FROM payments p JOIN offerings paid ON paid.id=p.offering_id
        WHERE p.id=${input.paymentId}::uuid AND p.workspace_id=${input.workspaceId}::uuid
          AND p.contact_id=${input.contactId}::uuid AND p.source_conversation_id=${input.conversationId}::uuid
          AND paid.workspace_id=p.workspace_id AND paid.code=${input.course}
          AND p.plan_code=${input.plan} AND p.checkout_url=${input.checkoutUrl}
          AND p.status NOT IN ('paid','refunded','failed','expired')
          AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=p.id)
          AND p.id=(SELECT candidate.id FROM payments candidate
            WHERE candidate.workspace_id=p.workspace_id AND candidate.contact_id=p.contact_id
              AND candidate.source_conversation_id=p.source_conversation_id
            ORDER BY candidate.created_at DESC,candidate.id DESC LIMIT 1)
        FOR UPDATE OF p`;
      if (!payment) return false;
      await tx`
      WITH updated AS (
        UPDATE conversation_sales_context_states_v1 AS state
        SET stage = 'payment_link_sent',
            awaiting_reply = 'payment_confirmation',
            version = state.version + 1,
            updated_at = now()
        WHERE state.workspace_id = ${input.workspaceId}::uuid
          AND state.conversation_id = ${input.conversationId}::uuid
          AND state.contact_id = ${input.contactId}::uuid
          AND state.selected_offering_code = ${input.course}
          AND state.selected_payment_plan = ${input.plan}
          AND (
            state.stage IS DISTINCT FROM 'payment_link_sent'
            OR state.awaiting_reply IS DISTINCT FROM 'payment_confirmation'
          )
        RETURNING state.*
      ), conversation_event AS (
        INSERT INTO conversation_sales_context_state_events_v1 (
          workspace_id, conversation_id, contact_id, state_version, source_turn_id,
          selected_offering_code, selected_payment_plan, stage,
          call_preference, call_offer_status, call_offer_count, awaiting_reply,
          payment_reported_at, human_review_requested_at, consecutive_technical_fallbacks
        )
        SELECT
          workspace_id, conversation_id, contact_id, version, NULL,
          selected_offering_code, selected_payment_plan, stage,
          call_preference, call_offer_status, call_offer_count, awaiting_reply,
          payment_reported_at, human_review_requested_at, consecutive_technical_fallbacks
        FROM updated
        ON CONFLICT DO NOTHING
        RETURNING 1
      ), updated_sales AS (
        UPDATE sales_context_states AS state
        SET stage = 'payment_link_sent',
            version = state.version + 1,
            updated_at = now()
        WHERE state.workspace_id = ${input.workspaceId}::uuid
          AND state.contact_id = ${input.contactId}::uuid
          AND state.conversation_id = ${input.conversationId}::uuid
          AND state.selected_offering_code = ${input.course}
          AND state.selected_payment_plan = ${input.plan}
          AND state.stage IS DISTINCT FROM 'payment_link_sent'
          AND EXISTS (SELECT 1 FROM updated)
        RETURNING state.*
      )
      INSERT INTO sales_context_state_events (
        workspace_id, contact_id, state_version, source_turn_id,
        selected_offering_code, selected_payment_plan, stage
      )
      SELECT
        workspace_id, contact_id, version, source_turn_id,
        selected_offering_code, selected_payment_plan, stage
      FROM updated_sales
      ON CONFLICT DO NOTHING
    `;
      return true;
    });
  }
}

type RetellPaymentPlanRequestResolution =
  | { readonly ok: true; readonly planCode: PaymentPlanCode }
  | { readonly ok: false; readonly reason: 'PLAN_SELECTION_REQUIRED' | 'PLAN_SELECTION_CONFLICT' };

export function resolveRetellPaymentPlanRequest(
  requested: RetellPaymentPlanRequest,
  durableSelection: PaymentPlanCode | null,
): RetellPaymentPlanRequestResolution {
  if (requested !== 'cuotas') {
    if (durableSelection !== null && durableSelection !== requested) {
      return { ok: false, reason: 'PLAN_SELECTION_CONFLICT' };
    }
    return { ok: true, planCode: requested };
  }
  return durableSelection === 'monthly_12' || durableSelection === 'monthly_6'
    ? { ok: true, planCode: durableSelection }
    : { ok: false, reason: 'PLAN_SELECTION_REQUIRED' };
}

/** ISO timestamps with an explicit offset are deterministic; local/free text is not. */
export function resolveRetellFollowupTimestamp(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return null;
  const datePart = value.slice(0, 10);
  const [year, month, day] = datePart.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function retellPaymentPlanIsSupported(
  plan: 'contado' | 'cuotas',
  checkoutMode: 'payment' | 'subscription',
  billingInterval: string | null,
): boolean {
  return plan === 'contado'
    ? checkoutMode === 'payment' && billingInterval === 'one_time'
    : checkoutMode === 'subscription' && billingInterval === 'monthly';
}

type RetellPaymentPlanResolution =
  | { readonly ok: true; readonly planCode: PaymentPlanCode }
  | { readonly ok: false; readonly reason: 'PAYMENT_PLAN_UNAVAILABLE' | 'PLAN_SELECTION_REQUIRED' };

/**
 * Resolves Retell's coarse enum against the owner-approved canonical options.
 * A StudyX `custom` offering has no billing interval semantics to infer from;
 * its workspace metadata is the authority. For legacy offerings without that
 * metadata, retain the existing checkout-mode/interval compatibility.
 */
export function resolveRetellPaymentPlan(
  plan: 'contado' | 'cuotas',
  checkoutMode: 'payment' | 'subscription',
  billingInterval: string | null,
  configuredOptions: readonly Pick<PaymentOptionView, 'code'>[] = [],
): RetellPaymentPlanResolution {
  if (billingInterval === 'custom') {
    if (checkoutMode !== 'payment') return { ok: false, reason: 'PAYMENT_PLAN_UNAVAILABLE' };
    if (plan === 'contado') {
      return configuredOptions.some((option) => option.code === 'one_time')
        ? { ok: true, planCode: 'one_time' }
        : { ok: false, reason: 'PAYMENT_PLAN_UNAVAILABLE' };
    }
    return configuredOptions.some((option) => (
      option.code === 'monthly_12' || option.code === 'monthly_6'
    ))
      ? { ok: false, reason: 'PLAN_SELECTION_REQUIRED' }
      : { ok: false, reason: 'PAYMENT_PLAN_UNAVAILABLE' };
  }

  if (!retellPaymentPlanIsSupported(plan, checkoutMode, billingInterval)) {
    return { ok: false, reason: 'PAYMENT_PLAN_UNAVAILABLE' };
  }
  return plan === 'contado'
    ? { ok: true, planCode: 'one_time' }
    : { ok: false, reason: 'PLAN_SELECTION_REQUIRED' };
}

const MATERIAL_FACT_KINDS = new Set<ProtectedFactRef['kind']>([
  'price', 'duration', 'modality', 'certification', 'offering', 'promise',
]);

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || /\s/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Build an egress manifest from the exact approved canonical asset metadata. */
export function buildRetellMaterialAuthorization(
  rawContent: string,
  metadata: Record<string, unknown> | null | undefined,
): { readonly content: string; readonly manifest: AuthorizedEgressV1 } | null {
  const sanitized = sanitizeRetrievedText(rawContent, 4_096);
  if (sanitized.injection_suspected || sanitized.truncated || sanitized.text.length === 0) return null;
  const rawUrls = metadata?.authorized_urls;
  const authorizedUrls = Array.isArray(rawUrls) && rawUrls.every(isHttpUrl)
    ? rawUrls
    : rawUrls === undefined ? [] : null;
  if (authorizedUrls === null) return null;
  const rawFacts = metadata?.protected_facts;
  const protectedFacts = Array.isArray(rawFacts) && rawFacts.every((fact): fact is ProtectedFactRef => (
    typeof fact === 'object'
    && fact !== null
    && !Array.isArray(fact)
    && typeof (fact as { kind?: unknown }).kind === 'string'
    && MATERIAL_FACT_KINDS.has((fact as { kind: ProtectedFactRef['kind'] }).kind)
    && typeof (fact as { value?: unknown }).value === 'string'
    && (fact as { value: string }).value.trim().length > 0
  ))
    ? rawFacts
    : rawFacts === undefined ? [] : null;
  if (protectedFacts === null) return null;
  const manifest = buildAuthorizedEgress({
    content: sanitized.text,
    authorized_urls: authorizedUrls,
    protected_facts: protectedFacts,
  });
  return verifyAuthorizedEgress({ content: sanitized.text, manifest }).ok
    ? { content: sanitized.text, manifest }
    : null;
}
