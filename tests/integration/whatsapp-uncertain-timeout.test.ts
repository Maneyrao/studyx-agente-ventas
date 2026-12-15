import { afterAll,beforeAll,describe,it,expect,vi } from 'vitest';
import { randomInt,randomUUID } from 'node:crypto';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import { recoverDirectWhatsAppEffects } from '@/features/messaging/application/recover-whatsapp-direct-effects';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sendAuthorizedWhatsAppParts } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import { AmbiguousChannelError,type WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
run('uncertain WhatsApp send timeout',()=>{
  let db:ReturnType<typeof openLocalTestDatabase>;
  const slug=`uncertain-timeout-${randomUUID()}`;
  let workspaceId:string;
  beforeAll(async()=>{
    db=openLocalTestDatabase();vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const [w]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Uncertain timeout') RETURNING id`;workspaceId=w.id;
  });
  afterAll(async()=>{vi.unstubAllEnvs();await db?.end();await sql.end();});
  async function prepare(sharedScope?:{workspaceId:string;wabaId:string;phoneNumberId:string},sameSender?:string){
    const scope=sharedScope??{workspaceId,wabaId:String(randomInt(1e6,1e7)),phoneNumberId:String(randomInt(1e6,1e7))};
    if(!sharedScope) await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
    const sender=sameSender??`1512${randomInt(1e8,1e9)}`,incoming=`wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','media','projection']);
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'message',message_id:incoming,status:'',occurred_at:new Date().toISOString(),payload:{message:{id:incoming,from:sender,type:'text',text:{body:'Hola'}}}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${incoming}`;
    const turn=await ingestDirectWhatsAppCapture(capture.id,scope,1),traceId=randomUUID();
    await commitAgentDecision({turn_id:turn.turnId,trace_id:traceId,supports_send_fencing:true,supports_multi_outbound:true,
      agent_turn_v2:{schema_version:2 as const,proposal:{schema_version:1,move:{schema_version:1,move:'ask_course_information',secondary_moves:[],vetoes:[],confidence:1},
        response:{messages:['Podemos seguir por aquí.'],call_offer:null},proposed_action:{type:'none'},course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],
        confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null}},
      decision:{schema_version:3,intent:'commercial',kind:'reply',response:'Podemos seguir por aquí.',response_type:'commercial_reply',business_action:null,memory_candidates:[],
        missing_information:[],next_state:'completed',reason_code:'INFORMATION',confidence:0.9,retrieval_used:null},
      model:{provider:'deepseek-direct',model:'fixture',prompt_version:'transport-fixture'}});
    const parts=await db<{id:string;attempt:number}[]>`SELECT od.message_id AS id,od.attempt_count AS attempt FROM outbound_deliveries od
      JOIN agent_decision_outbound_parts p ON p.message_id=od.message_id JOIN agent_decisions ad ON ad.id=p.decision_id
      WHERE ad.trace_id=${traceId}::uuid ORDER BY p.part_index`;
    const wamid=`wamid.${randomUUID()}`;
    const sendText=vi.fn<WhatsAppMediaChannel['sendText']>().mockResolvedValue({providerMessageId:wamid,acceptedAt:new Date().toISOString()});
    const channel:WhatsAppMediaChannel={provider:'whatsapp_cloud',channel:'whatsapp',integrationId:`${scope.wabaId}:${scope.phoneNumberId}`,maxTextLength:4096,
      sendText,sendDocument:vi.fn(),sendImage:vi.fn(),signalTyping:vi.fn().mockResolvedValue(undefined)};
    return {input:{scope,revision:1,traceId,parts},channel,sendText,wamid,sender,turn};
  }
  type F=Awaited<ReturnType<typeof prepare>>;
  const go=(f:F)=>sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel});
  async function makeUncertain(f:F){
    f.sendText.mockRejectedValueOnce(new AmbiguousChannelError());
    expect((await go(f))[0].outcome).toBe('uncertain');
  }
  const age=(f:F,minutes:number)=>db`UPDATE studyx_private.whatsapp_send_intents SET lease_until=clock_timestamp()-${minutes+' minutes'}::interval
    WHERE outbound_id=${f.input.parts[0].id}::uuid`;
  const probe=async(f:F)=>({
    intent:(await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${f.input.parts[0].id}::uuid`)[0],
    delivery:(await db`SELECT id,state,last_error_code,provider_message_id,reconciliation_state,physical_send_state FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`)[0],
    outbox:await db`SELECT oe.state,oe.last_error_code FROM outbox_events oe JOIN outbound_deliveries od ON od.id=oe.delivery_id WHERE od.message_id=${f.input.parts[0].id}::uuid`});
  const sendReserve=(f:F,contact:string,key:string)=>db`SELECT * FROM studyx_private.whatsapp_send_reserve(${f.input.scope.workspaceId}::uuid,${f.input.scope.wabaId},${f.input.scope.phoneNumberId},
    'meta',1,${key},${contact}::uuid,NULL,NULL,NULL)`;
  const contactOf=async(f:F)=>(await db`SELECT contact_id FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${f.input.parts[0].id}::uuid`)[0].contact_id as string;
  it('keeps fencing the contact while the unconfirmed send is younger than 10 minutes',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,9);
    expect(await sendReserve(f,await contactOf(f),'async:new-young')).toHaveLength(0);
    expect((await probe(f)).intent.phase).toBe('uncertain');
    expect((await probe(f)).delivery.state).toBe('leased');
  });
  it('abandons a stale unconfirmed send, frees the contact and never resends the original',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const contact=await contactOf(f);
    expect(await sendReserve(f,contact,'async:new-stale')).toHaveLength(1);
    const state=await probe(f);
    expect(state.intent.phase).toBe('abandoned');
    expect(state.delivery).toMatchObject({state:'dead_letter',last_error_code:'WHATSAPP_SEND_UNCONFIRMED_TIMEOUT',provider_message_id:null});
    expect(state.outbox).toEqual([{state:'dead_letter',last_error_code:'WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'}]);
    expect((await go(f))[0].outcome).not.toBe('accepted');
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('lets recovery time out the intent without another send and clears the readiness count',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const {scope}=f.input;
    const count=async()=>(await db`SELECT studyx_private.whatsapp_uncertain_send_count(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS n`)[0].n;
    expect(await count()).toBe(1);
    await db`SELECT studyx_private.whatsapp_timeout_uncertain_sends(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`;
    expect(await count()).toBe(0);
    expect((await probe(f)).delivery.state).toBe('dead_letter');
  });
  it('logs the timed-out deliveries from recovery with a structured event',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const warn=vi.spyOn(logger,'error').mockImplementation(()=>undefined);
    try{
      await recoverDirectWhatsAppEffects({limit:1});
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({event:'whatsapp.send.unconfirmed_timeout',delivery_id:(await probe(f)).delivery.id}));
    }finally{warn.mockRestore();}
  });
  it('abandons and reserves as orchestrator_role without needing write_audit_log',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const {scope}=f.input,contact=await contactOf(f);
    const reserved=await db.begin(async tx=>{
      await tx`SET LOCAL ROLE orchestrator_role`;
      const ids=await tx`SELECT studyx_private.whatsapp_timeout_uncertain_sends(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS ids`;
      expect(ids[0].ids).toHaveLength(1);
      return tx`SELECT * FROM studyx_private.whatsapp_send_reserve(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},'meta',1,'async:role',${contact}::uuid,NULL,NULL,NULL)`;
    });
    expect(reserved).toHaveLength(1);
    const [fn]=await db`SELECT pg_get_functiondef('studyx_private.whatsapp_abandon_stale_uncertain(uuid,text,text,uuid)'::regprocedure) AS def`;
    expect(fn.def).not.toContain('write_audit_log');
  });
  it('refuses to revive a timed-out delivery or its outbox event without a provider message id',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const {scope}=f.input;
    await db`SELECT studyx_private.whatsapp_timeout_uncertain_sends(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`;
    const {delivery}=await probe(f);
    expect(delivery.state).toBe('dead_letter');
    await expect(db`UPDATE outbox_events SET state='leased' WHERE delivery_id=${delivery.id}::uuid`).rejects.toThrow(/terminal/);
    await expect(db`UPDATE outbound_deliveries SET state='leased' WHERE id=${delivery.id}::uuid`).rejects.toThrow(/terminal/);
    // Setting the code first and leasing afterwards is the same: no receipt evidence, no revival.
    const other=await prepare();await makeUncertain(other);
    await db`UPDATE outbound_deliveries SET state='dead_letter' WHERE message_id=${other.input.parts[0].id}::uuid`;
    await db`UPDATE outbound_deliveries SET last_error_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT' WHERE message_id=${other.input.parts[0].id}::uuid`;
    await expect(db`UPDATE outbound_deliveries SET state='leased' WHERE message_id=${other.input.parts[0].id}::uuid`).rejects.toThrow(/terminal/);
    // With the receipt's id the revival is allowed.
    await db`UPDATE outbound_deliveries SET state='leased',provider_message_id=${other.wamid} WHERE message_id=${other.input.parts[0].id}::uuid`;
    expect((await probe(other)).delivery).toMatchObject({state:'leased',provider_message_id:other.wamid});
  });
  it('settles the original as sent when a late receipt arrives after abandonment',async()=>{
    const f=await prepare();await makeUncertain(f);await age(f,11);
    const {scope}=f.input;
    await db`SELECT studyx_private.whatsapp_timeout_uncertain_sends(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`;
    expect((await probe(f)).delivery.state).toBe('dead_letter');
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'status',message_id:f.wamid,status:'sent',occurred_at:new Date().toISOString(),
        payload:{id:f.wamid,status:'sent',recipient_id:f.sender,biz_opaque_callback_data:f.input.parts[0].id}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND message_id=${f.wamid}`;
    const accepted=await db`SELECT * FROM studyx_private.whatsapp_recover_receipt_acceptance(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${capture.id}::uuid)`;
    expect(accepted).toMatchObject([{outbound_id:f.input.parts[0].id,provider_message_id:f.wamid}]);
    const state=await probe(f);
    expect(state.intent.phase).toBe('settled');
    expect(state.delivery).toMatchObject({provider_message_id:f.wamid,last_error_code:null});
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('keeps the contact\'s next turn waiting (not held) while its own earlier send is unconfirmed, then sends it once (C-08a)',async()=>{
    const first=await prepare();await makeUncertain(first);
    const next=await prepare(first.input.scope,first.sender);
    const blocked=await go(next);
    expect(blocked[0]).toMatchObject({outcome:'held',reason:'WHATSAPP_CONTACT_SEND_UNCERTAIN'});
    expect(next.sendText).not.toHaveBeenCalled();
    await age(first,11);
    expect((await go(next))[0].outcome).not.toBe('held');
    expect(next.sendText).toHaveBeenCalledTimes(1);
    expect(first.sendText).toHaveBeenCalledTimes(1);
  });
  it('marks the originating job and logs an error when the unconfirmed send times out, without resending (C-08b)',async()=>{
    const f=await prepare();await makeUncertain(f);
    const {scope}=f.input;
    const [decision]=await db`SELECT ad.id FROM agent_decisions ad WHERE ad.trace_id=${f.input.traceId}::uuid`;
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND payload#>>'{message,from}'=${f.sender}`;
    await db`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state,decision_id,settlement_kind,last_reason_code,settled_at)
      VALUES(${capture.id}::uuid,${`${scope.workspaceId}:${scope.wabaId}:${scope.phoneNumberId}:${f.sender}`},'held',${decision.id}::uuid,'held','SEND_HELD',now())`;
    await age(f,11);
    const error=vi.spyOn(logger,'error').mockImplementation(()=>undefined);
    try{
      await recoverDirectWhatsAppEffects({limit:1});
      expect(error).toHaveBeenCalledWith(expect.objectContaining({event:'whatsapp.send.unconfirmed_timeout',reason:'WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'}));
    }finally{error.mockRestore();}
    const [job]=await db`SELECT state,settlement_kind,last_reason_code FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${capture.id}::uuid`;
    expect(job).toEqual({state:'held',settlement_kind:'held',last_reason_code:'WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'});
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('turns a wait on an unconfirmed send into a held job once the capture is older than 15 minutes (C-08a)',async()=>{
    const f=await prepare();
    const {scope}=f.input;
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND payload#>>'{message,from}'=${f.sender}`;
    const {PostgresWhatsAppInboxJobs}=await import('@/features/messaging/adapters/postgres-whatsapp-inbox-jobs');
    const jobs=new PostgresWhatsAppInboxJobs(db,scope);
    const claim=async()=>(await jobs.claim('w',120000))!;
    const first=await claim();
    expect(await jobs.retry({...first,resultReason:'WHATSAPP_CONTACT_SEND_UNCERTAIN'},15000,false)).toBe(true);
    expect((await db`SELECT state,settlement_kind FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${capture.id}::uuid`)[0]).toEqual({state:'pending',settlement_kind:'waiting'});
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now() WHERE capture_id=${capture.id}::uuid`;
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=now()-interval '16 minutes' WHERE id=${capture.id}::uuid`;
    const second=await claim();
    expect(await jobs.retry({...second,resultReason:'WHATSAPP_CONTACT_SEND_UNCERTAIN'},15000,false)).toBe(true);
    expect((await db`SELECT state,settlement_kind,last_reason_code FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${capture.id}::uuid`)[0])
      .toEqual({state:'held',settlement_kind:'held',last_reason_code:'WHATSAPP_CONTACT_SEND_UNCERTAIN'});
  });
});
