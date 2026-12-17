import { pilotDeployment, pilotHeartbeat } from '@/features/messaging/domain/pilot-7602';
import type {DbClient} from '@/lib/db/types';
import {jsonbParam} from '@/lib/db/json';
import {REQUIRED_FUNCTION_MARKERS,REQUIRED_SCHEMA_COLUMNS,REQUIRED_SCHEMA_FUNCTIONS,REQUIRED_SCHEMA_INDEXES,REQUIRED_SCHEMA_TABLES} from '../domain/required-schema';
import {inspectWhatsAppDirectEnvironment,type WhatsAppCapabilityCheck} from '../domain/whatsapp-direct-readiness';
async function bounded<T>(query:PromiseLike<T>&{cancel?:()=>unknown},timeoutMs=2000):Promise<T>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([query,new Promise<T>((_,reject)=>{timer=setTimeout(()=>{try{void Promise.resolve(query.cancel?.()).catch(()=>undefined);}catch{}reject(new Error('READINESS_TIMEOUT'));},timeoutMs);})]);}
 finally{clearTimeout(timer);}
}
/** Bounded read-only schema/role/route checks. No provider calls or writes. */
export async function inspectWhatsAppDirectReadiness(db:DbClient,env:Readonly<Record<string,string|undefined>>=process.env) {
 const configuration=inspectWhatsAppDirectEnvironment(env),checks=[...configuration.checks];
 let owner:string|null=null,revision:number|null=null,stuckClaimedBatches:number|null=null;
 let obligations:{kind:string;open_count:number;oldest_age_seconds:number|null}[]|null=null;
 let missingSchema:string[]|null=null;
 let systemJobs:{pending:number;held:number;dead:number;oldest_pending_age_seconds:number|null}|null=null;
 const add=(name:string,ready:boolean,reason:string)=>checks.push({name,required:true,ready,configured:ready,reason:ready?null:reason} satisfies WhatsAppCapabilityCheck);
 try {
  const query=db<{schema_ready:boolean;role_ready:boolean;application_role:boolean}[]>`
    WITH functions(signature) AS (VALUES
      ('studyx_private.whatsapp_recover_receipt_acceptance(uuid,text,text,uuid)'),
      ('studyx_private.whatsapp_capture_ingestible(uuid,uuid,text,text)'),
      ('studyx_private.whatsapp_inbox_settle_result(uuid,uuid,boolean,integer,boolean,uuid,text,text)'),
      ('studyx_private.whatsapp_capture_can_supersede(uuid,uuid,text,text)'),
      ('studyx_private.whatsapp_reopen_batch_jobs(uuid)'),
      ('public.assert_direct_bonus_acceptance_turn(uuid,uuid)'),
      ('public.claim_sheet_projection_rows(text,integer,integer,jsonb)'),
      ('studyx_private.whatsapp_line_owns(uuid,uuid,uuid,text,boolean)'),
      ('public.claim_central_enrollment_jobs(text,text,timestamptz,uuid,integer,text,boolean)'),
      ('public.claim_sheet_projection_rows(text,integer,integer,text,boolean)'),
      ('public.sweep_stale_whatsapp_batches(uuid,integer,text)'),
      ('public.claim_memory_embeddings(text,integer,integer,jsonb)'),
      ('studyx_private.whatsapp_defer_transient_media(uuid,text,text,bigint,jsonb)'),
      ('studyx_private.whatsapp_public_media_policy(jsonb)'),
      ('studyx_private.whatsapp_continuation_touch(uuid,text,text,bigint,uuid)'),
      ('studyx_private.whatsapp_deferred_media_current(uuid,uuid,text,text,bigint,jsonb)')),
    columns(schema_name,table_name,column_name) AS (VALUES
      ('public','inbound_batches','direct_recovery_feedback'),
      ('public','outbound_deliveries','physical_send_completed_at'),
      ('public','outbound_deliveries','call_offer_counted_at'),
      ('studyx_private','whatsapp_direct_attempts','receipt_applied_status'),
      ('studyx_private','whatsapp_inbox_jobs','failure_count'),
      ('studyx_private','whatsapp_inbox_jobs','settlement_kind'),
      ('studyx_private','whatsapp_inbox_jobs','media_deferred_proof'),
      ('public','promotion_offers','pending_acceptance_turn_id'),
      ('public','promotion_offers','pending_acceptance_offer_version'),
      ('public','promotion_offers','pending_acceptance_scope'),
      ('public','promotion_offers','pending_acceptance_created_at'))
    SELECT (to_regclass('studyx_private.whatsapp_inbox_jobs') IS NOT NULL
      AND to_regclass('studyx_private.whatsapp_direct_attempts') IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM functions WHERE to_regprocedure(signature) IS NULL)
      AND NOT EXISTS(SELECT 1 FROM columns expected WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_attribute actual
        JOIN pg_catalog.pg_class relation ON relation.oid=actual.attrelid
        JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace
        WHERE namespace.nspname=expected.schema_name AND relation.relname=expected.table_name
          AND actual.attname=expected.column_name AND actual.attnum>0 AND NOT actual.attisdropped))) AS schema_ready,
    (current_user='orchestrator_role' OR (current_user='service_role' AND NOT ${pilotDeployment(env)}::boolean)) AS application_role,
    (coalesce(has_schema_privilege(current_user,to_regnamespace('studyx_private'),'USAGE'),false)
      AND coalesce(has_table_privilege(current_user,to_regclass('studyx_private.whatsapp_webhook_inbox'),'SELECT'),false)
      AND coalesce(has_table_privilege(current_user,to_regclass('studyx_private.whatsapp_webhook_inbox'),'INSERT'),false)
      AND NOT EXISTS(SELECT 1 FROM functions WHERE NOT coalesce(has_function_privilege(current_user,to_regprocedure(signature),'EXECUTE'),false))) AS role_ready`;
  const [proof]=await bounded(query,pilotDeployment(env)?6500:2000);
  add('direct_schema',proof?.schema_ready===true,'DIRECT_MIGRATIONS_MISSING');
  add('direct_database_permissions',proof?.role_ready===true,'DIRECT_DATABASE_PERMISSIONS_MISSING');
  checks.push({name:'application_database_role',required:pilotDeployment(env),ready:proof?.application_role===true,configured:true,reason:proof?.application_role?null:'DATABASE_ROLE_NOT_APPLICATION'});
  try{
   const missing=await bounded(db<{name:string}[]>`SELECT s AS name FROM unnest(${[...REQUIRED_SCHEMA_FUNCTIONS]}::text[]) s WHERE to_regprocedure(s) IS NULL
     UNION ALL SELECT t FROM unnest(${[...REQUIRED_SCHEMA_TABLES]}::text[]) t WHERE to_regclass(t) IS NULL
     UNION ALL SELECT c.table_name||'.'||c.column_name||' (migration '||c.migration||')'
       FROM jsonb_to_recordset(${jsonbParam(db,REQUIRED_SCHEMA_COLUMNS.map(c=>({table_name:c.table,column_name:c.column,migration:c.migration})))})
         AS c(table_name text,column_name text,migration text)
       WHERE to_regclass(c.table_name) IS NULL OR NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass(c.table_name)
         AND a.attname=c.column_name AND a.attnum>0 AND NOT a.attisdropped)
     UNION ALL SELECT i.name||' (index, migration '||i.migration||')'
       FROM jsonb_to_recordset(${jsonbParam(db,[...REQUIRED_SCHEMA_INDEXES])}) AS i(name text,migration text)
       WHERE NOT EXISTS(SELECT 1 FROM pg_index x WHERE x.indexrelid=to_regclass(i.name) AND x.indisvalid AND x.indisready)
     UNION ALL SELECT m.signature||' (definition predates migration '||m.migration||')'
       FROM jsonb_to_recordset(${jsonbParam(db,[...REQUIRED_FUNCTION_MARKERS])}) AS m(signature text,marker text,migration text)
       WHERE to_regprocedure(m.signature) IS NOT NULL
         AND position(m.marker in pg_get_functiondef(to_regprocedure(m.signature)))=0`);
   missingSchema=missing.map(row=>row.name);
  }catch{missingSchema=null;}
  add('schema_objects',missingSchema!==null&&missingSchema.length===0,missingSchema===null?'SCHEMA_OBJECTS_UNKNOWN':'SCHEMA_OBJECTS_MISSING');
  try{
   const [beat]=await bounded(db<{age_seconds:number|null}[]>`SELECT ceil(extract(epoch FROM clock_timestamp()-last_started_at))::int AS age_seconds
     FROM studyx_private.cron_runs WHERE name=${pilotDeployment(env) ? pilotHeartbeat : 'whatsapp-recovery'}`);
   add('cron_whatsapp_recovery',beat?.age_seconds!=null&&beat.age_seconds<=300,beat?'CRON_WHATSAPP_RECOVERY_STALE':'CRON_WHATSAPP_RECOVERY_NEVER_RAN');
  }catch{add('cron_whatsapp_recovery',false,'CRON_HEARTBEAT_UNKNOWN');}
  try{obligations=await bounded(db<{kind:string;open_count:number;oldest_age_seconds:number|null}[]>`SELECT * FROM studyx_private.ops_obligations()`);}
  catch{obligations=null;}
  const open=obligations?.filter(o=>o.open_count>0)??[];
  checks.push({name:'ops_obligations',required:false,ready:obligations!==null&&open.length===0,configured:obligations!==null,
   reason:obligations===null?'OPS_OBLIGATIONS_UNKNOWN':open.length>0?'OPS_OBLIGATIONS_OPEN':null});
  const scope=configuration.scope;
  if(scope){
   if (pilotDeployment(env)) {
    const { pilotOwnershipReady } = await import('@/features/messaging/adapters/pilot-7602-ownership');
    const publicLine = 'mode' in scope;
    add(publicLine ? 'pilot_public_line' : 'pilot_contact_exclusive', await bounded(pilotOwnershipReady(db,env)),
      publicLine ? 'PILOT_PUBLIC_LINE_NOT_READY' : 'PILOT_CONTACT_NOT_EXCLUSIVE');
   }
   const [route]=await bounded(db<{owner:string;revision:number|string}[]>`SELECT owner,revision FROM studyx_private.whatsapp_routes
     WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}`);
   owner=route?.owner??null;revision=route?Number(route.revision):null;
   const expected=env.STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION;
   add('direct_route',owner==='meta'&&(!expected||Number(expected)===revision),'DIRECT_ROUTE_OWNER_OR_REVISION_MISMATCH');
   let uncertainSends: number | null = null;
   try {
     const [row] = await bounded(db<{count:number}[]>`SELECT studyx_private.whatsapp_uncertain_send_count(
       ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS count`);
     uncertainSends = row.count;
   } catch { /* Diagnostic only. Keep the channel serving other contacts. */ }
   checks.push({name:'uncertain_contact_sends',required:false,ready:uncertainSends===0,configured:uncertainSends!==null,
     reason:uncertainSends===0?null:uncertainSends===null?'UNCERTAIN_SEND_COUNT_UNKNOWN':'WHATSAPP_SEND_AWAITING_EVIDENCE'});
   // Claimed turns whose lease expired over 2 min ago: a live job re-claims within seconds, so nobody will finish these.
   // Reported only (not required); its own failure never flips readiness.
   try{
    const [stuck]=await bounded(db<{count:number}[]>`SELECT count(DISTINCT b.id)::int AS count FROM studyx_private.whatsapp_webhook_inbox i
      JOIN inbound_batches b ON b.id=i.direct_batch_id
      WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.business_account_id=${scope.wabaId} AND i.phone_number_id=${scope.phoneNumberId}
        AND b.state='claimed' AND b.lease_until<clock_timestamp()-interval '2 minutes'`);
    stuckClaimedBatches=stuck?.count??0;
   }catch{stuckClaimedBatches=null;}
   checks.push({name:'stuck_claimed_batches',required:false,ready:stuckClaimedBatches===0,configured:stuckClaimedBatches!==null,reason:stuckClaimedBatches===0?null:stuckClaimedBatches===null?'STUCK_CLAIMED_BATCHES_UNKNOWN':'STUCK_CLAIMED_BATCHES'});
   // System-initiated sends queued in the per-chat lane. Reported only: a backlog never pauses inbound replies.
   try{
    const [jobs]=await bounded(db<{pending:number;held:number;dead:number;oldest_pending_age_seconds:number|null}[]>`
      SELECT * FROM studyx_private.whatsapp_system_job_stats(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`);
    systemJobs={pending:jobs.pending,held:jobs.held,dead:jobs.dead,oldest_pending_age_seconds:jobs.oldest_pending_age_seconds};
   }catch{systemJobs=null;}
   const sj=(name:string,bad:boolean,reason:string)=>checks.push({name,required:false,ready:systemJobs!==null&&!bad,configured:systemJobs!==null,
     reason:systemJobs===null?'SYSTEM_JOB_COUNTS_UNKNOWN':bad?reason:null});
   sj('system_jobs_pending',(systemJobs?.oldest_pending_age_seconds??0)>900,'SYSTEM_JOBS_PENDING_STALE');
   sj('system_jobs_held',(systemJobs?.held??0)>0,'SYSTEM_JOBS_HELD');
   sj('system_jobs_dead',(systemJobs?.dead??0)>0,'SYSTEM_JOBS_DEAD');
  }else add('direct_route',false,'CHANNEL_SCOPE_MISMATCH');
 }catch{add('direct_database',false,'DIRECT_DATABASE_UNAVAILABLE');}
 return {ready:checks.filter(c=>c.required).every(c=>c.ready),checks,owner,revision,stuck_claimed_batches:stuckClaimedBatches,missing_schema_objects:missingSchema,obligations,degraded:(obligations?.some(o=>o.open_count>0)??false),system_jobs:systemJobs,stabilization_mode:configuration.stabilizationMode,stabilization_blocks:configuration.stabilizationBlocks};
}
