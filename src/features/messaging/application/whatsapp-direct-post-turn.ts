import { after } from 'next/server';
import type { DbClient } from '@/lib/db/types';
import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import type { PostTurnMaintenanceScope } from '@/lib/services/post-turn-maintenance-scope';
import { loadWhatsAppStabilizationScope,stabilizationOperationAllowed } from '../domain/whatsapp-stabilization-policy';
import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs';

type Dependencies={db?:DbClient;schedule?:(work:()=>Promise<void>)=>void;flush?:typeof import('@/lib/services/projection.service').flushSheetProjections;project?:typeof import('@/features/memory/application/project-agent-a-memories').projectAgentAMemories;embed?:typeof import('@/lib/services/selected-memory-embedding-worker.service').runSelectedMemoryEmbeddingWorker};
/** Schedule once per committed logical turn, independently of provider delivery. Existing queue leases dedupe retries and overlapping callbacks. */
export async function scheduleDirectPostTurnMaintenance(job:WhatsAppInboxJob,turn:{decisionId:string;traceId:string},deps:Dependencies={}){
  const config=loadWhatsAppStabilizationScope();
  if(!config?.blocks.includes('post_turn'))return;
  const db=deps.db??sql,s=job.scope;
  const loadSource=async()=>{
    if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true')return null;
    const [source]=await db<{contact_id:string;batch_id:string;sender_id:string;received_at:Date;created_at:Date}[]>`
    SELECT message.contact_id,message.batch_id,identity.sender_id,capture.received_at,decision.created_at
    FROM agent_decisions decision JOIN messages message ON message.id=decision.turn_id AND message.direction='inbound'
    JOIN conversations conversation ON conversation.id=message.conversation_id AND conversation.contact_id=message.contact_id
    JOIN studyx_private.whatsapp_scoped_identities identity ON identity.canonical_thread_id=conversation.channel_thread_id AND identity.contact_id=message.contact_id
      AND identity.workspace_id=${s.workspaceId}::uuid AND identity.waba_id=${s.wabaId} AND identity.phone_number_id=${s.phoneNumberId}
    JOIN studyx_private.whatsapp_routes route ON route.workspace_id=identity.workspace_id AND route.waba_id=identity.waba_id AND route.phone_number_id=identity.phone_number_id
      AND route.owner='meta' AND route.revision=${job.expectedRevision}
    JOIN studyx_private.whatsapp_webhook_inbox capture ON capture.id=${job.captureId}::uuid AND capture.kind='message'
      AND capture.workspace_id=identity.workspace_id AND capture.business_account_id=identity.waba_id AND capture.phone_number_id=identity.phone_number_id
      AND capture.direct_batch_id=message.batch_id AND capture.payload#>>'{message,from}'=identity.sender_id
      AND capture.pilot_eligible_at IS NOT NULL AND capture.pilot_quarantined_at IS NULL
    WHERE decision.id=${turn.decisionId}::uuid AND decision.trace_id=${turn.traceId}::uuid`;
    const opening=loadWhatsAppStabilizationScope();
    return source&&opening&&stabilizationOperationAllowed({scope:s,participantPhoneE164:'+'+source.sender_id,block:'post_turn',operationCreatedAt:source.received_at})
      &&new Date(source.created_at).getTime()>=Date.parse(opening.enabledAt)?source:null;
  };
  const source=await loadSource();if(!source)return;
  const scope:PostTurnMaintenanceScope={workspace_id:s.workspaceId,contact_id:source.contact_id,batch_id:source.batch_id,decision_id:turn.decisionId,created_after:new Date(source.received_at).toISOString()};
  const work=async()=>{
    // after() can run after ownership or configuration changed. Authorization at
    // scheduling time does not authorize a later external projection/embedding.
    if(!await loadSource())return;
    const results=await Promise.allSettled([
      (async()=>{
        const flush=deps.flush??(await import('@/lib/services/projection.service')).flushSheetProjections;
        return flush({worker_id:'direct-post-turn:'+turn.decisionId,scope,limit:1,lease_seconds:45,deadline_ms:1500},{sql:db});
      })(),
      (async()=>{
        const project=deps.project??(await import('@/features/memory/application/project-agent-a-memories')).projectAgentAMemories;
        await project({decision_id:turn.decisionId,created_after:scope.created_after,limit:5},{db});
        const embed=deps.embed??(await import('@/lib/services/selected-memory-embedding-worker.service')).runSelectedMemoryEmbeddingWorker;
        await embed({worker_id:'direct-post-turn:'+turn.decisionId,scope,limit:2,lease_seconds:45,deadline_ms:1500});
      })(),
    ]);
    for(const [index,result]of results.entries())if(result.status==='rejected')logger.warn({event:'whatsapp.post_turn.maintenance_failed',decision_id:turn.decisionId,queue:index===0?'projection':'memory',error_name:result.reason instanceof Error?result.reason.name:'unknown'});
  };
  try{(deps.schedule??after)(work);}catch{logger.warn({event:'whatsapp.post_turn.schedule_failed',decision_id:turn.decisionId});}
}
