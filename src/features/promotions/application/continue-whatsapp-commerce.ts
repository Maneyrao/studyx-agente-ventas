import { withSerializableTransactionOn } from '@/lib/db/transaction';
import { ownsWhatsAppTurnRoute } from '@/features/messaging/adapters/whatsapp-turn-ownership';
import type { DbClient } from '@/lib/db/types';
import { sql } from '@/lib/db/orchestrator';
import type { WhatsAppScope } from '@/features/messaging/ports/whatsapp-route';
import { stabilizationOperationAllowed } from '@/features/messaging/domain/whatsapp-stabilization-policy';
import { reconcileWhatsAppCourseMaterialDelivery } from '@/features/programs/application/reconcile-course-material-delivery';
import { acceptDirectCourseBonusV1 } from './direct-course-bonus-service';

/** Evidence can converge historically; a new commercial effect requires its original scoped intent. */
export async function continueWhatsAppCommerce(input:{scope:WhatsAppScope;revision:number},identity:{decisionId?:string;captureId?:string},deps:{db?:DbClient}={}){
  const db=deps.db??sql,s=input.scope;
  const materials=await reconcileWhatsAppCourseMaterialDelivery(input,identity,db);
  const pending=await db<{id:string;contact_id:string;conversation_id:string;paid_offering_code:string;promotion_code:string;promotion_cycle_id:string;offer_version:number;pending_acceptance_offer_version:number;pending_acceptance_turn_id:string;pending_acceptance_scope:{participantPhoneE164:string};created_at:Date}[]>`
    SELECT DISTINCT o.id,o.contact_id,o.conversation_id,paid.code AS paid_offering_code,p.promotion_code,o.promotion_cycle_id,o.offer_version,
      o.pending_acceptance_offer_version,o.pending_acceptance_turn_id,o.pending_acceptance_scope,o.created_at
    FROM promotion_offers o JOIN offerings paid ON paid.id=o.paid_offering_id AND paid.workspace_id=o.workspace_id
    JOIN promotions p ON p.id=o.promotion_id JOIN promotion_offer_bonus_offerings bonus ON bonus.offer_id=o.id
    JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=bonus.offered_outbound_message_id
    LEFT JOIN agent_decision_outbound_parts part ON part.message_id=a.outbound_id
    WHERE o.workspace_id=${s.workspaceId}::uuid AND o.status='offered' AND o.pending_acceptance_turn_id IS NOT NULL
      AND o.pending_acceptance_offer_version=o.offer_version
      AND a.workspace_id=o.workspace_id AND a.waba_id=${s.wabaId} AND a.phone_number_id=${s.phoneNumberId} AND a.revision=${input.revision}
      AND o.pending_acceptance_scope->>'workspaceId'=${s.workspaceId} AND o.pending_acceptance_scope->>'wabaId'=${s.wabaId}
      AND o.pending_acceptance_scope->>'phoneNumberId'=${s.phoneNumberId} AND o.pending_acceptance_scope->>'revision'=${String(input.revision)}
      AND ((${identity.decisionId??null}::uuid IS NOT NULL AND part.decision_id=${identity.decisionId??null}::uuid)
        OR (${identity.captureId??null}::uuid IS NOT NULL AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
          WHERE capture.id=${identity.captureId??null}::uuid AND capture.kind='status' AND capture.workspace_id=a.workspace_id
            AND capture.business_account_id=a.waba_id AND capture.phone_number_id=a.phone_number_id
            AND capture.message_id=a.provider_message_id AND capture.payload->>'recipient_id'=regexp_replace(a.destination,'^\\+',''))))
    ORDER BY o.created_at LIMIT 50`;
  let accepted=0;
  for(const intent of pending){
    if(!stabilizationOperationAllowed({scope:s,participantPhoneE164:intent.pending_acceptance_scope.participantPhoneE164,block:'commerce',operationCreatedAt:intent.created_at}))continue;
    const apply=async(tx:DbClient)=>{
    if(!await ownsWhatsAppTurnRoute(tx,{workspaceId:s.workspaceId,phoneNumberId:s.phoneNumberId,provider:'whatsapp_cloud',integrationId:s.wabaId+':'+s.phoneNumberId,expected:input}))return false;
    const [ready]=await tx<{ready:boolean}[]>`SELECT
      NOT EXISTS(SELECT 1 FROM messages newer JOIN messages source ON source.id=${intent.pending_acceptance_turn_id}::uuid
        LEFT JOIN agent_decisions decision ON decision.turn_id=newer.id
        WHERE newer.conversation_id=source.conversation_id AND newer.contact_id=source.contact_id AND newer.direction='inbound'
          AND newer.conversation_seq>source.conversation_seq
          AND (decision.id IS NULL OR decision.intent='opt_out'))
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
        WHERE capture.workspace_id=${s.workspaceId}::uuid AND capture.business_account_id=${s.wabaId} AND capture.phone_number_id=${s.phoneNumberId}
          AND capture.kind='message' AND '+'||(capture.payload#>>'{message,from}')=${intent.pending_acceptance_scope.participantPhoneE164}
          AND capture.direct_batch_id IS NULL AND capture.pilot_eligible_at IS NOT NULL AND capture.pilot_quarantined_at IS NULL
          AND studyx_private.whatsapp_capture_ingestible(capture.id,${s.workspaceId}::uuid,${s.wabaId},${s.phoneNumberId})
          AND capture.received_at>(SELECT max(source_capture.received_at) FROM studyx_private.whatsapp_webhook_inbox source_capture
            JOIN messages source ON source.id=${intent.pending_acceptance_turn_id}::uuid AND source.batch_id=source_capture.direct_batch_id
            WHERE source_capture.kind='message' AND source_capture.workspace_id=${s.workspaceId}::uuid
              AND source_capture.business_account_id=${s.wabaId} AND source_capture.phone_number_id=${s.phoneNumberId})) AS ready`;
    if(!ready?.ready)return false;
    const result=await acceptDirectCourseBonusV1(tx,{workspace_id:s.workspaceId,contact_id:intent.contact_id,conversation_id:intent.conversation_id,
      paid_offering_code:intent.paid_offering_code,source_turn_id:intent.pending_acceptance_turn_id,expected_offer_version:intent.pending_acceptance_offer_version,
      promotion_code:intent.promotion_code,promotion_cycle_id:intent.promotion_cycle_id});
    return result.ok&&!result.pending_delivery;
    };
    const applied='begin' in db?await withSerializableTransactionOn(db,apply):await db.savepoint(apply);
    if(applied)accepted++;
  }
  return {materials:materials.reconciled,accepted};
}
