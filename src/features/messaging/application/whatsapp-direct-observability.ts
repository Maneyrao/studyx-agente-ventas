import { logger } from '@/lib/observability/structured-log';
import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs';

export type DirectWhatsAppStage = 'queue'|'model'|'repair'|'profile'|'commit'|'recovery'|'turn'|'typing_requested'|'send_accepted'|'receipt_applied'|'call_dispatch'|'call_accepted';
const safeCode=(value:unknown)=>typeof value==='string'&&/^[A-Z][A-Z0-9_:]{0,119}$/u.test(value)?value:null;
const duration=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.round(value):null;
/** Fixed schema: never spread caller metadata, errors, messages, URLs or credentials into operational logs. */
export function observeDirectWhatsApp(job: WhatsAppInboxJob,stage:DirectWhatsAppStage,
  facts:{durationMs?:number;decisionId?:string|null;reason?:string;outcome?:'ok'|'failed'|'cancelled'}={},write=logger.info) {
  write({event:'whatsapp.direct.stage',stage,workspace_id:job.scope.workspaceId,waba_id:job.scope.wabaId,
    phone_number_id:job.scope.phoneNumberId,route_revision:job.expectedRevision,capture_id:job.captureId,
    decision_id:facts.decisionId??job.decisionId,duration_ms:duration(facts.durationMs),reason:safeCode(facts.reason),outcome:facts.outcome??'ok'});
}
function stageForStep(name:string):DirectWhatsAppStage {
  if (/repair|rewrite|continu|feedback/u.test(name)) return 'repair';
  if (/recover/u.test(name)) return 'recovery';
  if (/profile|contact/u.test(name)) return 'profile';
  if (/commit|decision/u.test(name)) return 'commit';
  return 'model';
}
const numericTimings=new Set(['agent_a_brain_ms','planner_ms','interpreter_ms','composer_ms','model_ms','commit_ms','event_to_decision_ms','queue_ms']);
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
