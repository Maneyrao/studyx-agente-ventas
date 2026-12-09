import { openPublicStabilizationFixture } from '../helpers/whatsapp-pilot-fixture';
import {randomInt,randomUUID} from 'node:crypto';
import {afterAll,afterEach,describe,it,expect,vi} from 'vitest';
import {openIndependentLocalTestDatabases} from '../helpers/db';
import {stubWhatsAppPilotFixture} from '../helpers/whatsapp-pilot-fixture';
import {sql} from '@/lib/db/orchestrator';
import {captureWhatsAppWebhookBatch} from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import {PostgresWhatsAppRouteStore} from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import {PostgresWhatsAppInboxJobs} from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import {drainWhatsAppInbox} from '@/features/messaging/application/drain-whatsapp-inbox';
import * as ingestion from '@/lib/services/ingestion.service';
import {normalizeDirectWhatsAppMediaCapture} from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import {processCapture,processStatus} from '@/features/messaging/application/run-whatsapp-direct-job';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const clients=process.env.TEST_DATABASE_URL?openIndependentLocalTestDatabases(2):[];
afterAll(async()=>{await Promise.all(clients.map(db=>db.end()));await sql.end();});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
async function fixture(kind:'audio'|'image'='audio',caption?:string,publicLine=false) {
 const db=clients[0],slug='media-recover-'+randomUUID(),sender='1512'+randomInt(10000000,99999999);
 const [workspace]=await db`INSERT INTO workspaces(slug,display_name,environment,metadata) VALUES(${slug},'Media recovery','staging',
   ${db.json({payment_options:[{code:'monthly_12',currency:'USD',total_amount:'360.00',installments:12,installment_amount:'30.00',payment_link:'https://example.test/12'}]})}) RETURNING id`;
 const scope={workspaceId:String(workspace.id),wabaId:String(randomInt(100000,999999)),phoneNumberId:String(randomInt(100000,999999))};
 await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery)
   VALUES(${scope.workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',${db.json({modality:'online',classes:16})})`;
 await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
 stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','media','projection']);
 if(publicLine){vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED','true');vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...scope,mode:'public',allowedEffects:['turn','message','media','projection']}));}
 for(const [key,value] of Object.entries({BUSINESS_WORKSPACE_SLUG:slug,STUDYX_WHATSAPP_DIRECT_ENABLED:'true',
   AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_BRAIN_V1_SHADOW:'false',AGENT_A_PLANNERLESS_V2:'true',AGENT_A_ADVISOR_NAME:'Emma',
   ORCHESTRATOR_API_KEY:'synthetic',ORCHESTRATOR_KEY_ID:'synthetic',STUDYX_SIGNING_SECRET:'synthetic',CRON_SECRET:'synthetic',DEEPSEEK_API_KEY:'synthetic',
   PAYMENT_LINK_12M:'https://example.test/12',PAYMENT_LINK_6M:'https://example.test/6',PAYMENT_LINK_CONTADO:'https://example.test/1',
   WHATSAPP_CLOUD_ACCESS_TOKEN:'synthetic',WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId,WHATSAPP_CLOUD_GRAPH_API_VERSION:'v26.0',
   STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify({...scope,participantPhoneE164:'+'+sender,enabledAt:new Date(Date.now()-1000).toISOString(),blocks:['media_recovery']})}))vi.stubEnv(key,value);
 const counters={media:0,model:0,sends:0};
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(input instanceof Request?input.url:String(input));
   if(url.hostname==='graph.facebook.com'&&!url.pathname.endsWith('/messages')){counters.media++;throw new DOMException('The operation was aborted','AbortError');}
   if(url.hostname==='graph.facebook.com'&&url.pathname.endsWith('/messages')){
     const body=JSON.parse(String(init?.body));if(body.typing_indicator)return Response.json({success:true});
     counters.sends++;return Response.json({messages:[{id:'wamid.out.'+randomUUID()}]});
   }
   if(url.href==='https://api.deepseek.com/responses'){
     counters.model++;return Response.json({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({
       schema_version:1,move:{schema_version:1,move:'ask_course_information',secondary_moves:[],vetoes:[],confidence:1},
       response:{messages:['Qué te gustaría aprender?'],call_offer:null},proposed_action:{type:'none'},course_mentions:[],
       profile_updates:[],profile_requests:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],repair_of:null,
     })}]}]});
   }
   throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
 }));
 const capture=async(message:Record<string,unknown>,from=sender,occurredAt=new Date().toISOString())=>{
   const id='wamid.'+randomUUID();await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
     {kind:'message',message_id:id,status:'',occurred_at:occurredAt,payload:{message:{...message,id,from}}}],db);
   const [row]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;return String(row.id);
 };
 const old=await capture({type:kind,[kind]:{id:'789',mime_type:kind==='audio'?'audio/ogg':'image/png',sha256:'a'.repeat(64),...(caption?{caption}:{})}});
 const jobs=(client=db)=>new PostgresWhatsAppInboxJobs(client,scope);
 const drain=(limit=1)=>drainWhatsAppInbox({enabled:true,jobs:jobs(),limit,workerId:'media-'+randomUUID(),processCapture,processStatus});
 return {db,scope,sender,old,capture,counters,jobs,drain};
}
run('transient media followed by supported text',()=>{
 it.each(['audio','image'] as const)('keeps timed-out %s recoverable and unblocks real ingress/drain without a second media request',async kind=>{
   const caption=kind==='image'?'Me interesa el certificado':undefined;
   const f=await fixture(kind,caption);
   expect(await f.drain()).toMatchObject({failed:1});expect(f.counters.media).toBe(1);
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()+interval '30 seconds' WHERE capture_id=${f.old}::uuid`;
   const text=await f.capture({type:'text',text:{body:'Quiero aprender inglés'}});
   const resumed=await f.jobs().claim('new-text',120000);
   expect(resumed).not.toBeNull();expect(resumed?.captureId).toBe(f.old);
   const result=await processCapture({...resumed!,deadlineAt:Date.now()+45000});
   expect(result.outcome).toBe('waiting');expect(f.counters.media).toBe(1);
   const joined=await f.db`SELECT id,direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=ANY(${[f.old,text]}::uuid[])`;
   expect(joined[0].direct_batch_id).toBeTruthy();expect(joined[0].direct_batch_id).toBe(joined[1].direct_batch_id);
   const contents=await f.db`SELECT content FROM messages WHERE batch_id=${joined[0].direct_batch_id}::uuid ORDER BY created_at,id`;
   expect(contents.map(row=>row.content)).toEqual(expect.arrayContaining([kind==='audio'?'[audio_no_transcrito]':caption+'\n[imagen_no_interpretada]','Quiero aprender inglés']));
   await f.jobs().retry(resumed!,1000);
   await f.db`UPDATE inbound_batches SET due_at=now() WHERE id=${joined[0].direct_batch_id}::uuid`;
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id=ANY(${[f.old,text]}::uuid[])`;
   await f.drain(2);expect(f.counters).toEqual({media:1,model:1,sends:1});
   await f.drain(2);expect(f.counters).toEqual({media:1,model:1,sends:1});
 });
 it.each([
   {type:'text',text:{body:''}},
   {type:'text',text:{body:'   '}},
   {type:'text',text:{body:'\u00a0\ufeff'}},
   {type:'text',text:{body:'🙂'.repeat(2049)}},
   {type:'interactive',interactive:{type:'button_reply',button_reply:{id:'not-a-label'}}},
   {type:'reaction',reaction:{emoji:'👍',message_id:'wamid.previous'}},
 ])('does not bypass failed media for an invalid or unsupported successor: $type',async message=>{
   const f=await fixture();await f.drain();
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()+interval '30 seconds' WHERE capture_id=${f.old}::uuid`;
   await f.capture(message);
   expect(await f.jobs().claim('invalid-successor',120000)).toBeNull();
   const [row]=await f.db`SELECT media_deferred_proof,failure_count,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${f.old}::uuid`;
   expect(row).toMatchObject({media_deferred_proof:null,failure_count:1,state:'pending'});
 });
 it('creates one durable proof and respects later backoff instead of waking it on every scan',async()=>{
   const f=await fixture();await f.drain();const text=await f.capture({type:'button',button:{text:'Continuemos por texto',payload:'private-id'}});
   const job=(await f.jobs().claim('one-proof',120000))!;expect(job).toBeTruthy();
   const [first]=await f.db`SELECT media_deferred_proof,failure_count FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${f.old}::uuid`;
   expect(first.media_deferred_proof).toMatchObject({version:1,captureId:f.old,successorCaptureId:text,revision:1});
   expect(first.failure_count).toBe(1);
   await f.jobs().retry(job,30000);
   await f.capture({type:'text',text:{body:'Otro fragmento'}});
   expect(await f.jobs().claim('no-spin',120000)).toBeNull();
   const [second]=await f.db`SELECT media_deferred_proof,failure_count,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${f.old}::uuid`;
   expect(second).toMatchObject({media_deferred_proof:first.media_deferred_proof,failure_count:1,state:'pending'});
 });
 it('revalidates the recovery block and owner before consuming a deferred proof',async()=>{
   const f=await fixture();await f.drain();await f.capture({type:'text',text:{body:'Lo escribo por acá'}});
   expect(await f.jobs().claim('proof-guard',120000)).toBeTruthy();
   const original=JSON.parse(process.env.STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON!);
   vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...original,blocks:['calls']}));
   await expect(normalizeDirectWhatsAppMediaCapture(f.scope,f.old,1,{db:f.db})).rejects.toThrow('WHATSAPP_MEDIA_UNAVAILABLE');
   vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify(original));
   await new PostgresWhatsAppRouteStore(f.db).changeOwner(f.scope,1,'botpress');
   await expect(normalizeDirectWhatsAppMediaCapture(f.scope,f.old,1,{db:f.db})).rejects.toThrow('WHATSAPP_MEDIA_NOT_AUTHORIZED');
 });
 it('preserves STOP captions through the actual drain before any media request',async()=>{
   const f=await fixture('image','STOP');await f.drain(2);
   const [row]=await f.db`SELECT p.consent_status,m.content FROM studyx_private.whatsapp_webhook_inbox i
     JOIN messages m ON m.batch_id=i.direct_batch_id JOIN contact_channel_permissions p ON p.contact_id=m.contact_id AND p.channel='whatsapp'
     WHERE i.id=${f.old}::uuid AND m.direction='inbound'`;
   expect(row).toMatchObject({consent_status:'revoked',content:'STOP'});
   expect(f.counters.media).toBe(0);expect(f.counters.model).toBe(0);
 });
 it('recovers a crash after media attachment before the text without losing caption or creating two replies',async()=>{
   const f=await fixture('image','Quiero consultar esto');await f.drain();const text=await f.capture({type:'text',text:{body:'Lo importante es el certificado'}});
   const job=(await f.jobs().claim('crash-after-source',120000))!;
   const real=ingestion.ingestDirectWhatsAppCapture;
   const crashed=vi.spyOn(ingestion,'ingestDirectWhatsAppCapture').mockImplementation(async(id,...args)=>{
     if(id===text)throw new Error('SIMULATED_AFTER_SOURCE_ATTACHMENT');return real(id,...args);
   });
   await expect(processCapture({...job,deadlineAt:Date.now()+45000})).rejects.toThrow('SIMULATED_AFTER_SOURCE_ATTACHMENT');crashed.mockRestore();
   const [source]=await f.db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${f.old}::uuid`;
   expect(source.direct_batch_id).toBeTruthy();
   expect((await f.db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${text}::uuid`)[0].direct_batch_id).toBeNull();
   await f.jobs().retry(job);await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id=${f.old}::uuid`;
   await f.db`UPDATE inbound_batches SET due_at=now()-interval '1 second',hard_deadline_at=now()-interval '1 second' WHERE id=${source.direct_batch_id}::uuid`;
   const resumed=(await f.jobs().claim('resume-after-source',120000))!;
   const status=await processCapture({...resumed,deadlineAt:Date.now()+45000});
   if(status.outcome==='done')await f.jobs().finish(resumed);else if(status.outcome==='held')await f.jobs().retry(resumed,0,true);else await f.jobs().retry(resumed,1000);
   const [newer]=await f.db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${text}::uuid`;expect(newer.direct_batch_id).toBeTruthy();
   await f.db`UPDATE inbound_batches SET due_at=least(now(),hard_deadline_at) WHERE id=${newer.direct_batch_id}::uuid AND state='waiting'`;
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id=ANY(${[f.old,text]}::uuid[]) AND state='pending'`;
   await f.drain(2);await f.drain(2);
   expect(f.counters).toEqual({media:1,model:1,sends:1});
   const contents=await f.db`SELECT m.content FROM messages m JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=m.batch_id
     WHERE i.id=ANY(${[f.old,text]}::uuid[]) AND m.direction='inbound'`;
   expect(contents.map(row=>row.content)).toEqual(expect.arrayContaining(['Quiero consultar esto\n[imagen_no_interpretada]','Lo importante es el certificado']));
 });
 it.each([false,true])('binds the earliest supported successor without crossing chats, public=%s',async publicLine=>{
   const f=await fixture('audio',undefined,true);
   if(publicLine) openPublicStabilizationFixture();
   await f.drain();
   const first=await f.capture({type:'interactive',interactive:{type:'list_reply',list_reply:{id:'first',title:'Primera respuesta'}}},f.sender,new Date(Date.now()-86400000).toISOString());
   await f.capture({type:'text',text:{body:'Segunda respuesta'}});
   const other=await f.capture({type:'text',text:{body:'Quiero consultar un curso'}},'1513'+randomInt(10000000,99999999));
   const claims=await Promise.all([f.jobs().claim('consumer-a',120000),f.jobs(clients[1]).claim('consumer-b',120000)]);
   expect(claims.filter(Boolean)).toHaveLength(2);expect(claims.some(job=>job?.captureId===other)).toBe(true);
   const [proof]=await f.db`SELECT media_deferred_proof FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${f.old}::uuid`;
   expect(proof.media_deferred_proof.successorCaptureId).toBe(first);
   for(const job of claims){
     const status=await processCapture({...job!,deadlineAt:Date.now()+45000});
     expect(status.outcome).toBe('waiting');await f.jobs().retry(job!,1000);
   }
   await f.db`UPDATE inbound_batches SET due_at=now() WHERE id IN(SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${f.scope.workspaceId}::uuid)`;
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id IN(SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${f.scope.workspaceId}::uuid) AND state='pending'`;
   await f.drain(5);expect(f.counters).toEqual({media:1,model:2,sends:2});
 });

 it('does not revive media captured before the recovery opening',async()=>{
   const f=await fixture();await f.drain();
   await f.db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()+interval '30 seconds' WHERE capture_id=${f.old}::uuid`;
   const policy=JSON.parse(process.env.STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON!);
   vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...policy,enabledAt:new Date().toISOString()}));
   await f.capture({type:'text',text:{body:'Un texto nuevo no autoriza reprocesar el pasado'}});
   expect(await f.jobs().claim('historical-held',120000)).toBeNull();
   const [old]=await f.db`SELECT media_deferred_proof,failure_count,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${f.old}::uuid`;
   expect(old).toMatchObject({media_deferred_proof:null,failure_count:1,state:'pending'});expect(f.counters.media).toBe(1);
 });
 it('creates and consumes the scoped proof under the runtime application role',async()=>{
   const f=await fixture('image','Consulta escrita preservada');await f.drain();
   await f.capture({type:'text',text:{body:'Lo importante va por texto'}});
   await f.db.begin(async tx=>{
     await tx`SET LOCAL ROLE orchestrator_role`;
     const jobs=new PostgresWhatsAppInboxJobs(tx,f.scope),job=await jobs.claim('runtime-role',120000);
     expect(job).toBeTruthy();
     const media=await normalizeDirectWhatsAppMediaCapture(f.scope,f.old,1,{db:tx});
     expect(media).toMatchObject({text:'Consulta escrita preservada\n[imagen_no_interpretada]',kind:'image'});
     expect(f.counters.media).toBe(1);
   });
 });

});
