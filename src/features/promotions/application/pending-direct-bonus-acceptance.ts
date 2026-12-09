import type { DbClient } from '@/lib/db/types';
import { stabilizationOperationAllowed } from '@/features/messaging/domain/whatsapp-stabilization-policy';
import type { WhatsAppScope } from '@/features/messaging/ports/whatsapp-route';

export type PendingAcceptanceProof={scope:WhatsAppScope;revision:number;participantPhoneE164:string;operationCreatedAt:Date};
/** Provider acceptance only makes a customer intent recordable, never accepted or payable. */
export async function readPendingDirectAcceptanceProof(db:DbClient,input:{workspace_id:string;contact_id:string;conversation_id:string;source_turn_id:string;promotion_cycle_id:string;offer_version:number}):Promise<PendingAcceptanceProof|null>{
  const [row]=await db<{workspace_id:string;waba_id:string;phone_number_id:string;revision:number;sender_id:string;created_at:Date}[]>`
    SELECT o.workspace_id,si.waba_id,si.phone_number_id,r.revision,si.sender_id,o.created_at
    FROM promotion_offers o JOIN conversations c ON c.id=o.conversation_id AND c.contact_id=o.contact_id AND c.status='open'
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
      AND si.workspace_id=o.workspace_id AND si.contact_id=o.contact_id
    JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id AND r.owner='meta'
    JOIN messages source ON source.id=${input.source_turn_id}::uuid AND source.conversation_id=o.conversation_id
      AND source.contact_id=o.contact_id AND source.direction='inbound'
    WHERE o.workspace_id=${input.workspace_id}::uuid AND o.contact_id=${input.contact_id}::uuid AND o.conversation_id=${input.conversation_id}::uuid
      AND o.promotion_cycle_id=${input.promotion_cycle_id}::uuid AND o.offer_version=${input.offer_version} AND o.status='offered'
      AND (o.expires_at IS NULL OR o.expires_at>now())
      AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
        WHERE capture.workspace_id=si.workspace_id AND capture.business_account_id=si.waba_id AND capture.phone_number_id=si.phone_number_id
          AND capture.kind='message' AND capture.direct_batch_id=source.batch_id
          AND capture.message_id=(SELECT event.external_message_id FROM channel_events event WHERE event.id=source.source_event_id AND event.provider='whatsapp_cloud' AND event.integration_id=si.waba_id||':'||si.phone_number_id)
          AND capture.payload#>>'{message,from}'=si.sender_id
          AND capture.pilot_eligible_at IS NOT NULL AND capture.pilot_quarantined_at IS NULL)
      AND EXISTS(SELECT 1 FROM promotion_offer_bonus_offerings b WHERE b.offer_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM promotion_offer_bonus_offerings b
        LEFT JOIN outbound_deliveries d ON d.message_id=b.offered_outbound_message_id
        LEFT JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=d.message_id AND a.attempt=d.attempt_count
        WHERE b.offer_id=o.id AND (d.provider IS DISTINCT FROM 'whatsapp_cloud' OR d.state NOT IN ('submitted','delivered')
          OR d.provider_message_id IS NULL OR d.submitted_at IS NULL OR d.last_error_code='WHATSAPP_RECEIPT_FAILED'
          OR a.accepted_at IS NULL OR a.provider_message_id IS DISTINCT FROM d.provider_message_id
          OR a.workspace_id IS DISTINCT FROM si.workspace_id OR a.waba_id IS DISTINCT FROM si.waba_id
          OR a.phone_number_id IS DISTINCT FROM si.phone_number_id OR a.revision IS DISTINCT FROM r.revision
          OR a.failed_at IS NOT NULL OR b.source_turn_id=source.id
          OR (SELECT min(receipt.received_at) FROM studyx_private.whatsapp_webhook_inbox receipt
            JOIN channel_events event ON event.id=source.source_event_id AND event.external_message_id=receipt.message_id
            WHERE receipt.workspace_id=si.workspace_id AND receipt.business_account_id=si.waba_id AND receipt.phone_number_id=si.phone_number_id
              AND receipt.kind='message' AND receipt.direct_batch_id=source.batch_id AND receipt.payload#>>'{message,from}'=si.sender_id)<=d.submitted_at))`;
  if(!row)return null;
  const proof={scope:{workspaceId:row.workspace_id,wabaId:row.waba_id,phoneNumberId:row.phone_number_id},revision:Number(row.revision),participantPhoneE164:'+'+row.sender_id,operationCreatedAt:row.created_at};
  return stabilizationOperationAllowed({...proof,block:'commerce'})?proof:null;
}
