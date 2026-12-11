import { claimWhatsAppInboxFixture } from '../helpers/claimed-whatsapp-inbox-job';
import { recoverWhatsAppLead } from '@/features/messaging/application/recover-whatsapp-lead';
import { randomInt,randomUUID } from 'node:crypto';
import { afterAll,afterEach,describe,expect,it,vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { flushSheetProjections,enqueueLeadProjection,leadProjectionKey } from '@/lib/services/projection.service';
import { runSelectedMemoryEmbeddingWorker } from '@/lib/services/selected-memory-embedding-worker.service';
import { scheduleDirectPostTurnMaintenance } from '@/features/messaging/application/whatsapp-direct-post-turn';
import * as postTurn from '@/features/messaging/application/whatsapp-direct-post-turn';
import { processCapture } from '@/features/messaging/application/run-whatsapp-direct-job';
import type { PostTurnMaintenanceScope } from '@/lib/services/post-turn-maintenance-scope';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
afterAll(async()=>{await db?.end();await sql.end();});afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
async function fixture(burst=false){
  const slug='post-turn-'+randomUUID(),sender='1512'+randomInt(100000000,999999999),enabledAt=new Date(Date.now()-1000).toISOString();
  const [workspace]=await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Post-turn fixture') RETURNING id`;
  const scope={workspaceId:String(workspace.id),wabaId:'123456789',phoneNumberId:'234567890'};
  await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
  stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','projection']);
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  vi.stubEnv('GOOGLE_SHEETS_SPREADSHEET_ID','fixture-post-turn');vi.stubEnv('GOOGLE_SHEETS_TAB_NAME','Leads');
  vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+sender,enabledAt,blocks:['post_turn']}));
  async function capture(referral:Record<string,string>={}){
    const messageId='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
      payload:{message:{id:messageId,from:sender,type:'text',text:{body:'Quiero aprender para mi trabajo'},referral,context:{id:'wamid.advertisement'}}}}],db!);
    const [row]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    return {...await ingestDirectWhatsAppCapture(String(row.id),scope,1),captureId:String(row.id)};
  }
  const source=await capture({source_url:'https://example.test/ad?utm_campaign=Equipo%20Norte&utm_content=video-1',source_id:'ad-1',ctwa_clid:'click-first'});
  if (burst) {
    const second=await capture();
    expect(second.batchId).toBe(source.batchId);
    expect(second.turnId).not.toBe(source.turnId);
  }
  const [contact]=await db!`SELECT contact_id FROM conversations WHERE id=${source.conversationId}::uuid`;
  const traceId=randomUUID();
  const committed=await commitAgentDecision({turn_id:source.turnId,trace_id:traceId,supports_multi_outbound:true,supports_send_fencing:true,
    agent_turn_v2:{schema_version:2,proposal:{schema_version:1,move:{schema_version:1,move:'ask_course_information',secondary_moves:[],vetoes:[],confidence:1},response:{messages:['Podemos verlo por aquí.'],call_offer:null},proposed_action:{type:'none'},
      course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[{type:'study_goal',key:'work_goal',value:'aprender para mi trabajo',source_quote:'Quiero aprender para mi trabajo',confidence:1}],confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null}},
    decision:{schema_version:3,intent:'commercial',kind:'reply',response:'Podemos verlo por aquí.',response_type:'commercial_reply',business_action:null,memory_candidates:[],missing_information:[],next_state:'completed',reason_code:'INFORMATION',confidence:1,retrieval_used:null},model:{provider:'deepseek-direct',model:'fixture',prompt_version:'fixture'}});
  const queueScope:PostTurnMaintenanceScope={workspace_id:scope.workspaceId,contact_id:String(contact.contact_id),batch_id:source.batchId,decision_id:committed.decision_id,created_after:enabledAt};
  const job={scope,expectedRevision:1,captureId:source.captureId,kind:'message' as const,token:randomUUID(),attempts:1,decisionId:null};
  Object.assign(job, await claimWhatsAppInboxFixture(db!, job));
  return {scope,queueScope,job,source,traceId,committed,capture,contactId:String(contact.contact_id),sender};
}
run('direct post-turn scoped maintenance and attribution',()=>{
  it('uses the signed turn when two conversations share one Meta identity',async()=>{
    const f=await fixture();
    await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id,status)
      SELECT contact_id,channel,channel_thread_id,'closed' FROM conversations WHERE id=${f.source.conversationId}`;
    const key=leadProjectionKey(f.scope.workspaceId,f.contactId);
    const [before]=await db!`SELECT source_key FROM sheet_projection_rows WHERE projection_key=${key}`;
    expect(before.source_key).toBe('agent-a-turn:'+f.source.turnId);
    const updateRow=vi.fn().mockResolvedValue(undefined);
    expect(await flushSheetProjections({worker_id:'two-chats',scope:f.queueScope,limit:1},{sql:db!,provider:{updateRow}}))
      .toMatchObject({completed:1});
    expect(updateRow).toHaveBeenCalledOnce();
  });

  it.each([false,true])('previews one held row, rechecks permissions and queues once (burst %s)',async burst=>{
    const f=await fixture(burst);
    const key=leadProjectionKey(f.scope.workspaceId,f.contactId);
    await db!`UPDATE sheet_projection_rows SET source_key=NULL,pilot_quarantined_at=now(),
      pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE projection_key=${key}`;
    const recover=(apply?:string)=>recoverWhatsAppLead(db!,'+'+f.sender,apply);
    vi.stubEnv('GOOGLE_SHEETS_TAB_NAME','Another tab');
    await expect(recover()).rejects.toThrow('CRM_EXACT_TARGET_REQUIRED');
    vi.stubEnv('GOOGLE_SHEETS_TAB_NAME','Leads');
    await db!`UPDATE sheet_projection_rows SET lease_until=now()+interval '1 minute' WHERE projection_key=${key}`;
    await expect(recover()).rejects.toThrow('CRM_EXACT_TARGET_REQUIRED');
    await db!`UPDATE sheet_projection_rows SET lease_until=NULL WHERE projection_key=${key}`;
    const preview=await recover();
    expect(preview.mode).toBe('preview');
    await expect(recoverWhatsAppLead(db!,'+14155550198')).rejects.toThrow('CRM_EXACT_TARGET_REQUIRED');
    stubWhatsAppPilotFixture(f.scope,'+'+f.sender,['turn','message']);
    await expect(recover(preview.fingerprint)).rejects.toThrow('CRM_SCOPE_DENIED');
    stubWhatsAppPilotFixture(f.scope,'+'+f.sender,['turn','message','projection']);
    await db!`UPDATE sheet_projection_rows SET updated_at=now() WHERE projection_key=${key}`;
    await expect(recover(preview.fingerprint)).rejects.toThrow('CRM_PREVIEW_CHANGED');
    expect((await db!`SELECT pilot_quarantine_reason FROM sheet_projection_rows WHERE projection_key=${key}`)[0].pilot_quarantine_reason).toBe('PILOT_SCOPE_DENIED');
    const fresh=await recover();
    expect(await recover(fresh.fingerprint)).toEqual({mode:'queued'});
    await expect(recover(fresh.fingerprint)).rejects.toThrow('CRM_EXACT_TARGET_REQUIRED');
    expect((await db!`SELECT state,source_key,pilot_quarantined_at FROM sheet_projection_rows WHERE projection_key=${key}`)[0])
      .toMatchObject({state:'pending',source_key:'agent-a-turn:'+f.source.turnId,pilot_quarantined_at:null});
  });
  it('preserves first/last attribution and writes the same scoped CRM row with a simulated provider',async()=>{
    const f=await fixture();await f.capture({source_url:'https://example.test/return?utm_campaign=Retorno&utm_content=video-2',source_id:'ad-2',ctwa_clid:'click-last'});
    const [membership]=await db!`SELECT metadata->'attribution' AS attribution FROM workspace_contacts WHERE workspace_id=${f.scope.workspaceId}::uuid AND contact_id=${f.contactId}::uuid`;
    expect(membership.attribution.first_touch).toMatchObject({utm_campaign:'Equipo Norte',utm_content:'video-1',ctwa_clid:'click-first'});
    expect(membership.attribution.last_touch).toMatchObject({utm_campaign:'Retorno',utm_content:'video-2',ctwa_clid:'click-last'});
    const [foreign]=await db!`INSERT INTO contacts(phone,channel_origin,status) VALUES(${'+1512'+randomInt(100000000,999999999)},'whatsapp','prospecto') RETURNING id`;
    await db!`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${f.scope.workspaceId}::uuid,${foreign.id},'whatsapp')`;
    await enqueueLeadProjection({workspaceId:f.scope.workspaceId,contactId:String(foreign.id),spreadsheetId:'fixture-post-turn',tabName:'Leads',telefono:'fixture',ultimaSenal:'fixture',traceId:f.traceId},{sql:db!});
    const updateRow=vi.fn().mockResolvedValue(undefined);
    expect(await flushSheetProjections({worker_id:'scoped-CRM',scope:f.queueScope,limit:2},{sql:db!,provider:{updateRow}})).toMatchObject({claimed:1,completed:1});
    expect(updateRow).toHaveBeenCalledOnce();expect(updateRow).toHaveBeenCalledWith(expect.objectContaining({contactId:f.contactId,values:expect.objectContaining({campana:'Equipo Norte',anuncio:'video-1'})}));
    expect((await db!`SELECT state,attempt_count FROM sheet_projection_rows WHERE projection_key=${leadProjectionKey(f.scope.workspaceId,String(foreign.id))}`)[0]).toMatchObject({state:'pending',attempt_count:0});
    expect(await flushSheetProjections({worker_id:'scoped-CRM-replay',scope:f.queueScope,limit:1},{sql:db!,provider:{updateRow}})).toMatchObject({claimed:0});
    expect(updateRow).toHaveBeenCalledOnce();
  });
  it('keeps CRM and memory work independent of a confirmed Graph refusal, with queue replay deduplication',async()=>{
    const f=await fixture(),tasks:Array<()=>Promise<void>>=[];
    const embed=vi.fn().mockResolvedValue(Array.from({length:768},(_,i)=>i===0?1:0));
    const flush=vi.fn().mockRejectedValue(new Error('simulated Sheets outage'));
    const deps={db:db!,schedule:(task:()=>Promise<void>)=>tasks.push(task),flush,embed:(input:Parameters<typeof runSelectedMemoryEmbeddingWorker>[0])=>runSelectedMemoryEmbeddingWorker(input,{sql:db!,embed})};
    const original=scheduleDirectPostTurnMaintenance;
    const scheduled=vi.spyOn(postTurn,'scheduleDirectPostTurnMaintenance').mockImplementation((job,turn)=>original(job,turn,deps));
    for(const [key,value]of Object.entries({AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_BRAIN_V1_SHADOW:'false',
      AGENT_A_PLANNERLESS_V2:'true',DEEPSEEK_API_KEY:'fixture',WHATSAPP_CLOUD_ACCESS_TOKEN:'fixture',
      WHATSAPP_CLOUD_PHONE_NUMBER_ID:f.scope.phoneNumberId,WHATSAPP_CLOUD_GRAPH_API_VERSION:'v26.0'}))vi.stubEnv(key,value);
    const transport=vi.fn<typeof fetch>(async()=>Response.json({error:{code:131026}},{status:400}));
    vi.stubGlobal('fetch',transport);
    try {
    expect(await processCapture(f.job)).toMatchObject({outcome:'held',classification:'failed_final'});
    expect(scheduled).toHaveBeenCalledOnce();
    expect(tasks).toHaveLength(1);expect(embed).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
    await tasks[0]();
    expect(flush).toHaveBeenCalledOnce();expect(embed).toHaveBeenCalledOnce();
    expect((await db!`SELECT embedding_state FROM selected_memories WHERE decision_id=${f.committed.decision_id}::uuid`)[0].embedding_state).toBe('ready');
    await tasks[0]();expect(embed).toHaveBeenCalledOnce();
    } finally {scheduled.mockRestore();}
  });
  it.each(['pause','revoke','disable'] as const)('revalidates %s after the real processor schedules deferred work',async(change)=>{
    const f=await fixture(),tasks:Array<()=>Promise<void>>=[];
    const flush=vi.fn(),project=vi.fn(),embed=vi.fn();
    const original=scheduleDirectPostTurnMaintenance;
    const scheduled=vi.spyOn(postTurn,'scheduleDirectPostTurnMaintenance').mockImplementation((job,turn)=>original(job,turn,
      {db:db!,schedule:task=>tasks.push(task),flush,project,embed}));
    for(const [key,value]of Object.entries({AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_BRAIN_V1_SHADOW:'false',
      AGENT_A_PLANNERLESS_V2:'true',DEEPSEEK_API_KEY:'fixture',WHATSAPP_CLOUD_ACCESS_TOKEN:'fixture',
      WHATSAPP_CLOUD_PHONE_NUMBER_ID:f.scope.phoneNumberId,WHATSAPP_CLOUD_GRAPH_API_VERSION:'v26.0'}))vi.stubEnv(key,value);
    vi.stubGlobal('fetch',vi.fn<typeof fetch>(async()=>Response.json({error:{code:131026}},{status:400})));
    try{
      await processCapture(f.job);expect(tasks).toHaveLength(1);
      if(change==='pause')await new PostgresWhatsAppRouteStore(db!).changeOwner(f.scope,1,'paused');
      else if(change==='revoke')vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','');
      else vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
      await tasks[0]();
      expect(flush).not.toHaveBeenCalled();expect(project).not.toHaveBeenCalled();expect(embed).not.toHaveBeenCalled();
    }finally{scheduled.mockRestore();}
  });
  it('embeds only new memories from this exact source batch and never mutates an older exhausted job',async()=>{
    const f=await fixture();
    const [old]=await db!`INSERT INTO selected_memories(contact_id,conversation_id,source_message_id,status,memory_type,memory_key,value_normalized,source_quote,confidence,dedupe_hash,embedding_state,embedding_attempts,embedding_max_attempts,created_at)
      VALUES(${f.contactId}::uuid,${f.source.conversationId}::uuid,${f.source.turnId}::uuid,'active','preference',${'old_'+randomUUID().replaceAll('-','')},'Anterior','Anterior',1,${randomUUID().replaceAll('-','').padEnd(64,'1')},'failed_retryable',3,3,now()-interval '1 day') RETURNING id`;
    const [current]=await db!`INSERT INTO selected_memories(contact_id,conversation_id,source_message_id,status,memory_type,memory_key,value_normalized,source_quote,confidence,dedupe_hash,embedding_state)
      VALUES(${f.contactId}::uuid,${f.source.conversationId}::uuid,${f.source.turnId}::uuid,'active','preference',${'new_'+randomUUID().replaceAll('-','')},'Actual','Actual',1,${randomUUID().replaceAll('-','').padEnd(64,'2')},'pending') RETURNING id`;
    const embed=vi.fn().mockResolvedValue(Array.from({length:768},(_,i)=>i===0?1:0));
    await db!`SET ROLE orchestrator_role`;
    try{expect(await runSelectedMemoryEmbeddingWorker({worker_id:'scoped-memory',scope:f.queueScope,limit:2},{sql:db!,embed})).toMatchObject({claimed:1,completed:1});}
    finally{await db!`RESET ROLE`;} 
    expect(embed).toHaveBeenCalledOnce();
    expect((await db!`SELECT embedding_state,embedding_attempts FROM selected_memories WHERE id=${old.id}`)[0]).toMatchObject({embedding_state:'failed_retryable',embedding_attempts:3});
    expect((await db!`SELECT embedding_state FROM selected_memories WHERE id=${current.id}`)[0].embedding_state).toBe('ready');
  });

});
