import type { DbClient } from '@/lib/db/types';

/** The pair is complete only with evidence for both exact registered pieces. */
export async function reconcileCourseMaterialDelivery(db:DbClient,identity:{messageId?:string;decisionId?:string}) {
  await db`UPDATE course_program_deliveries material SET status=CASE
      WHEN document.message_id IS NOT NULL AND image.message_id IS NOT NULL
        AND (CASE WHEN document.provider='whatsapp_cloud' THEN document.state='delivered' ELSE document.state IN ('submitted','delivered') END)
        AND (CASE WHEN image.provider='whatsapp_cloud' THEN image.state='delivered' ELSE image.state IN ('submitted','delivered') END)
        THEN 'submitted'
      WHEN document.state IN ('failed_retryable','dead_letter','cancelled') OR image.state IN ('failed_retryable','dead_letter','cancelled')
        OR document.last_error_code='WHATSAPP_RECEIPT_FAILED' OR image.last_error_code='WHATSAPP_RECEIPT_FAILED' THEN 'failed'
      ELSE 'pending' END,updated_at=now()
    FROM course_program_deliveries current
    LEFT JOIN outbound_deliveries document ON document.message_id=current.outbound_message_id
    LEFT JOIN outbound_deliveries image ON image.message_id=current.image_outbound_message_id
    WHERE material.id=current.id
      AND ((${identity.messageId??null}::uuid IS NOT NULL AND ${identity.messageId??null}::uuid IN (current.outbound_message_id,current.image_outbound_message_id))
        OR (${identity.decisionId??null}::uuid IS NOT NULL AND current.decision_id=${identity.decisionId??null}::uuid))`;
}

/** Evidence callback shared by immediate sends, status captures and recovery. */
export async function reconcileWhatsAppCourseMaterialDelivery(input:{scope:{workspaceId:string;wabaId:string;phoneNumberId:string};revision:number},identity:{decisionId?:string;captureId?:string},db:DbClient) {
  const s=input.scope;
  const rows=await db<{outbound_id:string}[]>`SELECT DISTINCT a.outbound_id FROM studyx_private.whatsapp_direct_attempts a
    LEFT JOIN agent_decision_outbound_parts part ON part.message_id=a.outbound_id
    WHERE a.workspace_id=${s.workspaceId}::uuid AND a.waba_id=${s.wabaId} AND a.phone_number_id=${s.phoneNumberId} AND a.revision=${input.revision}
      AND ((${identity.decisionId??null}::uuid IS NOT NULL AND part.decision_id=${identity.decisionId??null}::uuid)
        OR (${identity.captureId??null}::uuid IS NOT NULL AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
          WHERE capture.id=${identity.captureId??null}::uuid AND capture.kind='status' AND capture.workspace_id=a.workspace_id
            AND capture.business_account_id=a.waba_id AND capture.phone_number_id=a.phone_number_id
            AND capture.message_id=a.provider_message_id AND capture.payload->>'recipient_id'=regexp_replace(a.destination,'^\\+',''))))`;
  for(const row of rows)await reconcileCourseMaterialDelivery(db,{messageId:row.outbound_id});
  return {reconciled:rows.length};
}
