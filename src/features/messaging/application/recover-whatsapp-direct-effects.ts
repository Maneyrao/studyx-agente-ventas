import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import { loadWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';
import { loadWhatsAppStabilizationScope } from '../domain/whatsapp-stabilization-policy';
import { PostgresWhatsAppRouteStore } from '../adapters/postgres-whatsapp-route-store';
import { recoverAcceptedWhatsAppEvidence } from '../adapters/whatsapp-direct-delivery';
import { continueAcknowledgedWhatsAppEffects } from './continue-whatsapp-direct-effects';
import { reconcileWhatsAppCourseMaterialDelivery } from '@/features/programs/application/reconcile-course-material-delivery';

/** Recovery repairs evidence, never repeats an accepted/uncertain physical message. */
export async function recoverDirectWhatsAppEffects(options: { deadlineAt?: number; limit?: number } = {}) {
  const counts = { reconciled:0, continued:0, waiting:0 };
  const policy=loadWhatsAppPilotScope();
  if(!policy||process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true')return counts;
  const scope={workspaceId:policy.workspaceId,wabaId:policy.wabaId,phoneNumberId:policy.phoneNumberId};
  const limit=Math.max(1,Math.min(options.limit??20,50));
  const evidence=await recoverAcceptedWhatsAppEvidence(scope,{},limit);
  counts.reconciled=evidence.reconciled;
  // After the receipt had its chance, an unconfirmed send older than 10 minutes stops fencing its contact.
  const [timedOut]=await sql<Array<{delivery_ids:string[]}>>`SELECT studyx_private.whatsapp_timeout_uncertain_sends(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS delivery_ids`;
  for(const deliveryId of timedOut?.delivery_ids??[])
    logger.error({event:'whatsapp.send.unconfirmed_timeout',delivery_id:deliveryId,reason:'WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'});
  const route=await new PostgresWhatsAppRouteStore(sql).resolve(scope);
  if(route?.owner!=='meta')return counts;
  const materials=await sql<Array<{decision_id:string}>>`SELECT material.decision_id
    FROM course_program_deliveries material JOIN studyx_private.whatsapp_direct_attempts a
      ON a.outbound_id IN (material.outbound_message_id,material.image_outbound_message_id)
    WHERE material.status IN ('pending','failed') AND material.decision_id IS NOT NULL
      AND a.workspace_id=${scope.workspaceId}::uuid AND a.waba_id=${scope.wabaId} AND a.phone_number_id=${scope.phoneNumberId}
      AND a.revision=${route.revision} AND (a.delivered_at IS NOT NULL OR a.read_at IS NOT NULL OR a.failed_at IS NOT NULL)
    GROUP BY material.decision_id ORDER BY min(material.updated_at) LIMIT ${limit}`;
  for(const material of materials){
    if(options.deadlineAt&&Date.now()>options.deadlineAt-5000)break;
    await reconcileWhatsAppCourseMaterialDelivery({scope,revision:route.revision},{decisionId:material.decision_id},sql);
  }
  const opening=loadWhatsAppStabilizationScope();
  if(!opening||opening.workspaceId!==scope.workspaceId||opening.wabaId!==scope.wabaId||opening.phoneNumberId!==scope.phoneNumberId)return counts;
  const publicLine='mode' in opening;
  const participant=publicLine?null:opening.participantPhoneE164;
  const decisions=await sql<Array<{decision_id:string}>>`SELECT candidate.decision_id FROM (
    SELECT DISTINCT ad.id AS decision_id
    FROM call_sessions cs JOIN agent_decisions ad ON ad.turn_id=cs.source_turn_id
    JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=cs.contact_id
    WHERE ${opening.blocks.includes('calls')} AND si.workspace_id=${scope.workspaceId}::uuid AND si.waba_id=${scope.wabaId} AND si.phone_number_id=${scope.phoneNumberId}
      AND (${publicLine} OR '+'||si.sender_id=${participant}::text)
      AND si.sender_id ~ '^[1-9][0-9]{7,14}$' AND si.sender_id NOT LIKE '999%' AND cs.pilot_quarantined_at IS NULL AND cs.requested_at>=${opening.enabledAt}::timestamptz
      AND cs.status IN ('requested','dispatching','dispatch_ambiguous')
    UNION
    SELECT DISTINCT part.decision_id FROM promotion_offers o
    JOIN promotion_offer_bonus_offerings b ON b.offer_id=o.id
    JOIN agent_decision_outbound_parts part ON part.message_id=b.offered_outbound_message_id
    WHERE ${opening.blocks.includes('commerce')} AND o.workspace_id=${scope.workspaceId}::uuid AND o.status='offered' AND o.pending_acceptance_turn_id IS NOT NULL
      AND o.pending_acceptance_scope->>'wabaId'=${scope.wabaId} AND o.pending_acceptance_scope->>'phoneNumberId'=${scope.phoneNumberId}
      AND o.pending_acceptance_scope->>'revision'=${String(route.revision)}
      AND (${publicLine} OR o.pending_acceptance_scope->>'participantPhoneE164'=${participant}::text)
      AND o.pending_acceptance_scope->>'participantPhoneE164' ~ '^[+][1-9][0-9]{7,14}$'
      AND o.pending_acceptance_scope->>'participantPhoneE164' NOT LIKE '+999%'
      AND o.created_at>=${opening.enabledAt}::timestamptz) candidate
    LEFT JOIN studyx_private.whatsapp_continuation_checks checkpoint ON checkpoint.workspace_id=${scope.workspaceId}::uuid
      AND checkpoint.waba_id=${scope.wabaId} AND checkpoint.phone_number_id=${scope.phoneNumberId}
      AND checkpoint.revision=${route.revision} AND checkpoint.decision_id=candidate.decision_id
    ORDER BY checkpoint.checked_at ASC NULLS FIRST,candidate.decision_id LIMIT ${limit}`;
  for(const decision of decisions){
    if(options.deadlineAt&&Date.now()>options.deadlineAt-5000)break;
    // Advance only for an operation we have budget to examine. Untouched rows
    // retain priority after a deadline, crash or a competing recovery pass.
    const [checkpoint]=await sql<{touched:boolean}[]>`SELECT studyx_private.whatsapp_continuation_touch(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${route.revision},${decision.decision_id}::uuid) AS touched`;
    if(!checkpoint?.touched)continue;
    const result=await continueAcknowledgedWhatsAppEffects({scope,revision:route.revision},{decisionId:decision.decision_id});
    counts.continued++;
    if(result.outcome==='waiting')counts.waiting++;
  }
  return counts;
}
