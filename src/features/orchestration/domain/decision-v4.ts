import {
  DecisionIntent,
  DecisionKind,
  DecisionMemoryCandidate,
  DecisionNextState,
  DecisionResponseType,
  DecisionValidationError,
  DecisionV2,
  parseDecisionV2,
} from './decision';
import {
  BusinessAction,
  DecisionV3,
  RetrievalUsed,
  parseBusinessAction,
  parseDecisionV3,
} from './decision-v3';
import {
  PAYMENT_PLAN_CODES,
  PaymentPlanCode,
  SendPaymentLinkAction,
} from '../../payments/domain/payment-link';
import type { CallDestinationV1 } from '../../../shared/conversation/call-destination';

export type { SendPaymentLinkAction };

/**
 * Decision schema v4 — the frozen call protocol between Agent A and the
 * backend.
 *
 * Additive over v3. It introduces exactly two response types and one
 * business action:
 *
 * - `call_offer`: the agent proposes a call and waits. It is pure copy:
 *   business_action stays null and next_state stays waiting_user, so an
 *   offer can never place a call by itself.
 * - `call_confirmation` + `request_call_now`: the agent asserts that the
 *   customer consented (a direct request or an accepted open offer) and asks
 *   the backend for a call. The two are inseparable in both directions: a
 *   confirmation without the action would promise a call nobody requested,
 *   and the action outside a confirmation would place a call the customer
 *   never saw acknowledged.
 *
 * Contact identity, contact_id, call_id, provider IDs and consent are derived
 * by the backend. The only phone-shaped exception is `call_destination`: a
 * one-call destination backed by an exact inbound message. It never updates
 * the contact profile and is revalidated before the reservation commits.
 */

export const DECISION_V4_RESPONSE_TYPES = ['call_offer', 'call_confirmation'] as const;

export type DecisionV4ResponseType =
  | DecisionResponseType
  | (typeof DECISION_V4_RESPONSE_TYPES)[number];

export const REQUEST_CALL_NOW_REASONS = ['direct_request', 'accepted_offer'] as const;

export type RequestCallNowReason = (typeof REQUEST_CALL_NOW_REASONS)[number];

export interface RequestCallNowAction {
  type: 'request_call_now';
  reason: RequestCallNowReason;
  course_of_interest?: string;
  call_destination?: CallDestinationV1;
}

export interface SendCourseProgramAction {
  type: 'send_course_program';
  offering_code: string;
}

export interface SendTestPaymentLinkAction {
  type: 'send_test_payment_link';
  offering_sku: string;
}

export interface SchedulePriceObjectionCheckinAction {
  type: 'schedule_price_objection_checkin';
  reason: 'price_objection';
}

export interface RequestPromotionReviewAction {
  type: 'request_promotion_review';
  reason: 'persistent_price_objection';
  bonus_offering_code?: string;
}

export interface AcceptPromotionAction {
  type: 'accept_promotion';
  promotion_code?: string;
  promotion_cycle_id?: string;
  interest_offering_code?: string;
  offer_version?: number;
}

/**
 * The executable v4 union. Narrower than v3's on purpose: v4 only carries
 * actions the backend actually executes or records. The dormant v3 shapes
 * (send_pricing_info, schedule_followup, escalate_to_human) are not part of
 * the v4 contract at all.
 */
export type DecisionV4BusinessAction =
  | { type: 'offer_course_bonus'; interest_offering_code: string; bonus_offering_code: string }
  | { type: 'mark_hot_lead'; score: number }
  | { type: 'log_objection'; objection_key: string; quote: string }
  | RequestCallNowAction
  | SendTestPaymentLinkAction
  | SendCourseProgramAction
  | SchedulePriceObjectionCheckinAction
  | RequestPromotionReviewAction
  | AcceptPromotionAction
  | SendPaymentLinkAction
  | { readonly type: 'send_zelle_instructions'; readonly plan_code: 'one_time'; readonly offering_sku: string;
      readonly promotion_code?: string; readonly channel_selection: { readonly source_message_id: string; readonly source_quote: string } };

export interface DecisionV4 {
  schema_version: 4;
  intent: DecisionIntent;
  kind: DecisionKind;
  response: string | null;
  response_type: DecisionV4ResponseType | null;
  confidence: number;
  reason_code: string;
  business_action: DecisionV4BusinessAction | null;
  memory_candidates: DecisionMemoryCandidate[];
  missing_information: string[];
  next_state: DecisionNextState;
  retrieval_used: RetrievalUsed | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REQUEST_CALL_NOW_FIELDS = new Set(['type', 'reason', 'course_of_interest', 'call_destination']);

function parseRequestCallNow(value: Record<string, unknown>): RequestCallNowAction {
  // Strict allowlist: an unknown key here is the model trying to provide
  // identity or evidence (phone, contact_id, call_id, provider IDs, consent),
  // which only the backend may derive.
  if (Object.keys(value).some((key) => !REQUEST_CALL_NOW_FIELDS.has(key))) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  if (
    typeof value.reason !== 'string'
    || !(REQUEST_CALL_NOW_REASONS as readonly string[]).includes(value.reason)
  ) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  const action: RequestCallNowAction = {
    type: 'request_call_now',
    reason: value.reason as RequestCallNowReason,
  };
  if (value.course_of_interest !== undefined) {
    if (
      typeof value.course_of_interest !== 'string'
      || value.course_of_interest.trim() === ''
      || value.course_of_interest.length > 128
    ) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    action.course_of_interest = value.course_of_interest;
  }
  if (value.call_destination !== undefined) {
    if (!isRecord(value.call_destination)) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    const destination = value.call_destination;
    if (
      Object.keys(destination).some((key) => (
        key !== 'phone_e164' && key !== 'source_message_id' && key !== 'source_quote'
      ))
      || typeof destination.phone_e164 !== 'string'
      || !/^\+[1-9]\d{7,14}$/u.test(destination.phone_e164)
      || typeof destination.source_message_id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
        .test(destination.source_message_id)
      || typeof destination.source_quote !== 'string'
      || destination.source_quote.trim() === ''
      || destination.source_quote.length > 4_096
    ) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    action.call_destination = {
      phone_e164: destination.phone_e164,
      source_message_id: destination.source_message_id,
      source_quote: destination.source_quote,
    };
  }
  return action;
}

const SEND_PAYMENT_LINK_FIELDS = new Set(['type', 'plan_code', 'offering_sku', 'promotion_code']);
const SEND_TEST_PAYMENT_LINK_FIELDS = new Set(['type', 'offering_sku']);

// A canonical offering sku is a short opaque slug. Anything shaped like a
// URL or a monetary amount is exactly what the model must never be able to
// smuggle into this action — plan/link/amount all come from the backend,
// never from the model, so any such shape is rejected outright rather than
// stripped or coerced.
const URL_LIKE_PATTERN = /https?:\/\//i;
const AMOUNT_LIKE_PATTERN = /\d[.,]\d{2}|\busd\b|\bars\b|[$€£]/i;

function isCanonicalOfferingSku(value: string): boolean {
  if (value.trim() === '' || value.length > 128) return false;
  return !URL_LIKE_PATTERN.test(value) && !AMOUNT_LIKE_PATTERN.test(value);
}

function parseSendPaymentLinkAction(value: Record<string, unknown>): SendPaymentLinkAction {
  // Strict allowlist, same discipline as request_call_now: an unknown key
  // here is exactly where a URL or an amount would get smuggled in under a
  // different name.
  if (Object.keys(value).some((key) => !SEND_PAYMENT_LINK_FIELDS.has(key))) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  if (
    typeof value.plan_code !== 'string'
    || !(PAYMENT_PLAN_CODES as readonly string[]).includes(value.plan_code)
  ) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  let offering_sku: string | null = null;
  if (value.offering_sku !== null && value.offering_sku !== undefined) {
    if (typeof value.offering_sku !== 'string' || !isCanonicalOfferingSku(value.offering_sku)) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    offering_sku = value.offering_sku;
  }
  let promotionCode: string | undefined;
  if (value.promotion_code !== undefined) {
    if (typeof value.promotion_code !== 'string'
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.promotion_code)) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    promotionCode = value.promotion_code;
  }
  return {
    type: 'send_payment_link',
    plan_code: value.plan_code as PaymentPlanCode,
    offering_sku,
    ...(promotionCode ? { promotion_code: promotionCode } : {}),
  };
}

function parseSendTestPaymentLinkAction(value: Record<string, unknown>): SendTestPaymentLinkAction {
  if (Object.keys(value).some((key) => !SEND_TEST_PAYMENT_LINK_FIELDS.has(key))) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  if (typeof value.offering_sku !== 'string' || !isCanonicalOfferingSku(value.offering_sku)) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  return { type: 'send_test_payment_link', offering_sku: value.offering_sku };
}

function parseV4BusinessAction(value: unknown): DecisionV4BusinessAction | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  if (value.type === 'offer_course_bonus') {
    if (Object.keys(value).some(key => !['type','interest_offering_code','bonus_offering_code'].includes(key))
      || typeof value.interest_offering_code !== 'string' || !isCanonicalOfferingSku(value.interest_offering_code)
      || typeof value.bonus_offering_code !== 'string' || !isCanonicalOfferingSku(value.bonus_offering_code)) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    return {type:'offer_course_bonus',interest_offering_code:value.interest_offering_code,bonus_offering_code:value.bonus_offering_code};
  }
  if (value.type === 'request_call_now') {
    return parseRequestCallNow(value);
  }
  if (value.type === 'send_zelle_instructions') {
    if (Object.keys(value).some(key => !['type','plan_code','offering_sku','promotion_code','channel_selection'].includes(key))
      || value.plan_code !== 'one_time' || !isRecord(value.channel_selection)
      || Object.keys(value.channel_selection).some(key => !['source_message_id','source_quote'].includes(key))
      || typeof value.channel_selection.source_message_id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu.test(value.channel_selection.source_message_id)
      || typeof value.channel_selection.source_quote !== 'string' || !value.channel_selection.source_quote.trim()
      || value.channel_selection.source_quote.length > 2048) throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    const parsed = parseSendPaymentLinkAction({ type: 'send_payment_link', plan_code: value.plan_code,
      offering_sku: value.offering_sku, ...(value.promotion_code ? { promotion_code: value.promotion_code } : {}) });
    if (!parsed.offering_sku) throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    return { ...parsed, type: 'send_zelle_instructions', plan_code: 'one_time', offering_sku: parsed.offering_sku,
      channel_selection: { source_message_id: value.channel_selection.source_message_id, source_quote: value.channel_selection.source_quote } };
  }
  if (value.type === 'send_payment_link') {
    return parseSendPaymentLinkAction(value);
  }
  if (value.type === 'send_course_program') {
    if (Object.keys(value).some(key => key !== 'type' && key !== 'offering_code')
      || typeof value.offering_code !== 'string' || !isCanonicalOfferingSku(value.offering_code)) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    return { type: 'send_course_program', offering_code: value.offering_code };
  }
  if (value.type === 'send_test_payment_link') {
    return parseSendTestPaymentLinkAction(value);
  }
  if (value.type === 'schedule_price_objection_checkin') {
    if (Object.keys(value).some((key) => key !== 'type' && key !== 'reason')
      || value.reason !== 'price_objection') {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    return { type: 'schedule_price_objection_checkin', reason: 'price_objection' };
  }
  if (value.type === 'request_promotion_review') {
    if (Object.keys(value).some((key) => !['type', 'reason', 'bonus_offering_code'].includes(key))
      || value.reason !== 'persistent_price_objection'
      || (value.bonus_offering_code !== undefined
        && (typeof value.bonus_offering_code !== 'string'
          || !isCanonicalOfferingSku(value.bonus_offering_code)))) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    return {
      type: 'request_promotion_review',
      reason: 'persistent_price_objection',
      ...(typeof value.bonus_offering_code === 'string'
        ? { bonus_offering_code: value.bonus_offering_code }
        : {}),
    };
  }
  if (value.type === 'accept_promotion') {
    if (Object.keys(value).some((key) => !['type','promotion_code','promotion_cycle_id','interest_offering_code','offer_version'].includes(key))) {
      throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
    }
    if (Object.keys(value).length > 1) {
      if (typeof value.promotion_code !== 'string' || value.promotion_code.trim().length === 0 || typeof value.promotion_cycle_id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value.promotion_cycle_id)
        || typeof value.interest_offering_code !== 'string' || !isCanonicalOfferingSku(value.interest_offering_code)
        || typeof value.offer_version !== 'number' || !Number.isInteger(value.offer_version) || value.offer_version < 1) {
        throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
      }
      return {type:'accept_promotion',promotion_code:value.promotion_code,promotion_cycle_id:value.promotion_cycle_id,
        interest_offering_code:value.interest_offering_code,offer_version:value.offer_version};
    }
    return { type: 'accept_promotion' };
  }
  if (value.type !== 'mark_hot_lead' && value.type !== 'log_objection') {
    throw new DecisionValidationError('INVALID_BUSINESS_ACTION');
  }
  // The two observational actions keep their exact v3 field rules.
  return parseBusinessAction(value) as DecisionV4BusinessAction;
}

export function parseDecisionV4(value: unknown): DecisionV4 {
  if (!isRecord(value) || value.schema_version !== 4) {
    throw new DecisionValidationError('SCHEMA_VERSION_UNSUPPORTED');
  }

  // v4 reuses every v2/v3 field rule by round-tripping through the v3
  // validator with the v4-only pieces detached: the two call response types
  // are masked as an existing reply type (they share its shape rules) and
  // the business action is parsed separately under the narrower v4 union.
  const { schema_version: _sv, business_action, response_type, ...rest } = value;
  void _sv;
  const isCallResponseType = response_type === 'call_offer' || response_type === 'call_confirmation';
  const asV3 = parseDecisionV3({
    ...rest,
    schema_version: 3,
    response_type: isCallResponseType ? 'commercial_reply' : response_type,
    business_action: null,
  });

  const action = parseV4BusinessAction(business_action);

  if (action !== null && asV3.kind === 'suppress') {
    throw new DecisionValidationError('SUPPRESS_HAS_SIDE_EFFECT');
  }

  const finalResponseType = (isCallResponseType
    ? response_type
    : asV3.response_type) as DecisionV4ResponseType | null;

  if (finalResponseType === 'call_offer') {
    // An offer proposes and waits — it never carries a side effect and never
    // closes the turn.
    if (action !== null || asV3.kind !== 'reply' || asV3.next_state !== 'waiting_user') {
      throw new DecisionValidationError('INVALID_CALL_OFFER');
    }
  }

  const requestsCall = action?.type === 'request_call_now';
  if (requestsCall !== (finalResponseType === 'call_confirmation')) {
    throw new DecisionValidationError('INVALID_CALL_REQUEST');
  }
  if (requestsCall && asV3.kind !== 'reply') {
    throw new DecisionValidationError('INVALID_CALL_REQUEST');
  }

  return {
    schema_version: 4,
    intent: asV3.intent,
    kind: asV3.kind,
    response: asV3.response,
    response_type: finalResponseType,
    confidence: asV3.confidence,
    reason_code: asV3.reason_code,
    business_action: action,
    memory_candidates: asV3.memory_candidates,
    missing_information: asV3.missing_information,
    next_state: asV3.next_state,
    retrieval_used: asV3.retrieval_used,
  };
}

export type AnyVersionDecision = DecisionV2 | DecisionV3 | DecisionV4;

/**
 * Version-tolerant dispatcher covering every schema on the wire. v2 and v3
 * parsers stay untouched; only schema_version 4 reaches the v4 rules.
 */
export function parseDecisionAnyVersion(value: unknown): AnyVersionDecision {
  if (isRecord(value) && value.schema_version === 4) return parseDecisionV4(value);
  if (isRecord(value) && value.schema_version === 3) return parseDecisionV3(value);
  return parseDecisionV2(value);
}

/**
 * Policy gate across versions. v4's parser already narrows the action union
 * to executable/observational types, so a parsed v4 decision needs no extra
 * refusal; v2/v3 keep the existing gate (escalate_to_human et al.).
 */
export function assertDecisionBusinessActionPermitted(decision: AnyVersionDecision): void {
  if (decision.schema_version === 4) return;
  // Imported lazily by callers today; kept here so the rule has one home.
  if (decision.business_action === null) return;
  assertLegacyBusinessActionPermitted(decision.business_action);
}

function assertLegacyBusinessActionPermitted(action: BusinessAction): void {
  if (action.type === 'escalate_to_human') {
    throw new DecisionValidationError('HUMAN_HANDOFF_FORBIDDEN');
  }
  if (action.type !== 'mark_hot_lead' && action.type !== 'log_objection') {
    throw new DecisionValidationError('BUSINESS_ACTION_NOT_PERMITTED');
  }
}
