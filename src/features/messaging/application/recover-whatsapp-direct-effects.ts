import { sql } from '@/lib/db/orchestrator';
import { loadWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';
import { loadWhatsAppStabilizationScope } from '../domain/whatsapp-stabilization-policy';
import { PostgresWhatsAppRouteStore } from '../adapters/postgres-whatsapp-route-store';
import { recoverAcceptedWhatsAppEvidence } from '../adapters/whatsapp-direct-delivery';
import { continueAcknowledgedWhatsAppEffects } from './continue-whatsapp-direct-effects';

/** Recovery repairs evidence, never repeats an accepted/uncertain physical message. */
export async function recoverDirectWhatsAppEffects(options: { deadlineAt?: number; limit?: number } = {}) {
  const counts = { reconciled:0, continued:0, waiting:0 };
  const policy=loadWhatsAppPilotScope();
  if(!policy||process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true')return counts;
  const scope={workspaceId:policy.workspaceId,wabaId:policy.wabaId,phoneNumberId:policy.phoneNumberId};
  const limit=Math.max(1,Math.min(options.limit??20,50));
  const evidence=await recoverAcceptedWhatsAppEvidence(scope,{},limit);
  counts.reconciled=evidence.reconciled;
  const opening=loadWhatsAppStabilizationScope();
  if(!opening||opening.workspaceId!==scope.workspaceId||opening.wabaId!==scope.wabaId||opening.phoneNumberId!==scope.phoneNumberId)return counts;
  const route=await new PostgresWhatsAppRouteStore(sql).resolve(scope);
  if(route?.owner!=='meta')return counts;
  const decisions=await sql<Array<{decision_id:string}>>`SELECT DISTINCT ad.id AS decision_id
    FROM call_sessions cs JOIN agent_decisions ad ON ad.turn_id=cs.source_turn_id
    JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=cs.contact_id
    WHERE si.workspace_id=${scope.workspaceId}::uuid AND si.waba_id=${scope.wabaId} AND si.phone_number_id=${scope.phoneNumberId}
      AND '+'||si.sender_id=${opening.participantPhoneE164} AND cs.requested_at>=${opening.enabledAt}::timestamptz
      AND cs.status IN ('requested','dispatching','dispatch_ambiguous') LIMIT ${limit}`;
  for(const decision of decisions){
    if(options.deadlineAt&&Date.now()>options.deadlineAt-5000)break;
    const result=await continueAcknowledgedWhatsAppEffects({scope,revision:route.revision},{decisionId:decision.decision_id});
    counts.continued++;
    if(result.outcome==='waiting')counts.waiting++;
  }
  return counts;
}
