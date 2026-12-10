import { logger } from '@/lib/observability/structured-log';
import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs';

export type DirectWhatsAppStage = 'inbox_owner'|'inbox_coalesce'|'inbox_claim'|'inbox_processing'|'inbox_settlement'|'queue'|'model'|'repair'|'profile'|'commit'|'recovery'|'turn'|'typing_requested'|'typing_accepted'|'send_accepted'|'receipt_applied'|'call_dispatch'|'call_accepted';
const safeCode=(value:unknown)=>typeof value==='string'&&/^[A-Z][A-Z0-9_:]{0,119}$/u.test(value)?value:null;
const technicalId=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)?value:null;
const duration=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.round(value):null;
/** Fixed schema: never spread caller metadata, errors, messages, URLs or credentials into operational logs. */
export function observeDirectWhatsApp(job: WhatsAppInboxJob,stage:DirectWhatsAppStage,
  facts:{durationMs?:number;decisionId?:string|null;reason?:string;outcome?:'ok'|'failed'|'cancelled';outboundId?:string|null;
    checkpoint?:string;settlementChanged?:boolean;deliveryAttempt?:number;turnId?:string|null;batchId?:string|null}={},write=logger.info) {
  write({event:'whatsapp.direct.stage',stage,workspace_id:job.scope.workspaceId,waba_id:job.scope.wabaId,
    phone_number_id:job.scope.phoneNumberId,route_revision:job.expectedRevision,capture_id:job.captureId,
    checkpoint: ['before_coalesce','before_claim','before_model','before_delivery'].includes(facts.checkpoint??'') ? facts.checkpoint : null,
    inbox_attempt: Number.isInteger(job.attempts) && job.attempts>0 ? job.attempts : null,
    settlement_changed: facts.settlementChanged ?? null,
    decision_id:technicalId(facts.decisionId??job.decisionId),outbound_id:technicalId(facts.outboundId),
    delivery_attempt:Number.isInteger(facts.deliveryAttempt)&&facts.deliveryAttempt!>0?facts.deliveryAttempt:null,
    turn_id:technicalId(facts.turnId),batch_id:technicalId(facts.batchId),duration_ms:duration(facts.durationMs),reason:safeCode(facts.reason),outcome:facts.outcome??'ok'});
}
function stageForStep(name:string):DirectWhatsAppStage {
  if (/^commit(?:-|$)/u.test(name)) return 'commit';
  if (/recover/u.test(name)) return 'recovery';
  if (/repair|rewrite|continu|feedback/u.test(name)) return 'repair';
  if (/profile|contact/u.test(name)) return 'profile';
  return 'model';
}
const numericTimings=new Set(['agent_a_brain_ms','planner_ms','interpreter_ms','composer_ms','model_ms','commit_ms','event_to_decision_ms','queue_ms','ingress_to_turn_ms']);
export function createDirectTurnTimingRecorder(job:WhatsAppInboxJob,timings:Record<string,number>,
  options:{now?:()=>number;write?:typeof logger.info}={}) {
  const now=options.now??(()=>performance.now()),started=now(),write=options.write??logger.info;
  let emitted=false;
  return {
    async step<T>(name:string,run:()=>Promise<T>):Promise<T> {
      const at=now();let outcome:'ok'|'failed'='ok';
      try{return await run();}catch(error){outcome='failed';throw error;}
      finally{observeDirectWhatsApp(job,stageForStep(name),{durationMs:now()-at,outcome},write);}
    },
    emit() {
      if(emitted)return;emitted=true;
      const safe=Object.fromEntries(Object.entries(timings).filter(([key,value])=>numericTimings.has(key)&&duration(value)!==null)
        .map(([key,value])=>[key,duration(value)]));
      write({event:'whatsapp.direct.turn_timings',workspace_id:job.scope.workspaceId,waba_id:job.scope.wabaId,
        phone_number_id:job.scope.phoneNumberId,route_revision:job.expectedRevision,capture_id:job.captureId,
        decision_id:job.decisionId,total_ms:duration(now()-started),timings:safe});
    },
  };
}
