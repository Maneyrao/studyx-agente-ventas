import type postgres from 'postgres';

type SqlExecutor = postgres.Sql | postgres.TransactionSql;

export interface RetellActionReceipts {
  readonly paymentLinkSent: boolean;
  readonly followupScheduled: boolean;
}

/** Durable, call-bound receipts for outcomes that voice cannot self-attest. */
export async function loadRetellActionReceipts(
  db: SqlExecutor,
  callId: string,
): Promise<RetellActionReceipts> {
  const rows = await db<Array<{
    payment_link_sent: boolean;
    followup_scheduled: boolean;
  }>>`
    SELECT
      EXISTS (
        SELECT 1
        FROM call_sessions AS session
        JOIN conversation_sales_context_states_v1 AS state
          ON state.workspace_id = session.workspace_id
         AND state.contact_id = session.contact_id
         AND state.conversation_id = session.conversation_id
        JOIN payments AS payment
          ON payment.workspace_id = session.workspace_id
         AND payment.contact_id = session.contact_id
         AND payment.source_conversation_id = session.conversation_id
        JOIN offerings AS paid
          ON paid.id = payment.offering_id
         AND paid.workspace_id = payment.workspace_id
         AND paid.code = state.selected_offering_code
        JOIN outbound_deliveries AS delivery
          ON delivery.contact_id = session.contact_id
         AND delivery.conversation_id = session.conversation_id
         AND delivery.state IN ('submitted', 'delivered')
         AND NULLIF(btrim(delivery.provider_message_id), '') IS NOT NULL
        LEFT JOIN voice_checkout_packages_v4 AS package
          ON package.id = payment.voice_checkout_package_id
        WHERE session.id = ${callId}::uuid
          AND payment.plan_code = state.selected_payment_plan
          AND payment.status NOT IN ('failed', 'expired', 'refunded')
          AND NOT EXISTS (
            SELECT 1 FROM payment_intent_supersessions AS retired
            WHERE retired.payment_id = payment.id
          )
          AND (
            (
              payment.voice_checkout_package_id IS NULL
              AND payment.idempotency_key =
                'retell-payment-link:' || session.workspace_id::text || ':' || session.id::text
              AND delivery.idempotency_key = 'agent-a:retell-payment-link:' || session.id::text
            )
            OR (
              package.call_id = session.id
              AND package.workspace_id = session.workspace_id
              AND package.contact_id = session.contact_id
              AND package.conversation_id = session.conversation_id
              AND delivery.idempotency_key = 'agent-a:retell-payment-link:' || payment.id::text
            )
          )
      ) AS payment_link_sent,
      EXISTS (
        SELECT 1
        FROM retell_followup_requests AS request
        WHERE request.call_id = ${callId}::uuid
          AND request.needs_resolution = false
          AND request.scheduled_at IS NOT NULL
          AND request.appointment_state IN ('planned', 'reminded', 'reserved')
      ) AS followup_scheduled
  `;
  return {
    paymentLinkSent: rows[0]?.payment_link_sent === true,
    followupScheduled: rows[0]?.followup_scheduled === true,
  };
}
