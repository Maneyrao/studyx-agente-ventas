import { sql as defaultSql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { PaymentPlanCode } from '../domain/payment-link';
import type { AccessMessageStatus, PaymentFulfillmentV1 } from './read-payment-verification';

export const OPEN_PURCHASES_LIMIT = 3;
export const OPEN_PURCHASE_STATUSES = ['reserved', 'creating_checkout', 'creation_ambiguous', 'pending', 'paid'] as const;
export type OpenPurchaseStatus = typeof OPEN_PURCHASE_STATUSES[number];

/**
 * What the customer's own chat durably holds for one course: a checkout that was
 * reserved or paid. Informational for the model; it carries no URL and authorizes
 * nothing (course, plan, stage and every capability keep coming from their own owners).
 */
export interface OpenPurchaseV1 {
  readonly offering_code: string;
  readonly offering_name: string;
  readonly plan_code: PaymentPlanCode | null;
  readonly status: OpenPurchaseStatus;
  readonly environment: 'test' | 'live';
  /** When the reply carrying the link was accepted by the channel; null if that is not recorded. */
  readonly link_delivered_at: string | null;
  readonly paid_at: string | null;
  readonly fulfillment?: PaymentFulfillmentV1;
}

type Stamp = Date | string | null;
const iso = (value: Stamp): string | null => value === null ? null : new Date(value).toISOString();

/**
 * Purchases of this workspace and contact whose source conversation belongs to the
 * current conversation's verified sale family (same root as `sale_family_root_v1`,
 * the proof the negotiation and continuity code use). Independent of the ephemeral
 * conversation state, which resets after idle time. Superseded checkouts, the USD 0.50
 * verification link, pilot-quarantined rows and, when configured, other Stripe
 * environments are left out. Bounded to the most recent few.
 */
export async function readOpenPurchasesV1(input: {
  readonly workspace_slug: string;
  readonly contact_id: string;
  readonly conversation_id: string;
}, db: DbClient = defaultSql): Promise<readonly OpenPurchaseV1[]> {
  const environment = process.env.PAYMENT_LINK_ENVIRONMENT || null;
  const rows = await db<Array<{
    offering_code: string; offering_name: string; plan_code: PaymentPlanCode | null; status: OpenPurchaseStatus;
    environment: 'test' | 'live'; link_delivered_at: Stamp; paid_at: Stamp;
    enrollment_status: PaymentFulfillmentV1['enrollment_status'] | null;
    access_message_status: AccessMessageStatus | null; access_sent_at: Stamp;
  }>>`
    WITH workspace AS (
      SELECT id FROM workspaces WHERE slug = ${input.workspace_slug} AND status = 'active'
    ), root AS (
      SELECT sale_family_root_v1(workspace.id, ${input.contact_id}::uuid, ${input.conversation_id}::uuid) AS id FROM workspace
    )
    SELECT offering.code AS offering_code, offering.display_name AS offering_name, payment.plan_code, payment.status,
           payment.environment, payment.paid_at,
           (SELECT min(coalesce(delivery.delivered_at, delivery.submitted_at))
              FROM agent_decisions AS decision
              JOIN agent_decision_outbound_parts AS part ON part.decision_id = decision.id
              JOIN outbound_deliveries AS delivery ON delivery.message_id = part.message_id
               AND delivery.state IN ('submitted', 'delivered')
             WHERE payment.idempotency_key = 'agent-a-payment-link:' || decision.turn_id::text) AS link_delivered_at,
           enrollment.enrollment_status,
           access_notification.status AS access_message_status,
           access_notification.sent_at AS access_sent_at
    FROM payments AS payment
    JOIN workspace ON workspace.id = payment.workspace_id
    JOIN root ON root.id IS NOT NULL
    JOIN offerings AS offering
      ON offering.id = payment.offering_id AND offering.workspace_id = payment.workspace_id
    LEFT JOIN central_enrollments AS enrollment
      ON enrollment.payment_id = payment.id AND enrollment.workspace_id = payment.workspace_id
     AND enrollment.enrollment_status IN ('active', 'already_enrolled')
     AND NOT EXISTS (
       SELECT 1 FROM payment_bonus_offerings promised WHERE promised.payment_id = payment.id
         AND NOT EXISTS (SELECT 1 FROM central_bonus_enrollment_items verified
           WHERE verified.payment_id = payment.id AND verified.offering_code = promised.offering_code_snapshot
             AND verified.position = promised.position AND verified.enrollment_status IN ('active', 'already_enrolled'))
     )
    LEFT JOIN LATERAL (
      SELECT CASE WHEN notification.status = 'queued' THEN 'processing' ELSE notification.status END AS status, notification.sent_at FROM post_sale_notifications AS notification
      WHERE notification.payment_id = payment.id AND notification.kind = 'access_ready'
      ORDER BY notification.created_at DESC, notification.id DESC LIMIT 1
    ) AS access_notification ON true
    WHERE payment.contact_id = ${input.contact_id}::uuid
      AND payment.provider IN ('stripe','zelle')
      AND payment.status = ANY(${[...OPEN_PURCHASE_STATUSES]}::text[])
      AND payment.pilot_quarantined_at IS NULL
      AND NOT (payment.plan_code IS NULL AND payment.amount = 0.5)
      AND (${environment}::text IS NULL OR payment.environment = ${environment})
      AND sale_family_root_v1(payment.workspace_id, payment.contact_id, payment.source_conversation_id) = root.id
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions AS superseded WHERE superseded.payment_id = payment.id)
    ORDER BY payment.created_at DESC, payment.id DESC
    LIMIT ${OPEN_PURCHASES_LIMIT}
  `;
  return rows.map(row => ({
    offering_code: row.offering_code,
    offering_name: row.offering_name,
    plan_code: row.plan_code,
    status: row.status,
    environment: row.environment,
    link_delivered_at: iso(row.link_delivered_at),
    paid_at: iso(row.paid_at),
    ...(row.enrollment_status === null ? {} : { fulfillment: {
      enrollment_status: row.enrollment_status,
      access_message_status: row.access_message_status,
      access_sent_at: iso(row.access_sent_at),
    } }),
  }));
}
