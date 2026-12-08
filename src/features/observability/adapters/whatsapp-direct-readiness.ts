import type {DbClient} from '@/lib/db/types';
import {inspectWhatsAppDirectEnvironment,type WhatsAppCapabilityCheck} from '../domain/whatsapp-direct-readiness';
async function bounded<T>(query:PromiseLike<T>&{cancel?:()=>unknown}):Promise<T>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([query,new Promise<T>((_,reject)=>{timer=setTimeout(()=>{try{query.cancel?.();}catch{}reject(new Error('READINESS_TIMEOUT'));},2000);})]);}
 finally{clearTimeout(timer);}
}
/** Bounded read-only schema/role/route checks. No provider calls or writes. */
export async function inspectWhatsAppDirectReadiness(db:DbClient,env:Readonly<Record<string,string|undefined>>=process.env) {
 const configuration=inspectWhatsAppDirectEnvironment(env),checks=[...configuration.checks];
 let owner:string|null=null,revision:number|null=null;
 const add=(name:string,ready:boolean,reason:string)=>checks.push({name,required:true,ready,configured:ready,reason:ready?null:reason} satisfies WhatsAppCapabilityCheck);
 try {
  const query=db<{schema_ready:boolean;role_ready:boolean}[]>`SELECT
    (to_regclass('studyx_private.whatsapp_inbox_jobs') IS NOT NULL AND to_regclass('studyx_private.whatsapp_direct_attempts') IS NOT NULL
      AND to_regprocedure('studyx_private.whatsapp_capture_ingestible(uuid,uuid,text,text)') IS NOT NULL) AS schema_ready,
    (current_user IN ('orchestrator_role','service_role') AND has_schema_privilege(current_user,'studyx_private','USAGE')
      AND has_table_privilege(current_user,'studyx_private.whatsapp_webhook_inbox','SELECT')
      AND has_table_privilege(current_user,'studyx_private.whatsapp_webhook_inbox','INSERT')) AS role_ready`;
  const [proof]=await bounded(query);
  add('direct_schema',proof?.schema_ready===true,'DIRECT_MIGRATIONS_MISSING');
  add('direct_database_permissions',proof?.role_ready===true,'DIRECT_DATABASE_PERMISSIONS_MISSING');
  const scope=configuration.scope;
  if(scope){
   const [route]=await bounded(db<{owner:string;revision:number|string}[]>`SELECT owner,revision FROM studyx_private.whatsapp_routes
     WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}`);
   owner=route?.owner??null;revision=route?Number(route.revision):null;
   const expected=env.STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION;
   add('direct_route',owner==='meta'&&(!expected||Number(expected)===revision),'DIRECT_ROUTE_OWNER_OR_REVISION_MISMATCH');
  }else add('direct_route',false,'CHANNEL_SCOPE_MISMATCH');
 }catch{add('direct_database',false,'DIRECT_DATABASE_UNAVAILABLE');}
 return {ready:checks.filter(c=>c.required).every(c=>c.ready),checks,owner,revision,stabilization_blocks:configuration.stabilizationBlocks};
}
