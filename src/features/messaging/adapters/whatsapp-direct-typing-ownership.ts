import type {DbClient} from '@/lib/db/types';
import type {WhatsAppInboxJob} from '../ports/whatsapp-inbox-jobs';
/** Read-only guard for both the first signal and each in-flight/refresh poll. New raw input cancels immediately. */
export async function isCurrentDirectWhatsAppTyping(db:DbClient,job:WhatsAppInboxJob,inboundMessageId:string):Promise<boolean> {
 const s=job.scope;
 const [proof]=await db<{current:boolean}[]>`SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i
   JOIN studyx_private.whatsapp_routes r ON r.workspace_id=i.workspace_id AND r.waba_id=i.business_account_id AND r.phone_number_id=i.phone_number_id
   WHERE i.workspace_id=${s.workspaceId}::uuid AND i.business_account_id=${s.wabaId} AND i.phone_number_id=${s.phoneNumberId}
     AND i.message_id=${inboundMessageId} AND i.kind='message' AND i.pilot_eligible_at IS NOT NULL AND i.pilot_quarantined_at IS NULL
     AND r.owner='meta' AND r.revision=${job.expectedRevision}
     AND NOT EXISTS(SELECT 1 FROM agent_decisions decision JOIN messages turn ON turn.id=decision.turn_id
       WHERE turn.batch_id=i.direct_batch_id)
     AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox n WHERE n.workspace_id=i.workspace_id
       AND n.business_account_id=i.business_account_id AND n.phone_number_id=i.phone_number_id AND n.kind='message'
       AND n.payload#>>'{message,from}'=i.payload#>>'{message,from}'
       AND (n.received_at,n.occurred_at,n.id)>(i.received_at,i.occurred_at,i.id))) AS current`;
 return proof?.current===true;
}
