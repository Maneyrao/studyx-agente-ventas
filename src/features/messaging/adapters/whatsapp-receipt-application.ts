import type { DbClient } from '@/lib/db/types';

/** Exact provider evidence changes notification status only, never creates another effect. */
export async function applyWhatsAppReceiptToOrigin(db: DbClient, outboundId: string, attempt: number, providerMessageId: string, confirmed: boolean) {
  const [delivery]=await db<{id:string;idempotency_key:string;contact_id:string;conversation_id:string}[]>`
    UPDATE outbound_deliveries SET last_error_code=CASE WHEN ${confirmed} THEN CASE WHEN last_error_code='WHATSAPP_RECEIPT_FAILED' THEN NULL ELSE last_error_code END ELSE 'WHATSAPP_RECEIPT_FAILED' END,
      physical_send_completed_at=coalesce(physical_send_completed_at,clock_timestamp())
    WHERE message_id=${outboundId}::uuid AND attempt_count=${attempt} AND provider='whatsapp_cloud'
      AND provider_message_id=${providerMessageId} AND state NOT IN ('dead_letter','cancelled') AND (${confirmed} OR state<>'delivered')
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
    RETURNING id,idempotency_key,contact_id,conversation_id`;
  if(!delivery)return;
  const [owner]=await db<{workspace_id:string;can_restore:boolean}[]>`SELECT a.workspace_id,
    (c.status='open' AND contact.deleted_at IS NULL AND contact.status<>'inactivo' AND contact.lifecycle_status NOT IN ('blocked','deleted')
      AND NOT EXISTS(SELECT 1 FROM contact_channel_permissions p WHERE p.contact_id=contact.id AND p.channel='whatsapp' AND p.consent_status='revoked')) AS can_restore
    FROM studyx_private.whatsapp_direct_attempts a JOIN conversations c ON c.id=${delivery.conversation_id}::uuid
    JOIN contacts contact ON contact.id=${delivery.contact_id}::uuid
    WHERE a.outbound_id=${outboundId}::uuid AND a.attempt=${attempt} AND a.provider_message_id=${providerMessageId}`;
  if(!owner)return;
  const restore=confirmed&&owner.can_restore;
  const reason=confirmed?null:'WHATSAPP_RECEIPT_FAILED';
  await db`UPDATE studyx_private.whatsapp_async_dispatches d SET result=jsonb_build_object(
      'outcome',${confirmed?'sent':'permanent'}::text,'channel','whatsapp','deliveryId',${delivery.id}::text,
      'providerMessageId',${providerMessageId}::text,'reason',${reason}::text),settled_at=clock_timestamp()
    WHERE d.workspace_id=${owner.workspace_id}::uuid AND d.contact_id=${delivery.contact_id}::uuid AND d.idempotency_key=${delivery.idempotency_key}
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
      AND (${!confirmed} OR d.result->>'reason'='WHATSAPP_RECEIPT_FAILED')`;
  // Never reopen an opt-out, quarantine, cancelled appointment or a completed call.
  await db`UPDATE agent_a_chat_followups SET state=${confirmed?'sent':'blocked'},result_reason=${reason},delivery_id=${delivery.id}::uuid
    WHERE contact_id=${delivery.contact_id}::uuid AND conversation_id=${delivery.conversation_id}::uuid
      AND ${delivery.idempotency_key}='agent-a-chat-followup:'||id::text AND pilot_quarantined_at IS NULL
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
      AND ((${restore} AND state='blocked' AND result_reason='WHATSAPP_RECEIPT_FAILED') OR (${!confirmed} AND state IN ('scheduled','sent')))`;
  await db`UPDATE retell_followup_requests SET appointment_state=${confirmed?'reminded':'blocked'},appointment_reason=${reason},reminder_delivery_id=${delivery.id}::uuid,updated_at=now()
    WHERE ${delivery.idempotency_key}='call-appointment:'||id::text||':'||appointment_revision::text AND pilot_quarantined_at IS NULL
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
      AND ((${restore} AND appointment_state='blocked' AND appointment_reason='WHATSAPP_RECEIPT_FAILED') OR (${!confirmed} AND appointment_state IN ('planned','queued','reminded')))`;
  await db`UPDATE post_sale_notifications SET status=${confirmed?'sent':'dead_letter'},last_error_code=${reason},
      provider_message_id=${providerMessageId},sent_at=CASE WHEN ${confirmed} THEN coalesce(sent_at,now()) ELSE sent_at END
    WHERE ${delivery.idempotency_key}='post-sale:'||payment_id::text||':'||kind AND pilot_quarantined_at IS NULL
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
      AND ((${restore} AND status='dead_letter' AND last_error_code='WHATSAPP_RECEIPT_FAILED') OR (${!confirmed} AND status IN ('sent','ambiguous','processing')))`;
  await db`UPDATE course_bonus_followups SET status=${confirmed?'sent':'dead_letter'},terminal_reason=${reason},
      delivered_message_id=${outboundId}::uuid,sent_at=CASE WHEN ${confirmed} THEN coalesce(sent_at,now()) ELSE sent_at END
    WHERE ${delivery.idempotency_key}='course-bonus-followup:'||id::text AND pilot_quarantined_at IS NULL
      AND (${confirmed} OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=${outboundId}::uuid AND (a.read_at IS NOT NULL OR a.delivered_at IS NOT NULL)))
      AND ((${restore} AND status='dead_letter' AND terminal_reason='WHATSAPP_RECEIPT_FAILED') OR (${!confirmed} AND status IN ('sent','processing','ambiguous')))`;
}
