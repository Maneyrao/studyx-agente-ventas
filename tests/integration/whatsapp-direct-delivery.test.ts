import { claimWhatsAppInboxFixture } from '../helpers/claimed-whatsapp-inbox-job';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { spawnSync } from 'node:child_process';
import { existsSync,rmSync } from 'node:fs';
import { randomInt,randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { GET as recoverCron } from '@/app/api/cron/whatsapp-recovery/route';
import * as inboxDrain from '@/features/messaging/application/drain-whatsapp-inbox';
import { afterAll,beforeAll,describe,it,expect,vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { processCapture } from '@/features/messaging/application/run-whatsapp-direct-job';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore, isWhatsAppNumberBusyForOtherContact } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { resolveOwnedWhatsAppRoute } from '@/features/messaging/adapters/whatsapp-owned-outbound';
import { APPOINTMENT_TEMPLATE_TEXT } from '@/features/calls/domain/call-appointments';
import { ingestDirectWhatsAppCapture,processInboundMessage } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sendAuthorizedWhatsAppParts,reconcileDirectWhatsAppReceipt,recoverAcceptedWhatsAppEvidence } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import { AmbiguousChannelError,ConfirmedChannelError,type WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
run('direct authorized WhatsApp delivery',()=>{
  let db:ReturnType<typeof openLocalTestDatabase>;
  const slug=`direct-delivery-${randomUUID()}`;
  let workspaceId:string;
  beforeAll(async()=>{
    db=openLocalTestDatabase();vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const [w]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Direct delivery') RETURNING id`;workspaceId=w.id;
  });
  afterAll(async()=>{vi.unstubAllEnvs();await db?.end();await sql.end();});
  async function prepare(texts=['Podemos seguir por aquí.'],optOut=false,sharedScope?:{workspaceId:string;wabaId:string;phoneNumberId:string}){
    const scope=sharedScope??{workspaceId,wabaId:String(randomInt(1e6,1e7)),phoneNumberId:String(randomInt(1e6,1e7))};
    if(!sharedScope) await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
    const sender=`1512${randomInt(1e8,1e9)}`,incoming=`wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','media','projection']);
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'message',message_id:incoming,status:'',occurred_at:new Date().toISOString(),payload:{message:{id:incoming,from:sender,type:'text',text:{body:optOut?'STOP':'Hola'}}}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${incoming}`;
    const turn=await ingestDirectWhatsAppCapture(capture.id,scope,1),traceId=randomUUID();
    const decision=await commitAgentDecision({turn_id:turn.turnId,trace_id:traceId,supports_send_fencing:true,supports_multi_outbound:true,
      ...(optOut?{}:{agent_turn_v2:{schema_version:2 as const,proposal:{schema_version:1,move:{schema_version:1,move:'ask_course_information',secondary_moves:[],vetoes:[],confidence:1},
        response:{messages:texts,call_offer:null},proposed_action:{type:'none'},course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],
        confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null}}}),
      decision:{schema_version:3,intent:optOut?'opt_out':'commercial',kind:'reply',response:texts.join('\n\n'),
        response_type:optOut?'opt_out_ack':'commercial_reply',business_action:null,memory_candidates:[],missing_information:[],next_state:'completed',reason_code:optOut?'EXPLICIT_OPT_OUT_ACK':'INFORMATION',confidence:0.9,retrieval_used:null},
      model:{provider:'deepseek-direct',model:'fixture',prompt_version:'transport-fixture'}});
    const persisted=await db<{id:string;attempt:number}[]>`SELECT od.message_id AS id,od.attempt_count AS attempt FROM outbound_deliveries od
      JOIN agent_decision_outbound_parts p ON p.message_id=od.message_id JOIN agent_decisions ad ON ad.id=p.decision_id
      WHERE ad.trace_id=${traceId}::uuid ORDER BY p.part_index`;
    expect(decision.outbound).toBeTruthy();
    const wamid=`wamid.${randomUUID()}`;
    const sendText=vi.fn<WhatsAppMediaChannel['sendText']>().mockResolvedValue({providerMessageId:wamid,acceptedAt:new Date().toISOString()});
    const channel:WhatsAppMediaChannel={provider:'whatsapp_cloud',channel:'whatsapp',integrationId:`${scope.wabaId}:${scope.phoneNumberId}`,maxTextLength:4096,
      sendText,sendDocument:vi.fn(),sendImage:vi.fn(),signalTyping:vi.fn().mockResolvedValue(undefined)};
    return {input:{scope,revision:1,traceId,parts:persisted},channel,sendText,wamid,sender,turn};
  }
  // Each local participant is authorized explicitly at the provider boundary.
  // An already in-flight request retains its original durable reservation.
  function pilotInput(f: Awaited<ReturnType<typeof prepare>>) {
    stubWhatsAppPilotFixture(f.input.scope, '+'+f.sender, ['turn','message','media','projection']);
    return f.input;
  }
  async function receipt(f:Awaited<ReturnType<typeof prepare>>,status:string){
    const s=f.input.scope;
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:s.wabaId,phoneNumberId:s.phoneNumberId},[
      {kind:'status',message_id:f.wamid,status,occurred_at:new Date().toISOString(),payload:{id:f.wamid,status,recipient_id:f.sender}}],db);
    const [r]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${f.wamid} AND status=${status}`;
    await reconcileDirectWhatsAppReceipt(s,r.id,{db});
  }
  it('keeps another chat waiting on a busy number and delivers both persisted decisions exactly once',async()=>{
    const first=await prepare();const second=await prepare(undefined,false,first.input.scope);
    let entered!:()=>void,release!:()=>void;
    const sending=new Promise<void>(resolve=>{entered=resolve;});const released=new Promise<void>(resolve=>{release=resolve;});
    first.sendText.mockImplementationOnce(async()=>{entered();await released;return {providerMessageId:first.wamid,acceptedAt:new Date().toISOString()};});
    const firstDelivery=sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel});await sending;
    try {
      expect((await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel}))[0])
        .toMatchObject({outcome:'held',reason:'WHATSAPP_NUMBER_BUSY'});
      expect(second.sendText).not.toHaveBeenCalled();
    }finally{release();}
    expect((await firstDelivery)[0].outcome).toBe('accepted');
    expect((await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel}))[0].outcome).toBe('accepted');
    await sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel});
    await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel});
    expect(first.sendText).toHaveBeenCalledTimes(1);expect(second.sendText).toHaveBeenCalledTimes(1);
    const [count]=await db`SELECT count(*)::integer AS n FROM agent_decisions WHERE trace_id IN (${first.input.traceId}::uuid,${second.input.traceId}::uuid)`;
    expect(count.n).toBe(2);
  });
  it('resumes the persisted second chat decision through the job processor after number contention',async()=>{
    const first=await prepare();const second=await prepare(undefined,false,first.input.scope);
    vi.stubEnv('AGENT_A_BRAIN_V1_ENABLED','true');vi.stubEnv('AGENT_A_BRAIN_V1_SHADOW','false');vi.stubEnv('AGENT_A_PLANNERLESS_V2','true');
    vi.stubEnv('DEEPSEEK_API_KEY','synthetic-not-used');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','intercepted');
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',second.input.scope.phoneNumberId);vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const request=vi.fn<typeof fetch>(async(url,init)=>{
      expect(String(url)).toContain('graph.facebook.com');
      const body=JSON.parse(String(init?.body));
      return Response.json(body.type==='text'?{messages:[{id:second.wamid}]}:{});
    });vi.stubGlobal('fetch',request);
    let entered!:()=>void,release!:()=>void;
    const sending=new Promise<void>(resolve=>{entered=resolve;});const released=new Promise<void>(resolve=>{release=resolve;});
    first.sendText.mockImplementationOnce(async()=>{entered();await released;return {providerMessageId:first.wamid,acceptedAt:new Date().toISOString()};});
    const firstDelivery=sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel});await sending;
    try{
      const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE payload#>>'{message,from}'=${second.sender}`;
      const job={captureId:capture.id,scope:second.input.scope,expectedRevision:1,kind:'message' as const,token:randomUUID(),attempts:1,decisionId:null};
      pilotInput(second);
      Object.assign(job, await claimWhatsAppInboxFixture(db, job));
      const blocked=await processCapture(job);expect(blocked).toMatchObject({outcome:'waiting',retryAfterMs:1000});
      release();await firstDelivery;
      expect(await processCapture({...job,attempts:2,decisionId:blocked.decisionId??null})).toMatchObject({outcome:'done'});
      expect(await processCapture({...job,attempts:3,decisionId:blocked.decisionId??null})).toMatchObject({outcome:'done'});
      expect(request.mock.calls.filter(([,init])=>JSON.parse(String(init?.body)).type==='text')).toHaveLength(1);
      expect(first.sendText).toHaveBeenCalledTimes(1);
      const [count]=await db`SELECT count(*)::integer AS n FROM agent_decisions WHERE trace_id IN (${first.input.traceId}::uuid,${second.input.traceId}::uuid)`;
      expect(count.n).toBe(2);
    }finally{release();await firstDelivery;vi.unstubAllGlobals();}
  });
  it('retries proven unsent work when another chat releases between reserve failure and classification',async()=>{
    const first=await prepare();const second=await prepare(undefined,false,first.input.scope);
    const routes=new PostgresWhatsAppRouteStore(db);
    const reserved=await routes.reserveIntent(first.input.scope,'meta',1,{logicalKey:`part:${first.input.parts[0].id}`,
      outboundId:first.input.parts[0].id,attempt:first.input.parts[0].attempt,traceId:first.input.traceId});
    if(!reserved) throw new Error('reserve');
    const racingRoutes=new PostgresWhatsAppRouteStore(db);
    const original=racingRoutes.reserveIntent.bind(racingRoutes);
    vi.spyOn(racingRoutes,'reserveIntent').mockImplementationOnce(async(...args)=>{
      const blocked=await original(...args);expect(blocked).toBeNull();
      await routes.release(first.input.scope,reserved.token,'not_sent');return blocked;
    });
    expect((await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel,routes:racingRoutes}))[0])
      .toMatchObject({outcome:'held',reason:'WHATSAPP_NUMBER_BUSY'});
    expect(second.sendText).not.toHaveBeenCalled();
    const [message]=await db`SELECT contact_id FROM messages WHERE id=${second.input.parts[0].id}::uuid`;
    expect(await isWhatsAppNumberBusyForOtherContact(db,second.input.scope,'meta',1,message.contact_id)).toBe(false);
    expect(await isWhatsAppNumberBusyForOtherContact(db,second.input.scope,'meta',1,message.contact_id,
      {kind:'part',outboundId:second.input.parts[0].id,attempt:second.input.parts[0].attempt,traceId:randomUUID()})).toBe(false);
    expect((await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel}))[0].outcome).toBe('accepted');
    expect(second.sendText).toHaveBeenCalledTimes(1);
    expect(await isWhatsAppNumberBusyForOtherContact(db,second.input.scope,'meta',1,message.contact_id,
      {kind:'part',outboundId:second.input.parts[0].id,attempt:second.input.parts[0].attempt,traceId:second.input.traceId})).toBe(false);
    expect((await sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel}))[0].outcome).toBe('accepted');
    expect(first.sendText).toHaveBeenCalledTimes(1);
  });
  it('holds an uncertain send and allows another contact on the same route to send',async()=>{
    const first=await prepare();const second=await prepare(undefined,false,first.input.scope);
    let entered!:()=>void,release!:()=>void;
    const sending=new Promise<void>(resolve=>{entered=resolve;});const released=new Promise<void>(resolve=>{release=resolve;});
    first.sendText.mockImplementationOnce(async()=>{entered();await released;throw new AmbiguousChannelError();});
    const firstDelivery=sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel});await sending;
    expect((await sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel}))[0].outcome).toBe('uncertain');
    release();expect((await firstDelivery)[0].outcome).toBe('uncertain');
    const delivered=await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel});
    expect(delivered[0].outcome).toBe('accepted');
    expect(second.sendText).toHaveBeenCalledTimes(1);expect(first.sendText).toHaveBeenCalledTimes(1);
  });
  it('reconciles only the current send attempt and applies an older receipt only by its capture',async()=>{
    const first=await prepare();const second=await prepare(undefined,false,first.input.scope);
    await sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel});
    const s=first.input.scope;
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:s.wabaId,phoneNumberId:s.phoneNumberId},[
      {kind:'status',message_id:first.wamid,status:'read',occurred_at:new Date().toISOString(),payload:{id:first.wamid,status:'read',recipient_id:first.sender}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${first.wamid} AND status='read'`;
    await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel});
    expect((await db`SELECT read_at FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${first.input.parts[0].id}::uuid`)[0].read_at).toBeNull();
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${first.input.parts[0].id}::uuid`)[0].state).toBe('submitted');
    await reconcileDirectWhatsAppReceipt(s,capture.id,{db});
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${first.input.parts[0].id}::uuid`)[0].state).toBe('delivered');
    expect((await db`SELECT read_at FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${second.input.parts[0].id}::uuid`)[0].read_at).toBeNull();
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${second.input.parts[0].id}::uuid`)[0].state).toBe('submitted');
  });
  it('sends once under concurrency, acceptance remains submitted and read never regresses',async()=>{
    const f=await prepare(),deps={db,channel:f.channel};
    await Promise.all([sendAuthorizedWhatsAppParts(f.input,deps),sendAuthorizedWhatsAppParts(f.input,deps)]);
    expect(f.sendText).toHaveBeenCalledTimes(1);
    const [accepted]=await db`SELECT state,delivered_at FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`;
    expect(accepted).toMatchObject({state:'submitted',delivered_at:null});
    await receipt(f,'failed');
    const [failed]=await db`SELECT state,last_error_code FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`;
    expect(failed).toMatchObject({state:'submitted',last_error_code:'WHATSAPP_RECEIPT_FAILED'});
    await receipt(f,'read');await receipt(f,'sent');
    expect((await sendAuthorizedWhatsAppParts(f.input,deps))[0].outcome).toBe('read');
    const [delivered]=await db`SELECT state FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`;expect(delivered.state).toBe('delivered');
  });
  it('persists early read receipts until acceptance is known',async()=>{
    const f=await prepare();f.sendText.mockImplementationOnce(async()=>{await receipt(f,'read');return {providerMessageId:f.wamid,acceptedAt:new Date().toISOString()};});
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('read');
  });
  it('retains route fence after timeout and never resends or changes providers',async()=>{
    const f=await prepare();f.sendText.mockRejectedValueOnce(new AmbiguousChannelError());
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('uncertain');
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('uncertain');
    expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress')).toBeNull();expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('only an exact late receipt releases the affected contact, without releasing another reservation',async()=>{
    const first=await prepare();
    const second=await prepare(undefined,false,first.input.scope);
    const scope=first.input.scope;
    const routes=new PostgresWhatsAppRouteStore(db);
    first.sendText.mockRejectedValueOnce(new AmbiguousChannelError());
    expect((await sendAuthorizedWhatsAppParts(pilotInput(first),{db,channel:first.channel}))[0].outcome).toBe('uncertain');
    const [intent]=await db`SELECT contact_id,route_token FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${first.input.parts[0].id}::uuid`;
    const [other]=await db`SELECT contact_id FROM conversations WHERE id=${second.turn.conversationId}::uuid`;
    const reserveFirst=()=>routes.reserveIntent(scope,'meta',1,{contactId:intent.contact_id,logicalKey:'async:another'});
    const held=await routes.reserveIntent(scope,'meta',1,{contactId:other.contact_id,logicalKey:'async:independent'});
    expect(held).not.toBeNull();
    expect(await reserveFirst()).toBeNull();
    expect(await routes.reserve(scope,'meta',1)).toBeNull();
    async function status(sender:string,callback:string,wamid:string) {
      await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
        {kind:'status',message_id:wamid,status:'read',occurred_at:new Date().toISOString(),
          payload:{id:wamid,status:'read',recipient_id:sender,biz_opaque_callback_data:callback}}],db);
      const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid} AND status='read'`;
      return reconcileDirectWhatsAppReceipt(scope,capture.id,{db});
    }
    expect(await status(second.sender,first.input.parts[0].id,'wamid.'+randomUUID())).toBe(0);
    expect(await status(first.sender,randomUUID(),'wamid.'+randomUUID())).toBe(0);
    const firstId=first.input.parts[0].id;
    expect(await status(first.sender,firstId,first.wamid)).toBe(1);
    expect(await status(first.sender,firstId,first.wamid)).toBe(1);
    expect(await routes.release(scope,intent.route_token,'uncertain')).toBe(false);
    const [line]=await db`SELECT reservation_token FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${scope.phoneNumberId}`;
    expect(line.reservation_token).toBe(held!.token);
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${firstId}::uuid`)[0].state).toBe('delivered');
    expect(await routes.release(scope,held!.token,'not_sent')).toBe(true);
    expect(await reserveFirst()).not.toBeNull();
    expect(first.sendText).toHaveBeenCalledTimes(1);
  });
  it.each([false,true])('settles captured evidence for an inactive contact under the runtime role, prior acceptance %s',async(known)=>{
    const f=await prepare();
    const {scope,parts}=f.input;
    if (known) {
      await expect(sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,recordReport:async()=>{throw new Error('worker stopped');}})).rejects.toThrow('worker stopped');
    } else {
      f.sendText.mockRejectedValueOnce(new AmbiguousChannelError());
      expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('uncertain');
    }
    const [intent]=await db`SELECT contact_id FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${parts[0].id}::uuid`;
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'status',message_id:f.wamid,status:'read',occurred_at:new Date().toISOString(),
        payload:{id:f.wamid,status:'read',recipient_id:f.sender,...(known?{}:{biz_opaque_callback_data:parts[0].id})}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid AND message_id=${f.wamid}`;
    await db`UPDATE workspace_contacts SET lifecycle_status='inactive' WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${intent.contact_id}::uuid`;
    await db.begin(async tx=>{
      await tx`SET LOCAL ROLE orchestrator_role`;
      const count=async()=> (await tx`SELECT studyx_private.whatsapp_uncertain_send_count(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS n`)[0].n;
      expect(await count()).toBe(1);
      const accepted=await tx`SELECT * FROM studyx_private.whatsapp_recover_receipt_acceptance(
        ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${capture.id}::uuid)`;
      expect(accepted).toMatchObject([{outbound_id:parts[0].id,provider_message_id:f.wamid}]);
      expect(await count()).toBe(0);
    });
    expect((await db`SELECT lifecycle_status FROM workspace_contacts WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${intent.contact_id}::uuid`)[0].lifecycle_status).toBe('inactive');
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('isolates a crashed sending intent after lease expiry and still fences the original contact and cutover',async()=>{
    const first=await prepare(),second=await prepare(undefined,false,first.input.scope);
    const scope=first.input.scope,routes=new PostgresWhatsAppRouteStore(db);
    const [a]=await db`SELECT contact_id FROM conversations WHERE id=${first.turn.conversationId}::uuid`;
    const held=await routes.reserveIntent(scope,'meta',1,{logicalKey:'async:first',contactId:a.contact_id});
    expect(await routes.markSending(scope,held!.token)).toBe(true);
    await db`UPDATE studyx_private.whatsapp_send_intents SET lease_until=now()-interval '1 minute' WHERE route_token=${held!.token}::uuid`;
    expect((await sendAuthorizedWhatsAppParts(pilotInput(second),{db,channel:second.channel}))[0].outcome).toBe('accepted');
    expect(await routes.reserveIntent(scope,'meta',1,{logicalKey:'async:new',contactId:a.contact_id})).toBeNull();
    expect(await routes.reserve(scope,'meta',1)).toBeNull();
    expect(await routes.changeOwner(scope,1,'botpress')).toBeNull();
    expect(await routes.release(scope,held!.token,'not_sent')).toBe(false);
    expect(second.sendText).toHaveBeenCalledTimes(1);
  });
  it('holds stale revisions before calling the provider',async()=>{
    const f=await prepare();await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress');
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('held');expect(f.sendText).not.toHaveBeenCalled();
  });
  it('rechecks opt-out between ordinary parts with the 1500ms pause',async()=>{
    const f=await prepare(['Podemos seguir por aquí.','Cuéntame qué buscas.']);
    const sleep=vi.fn(async()=>{
      await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=(SELECT contact_id FROM conversations WHERE id=${f.turn.conversationId}::uuid) AND channel='whatsapp'`;
    });
    const results=await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,sleep});
    expect(sleep).toHaveBeenCalledWith(1500);expect(results.at(-1)?.outcome).toBe('held');expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('recovers a crash after acceptance without a second provider call',async()=>{
    const f=await prepare();const report=vi.fn().mockRejectedValueOnce(new Error('crash after accepted'));
    await expect(sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,recordReport:report})).rejects.toThrow('crash after accepted');
    expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress')).toBeNull();
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('accepted');
    expect(f.sendText).toHaveBeenCalledTimes(1);
    expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress')).toMatchObject({revision:2});
  });
  it('supports runtime role reads and fenced writes without identity mutation grants',async()=>{
    const f=await prepare();await db`SET ROLE orchestrator_role`;
    try { expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('accepted'); }
    finally { await db`RESET ROLE`; }
  });
  it('routes async WhatsApp by owner with both credentials, and shares one logical gate after migration',async()=>{
    const f=await prepare();
    vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN','intercepted-botpress');vi.stubEnv('BOTPRESS_MANAGED_EGRESS_BOT_ID',randomUUID());
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','intercepted-meta');vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',f.input.scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const request=vi.fn<typeof fetch>(async(url)=>{
      expect(String(url)).toContain('graph.facebook.com');return Response.json({messages:[{id:f.wamid}]});
    });vi.stubGlobal('fetch',request);
    try {
      const [message]=await db`SELECT m.content,m.metadata,c.contact_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=${f.input.parts[0].id}::uuid`;
      const input={workspaceId,contactId:message.contact_id,conversationId:f.turn.conversationId,text:message.content,
        authorizedEgress:message.metadata.authorized_egress,idempotencyKey:'async-'+randomUUID(),purpose:'transactional' as const};
      const send=createManagedOutboundSender(db);
      expect((await send(input)).outcome).toBe('sent');expect(request).toHaveBeenCalledTimes(1);
      // Simulate lost DB acknowledgement after canonical acceptance, before async result/attempt projection.
      await db`UPDATE studyx_private.whatsapp_async_dispatches SET result=NULL WHERE workspace_id=${workspaceId}::uuid AND idempotency_key=${input.idempotencyKey}`;
      await db`DELETE FROM studyx_private.whatsapp_direct_attempts WHERE provider_message_id=${f.wamid}`;
      await db`UPDATE studyx_private.whatsapp_routes r SET reservation_token=d.route_token,reservation_uncertain=true
        FROM studyx_private.whatsapp_async_dispatches d WHERE d.workspace_id=r.workspace_id AND d.idempotency_key=${input.idempotencyKey}
          AND r.workspace_id=${workspaceId}::uuid AND r.phone_number_id=${f.input.scope.phoneNumberId}`;
      expect((await send(input)).outcome).toBe('sent');expect(request).toHaveBeenCalledTimes(1);
      const [released]=await db`SELECT reservation_token FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
      expect(released.reservation_token).toBeNull();
      await receipt(f,'delivered');
      const [delivery]=await db`SELECT state FROM outbound_deliveries WHERE idempotency_key=${input.idempotencyKey}`;expect(delivery.state).toBe('delivered');
      await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'paused');
      expect((await send(input)).outcome).toBe('rejected_by_policy');expect(request).toHaveBeenCalledTimes(1);
    } finally {vi.unstubAllGlobals();}
  });

  it('recovers a managed send whose receipt arrived before the HTTP timeout, without another request',async()=>{
    const f=await prepare(),scope=f.input.scope;
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','intercepted-meta');
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const [message]=await db`SELECT content,metadata,contact_id FROM messages WHERE id=${f.input.parts[0].id}::uuid`;
    const key='async-'+randomUUID();
    const request=vi.fn<typeof fetch>(async(_url,init)=>{
      const body=JSON.parse(String(init?.body));
      expect(body.biz_opaque_callback_data).toBe(key);
      await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
        {kind:'status',message_id:f.wamid,status:'delivered',occurred_at:new Date().toISOString(),
          payload:{id:f.wamid,status:'delivered',recipient_id:f.sender,biz_opaque_callback_data:key}}],db);
      const [event]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${f.wamid}`;
      expect(await reconcileDirectWhatsAppReceipt(scope,event.id,{db})).toBe(0);
      throw new Error('simulated HTTP timeout');
    });
    vi.stubGlobal('fetch',request);
    try {
      const send=createManagedOutboundSender(db);
      const input={workspaceId,contactId:message.contact_id,conversationId:f.turn.conversationId,text:message.content,
        authorizedEgress:message.metadata.authorized_egress,idempotencyKey:key,purpose:'transactional' as const};
      await send(input);
      expect((await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'async:'+key}`)[0].phase).toBe('uncertain');
      await recoverAcceptedWhatsAppEvidence(scope,{db});
      const [delivery]=await db`SELECT state,provider_message_id FROM outbound_deliveries WHERE contact_id=${message.contact_id}::uuid AND idempotency_key=${key}`;
      expect(delivery).toMatchObject({state:'delivered',provider_message_id:f.wamid});
      expect((await send(input)).outcome).toBe('sent');
      expect(request).toHaveBeenCalledTimes(1);
    } finally {vi.unstubAllGlobals();}
  });

  it('retries only confirmed recoverable refusals with bounded waits and persisted count',async()=>{
    const f=await prepare();f.sendText.mockRejectedValueOnce(new ConfirmedChannelError('transient','WHATSAPP_130429'));
    const sleep=vi.fn(async()=>undefined);
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,sleep}))[0].outcome).toBe('accepted');
    expect(sleep).toHaveBeenCalledWith(5000);expect(f.sendText).toHaveBeenCalledTimes(2);
    const [attempt]=await db`SELECT request_count FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${f.input.parts[0].id}::uuid`;
    expect(attempt.request_count).toBe(2);
  });
  it('rechecks consent after confirmed refusal before a second physical request',async()=>{
    const f=await prepare();f.sendText.mockRejectedValueOnce(new ConfirmedChannelError('transient','WHATSAPP_130429'));
    const sleep=vi.fn(async()=>{await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=(SELECT contact_id FROM conversations WHERE id=${f.turn.conversationId}::uuid)`;});
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,sleep}))[0].outcome).toBe('failed');expect(f.sendText).toHaveBeenCalledTimes(1);
  });

  it('keeps both fences after abrupt process death before or after a possible physical send',async()=>{
    for (const beforeSend of [true,false]) {
      const f=await prepare(),marker=`/private/tmp/studyx-direct-crash-${randomUUID()}`;
      const child=`import {sendAuthorizedWhatsAppParts} from './src/features/messaging/adapters/whatsapp-direct-delivery';
        import {authorizeDeliveryContinuation} from './src/lib/services/delivery-continuation.service';
        import {writeFileSync} from 'node:fs';
        const input=${JSON.stringify(f.input)};
        const channel={channel:'whatsapp',provider:'whatsapp_cloud',integrationId:'${f.input.scope.wabaId}:${f.input.scope.phoneNumberId}',maxTextLength:4096,
          sendText:async()=>{writeFileSync('${marker}','provider-attempt');process.exit(77)},sendDocument:async()=>{},sendImage:async()=>{},signalTyping:async()=>{}};
        const authorize=async(x)=>{const r=await authorizeDeliveryContinuation(x);if(${beforeSend})process.exit(77);return r};
        void sendAuthorizedWhatsAppParts(input,{channel,authorizeContinuation:authorize}).catch(()=>process.exit(78));`;
      const result=spawnSync(process.execPath,['node_modules/tsx/dist/cli.mjs','-e',child],{cwd:process.cwd(),timeout:15000,encoding:'utf8',
        env:{STUDYX_WHATSAPP_PILOT_SCOPE_JSON:process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON,NODE_OPTIONS:process.env.NODE_OPTIONS,NODE_ENV:'test',PATH:process.env.PATH,HOME:process.env.HOME,DATABASE_URL:process.env.TEST_DATABASE_URL,
          BUSINESS_WORKSPACE_SLUG:slug,STUDYX_WHATSAPP_DIRECT_ENABLED:'true'}});
      expect(result.status,result.stderr).toBe(77);expect(existsSync(marker)).toBe(!beforeSend);rmSync(marker,{force:true});
      const [route]=await db`SELECT reservation_token,reservation_uncertain FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
      expect(route.reservation_token).toBeTruthy();
      expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress')).toBeNull();
      const replay=await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel});expect(['uncertain','held']).toContain(replay[0].outcome);expect(f.sendText).not.toHaveBeenCalled();
    }
  });
  it('leaves deadline-deferred parts reserved and enforces persisted part order',async()=>{
    const f=await prepare(['Podemos seguir por aquí.','Cuéntame qué buscas.']);
    expect((await sendAuthorizedWhatsAppParts({...f.input,deadlineAt:Date.now()+100},{db,channel:f.channel}))[0].reason).toBe('SEND_DEADLINE_PENDING');
    const [physical]=await db`SELECT physical_send_state FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`;expect(physical.physical_send_state).toBe('reserved');
    expect((await sendAuthorizedWhatsAppParts({...f.input,parts:[f.input.parts[1]]},{db,channel:f.channel}))[0].outcome).toBe('held');expect(f.sendText).not.toHaveBeenCalled();
  });

  it('sends only the committed explicit opt-out acknowledgement despite channel revocation',async()=>{
    const f=await prepare(['No te enviaremos más mensajes.'],true);
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('accepted');expect(f.sendText).toHaveBeenCalledTimes(1);
  });

  it('fix1 holds Botpress ownership when only Meta credentials exist',async()=>{
    const f=await prepare();await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress');
    await db`UPDATE channel_threads SET metadata=metadata||jsonb_build_object('botpress_conversation_id','bp-existing') WHERE id=(SELECT channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid)`;
    vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN','');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fake');vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',f.input.scope.phoneNumberId);vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const request=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:f.wamid}]}));vi.stubGlobal('fetch',request);
    try {
      const [m]=await db`SELECT content,metadata,contact_id FROM messages WHERE id=${f.input.parts[0].id}::uuid`;
      const result=await createManagedOutboundSender(db)({workspaceId,contactId:m.contact_id,conversationId:f.turn.conversationId,text:m.content,authorizedEgress:m.metadata.authorized_egress,idempotencyKey:randomUUID(),purpose:'transactional'});
      expect(result.reason).toBe('WHATSAPP_OWNER_NOT_CONFIGURED');expect(request).not.toHaveBeenCalled();
    }finally{vi.unstubAllGlobals();}
  });

  async function ownedAsyncFixture(text?:string){
    const f=await prepare(text?[text]:undefined);vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN','');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fake');
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',f.input.scope.phoneNumberId);vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const [m]=await db`SELECT content,metadata,contact_id FROM messages WHERE id=${f.input.parts[0].id}::uuid`;
    return {...f,asyncInput:{workspaceId,contactId:m.contact_id,conversationId:f.turn.conversationId,text:m.content,authorizedEgress:m.metadata.authorized_egress,idempotencyKey:String(randomUUID()),purpose:'transactional' as const}};
  }
  it('reconciles an async early read before the direct attempt exists',async()=>{
    const f=await ownedAsyncFixture();
    const request=vi.fn<typeof fetch>().mockImplementationOnce(async()=>{
      await receipt(f,'read');return Response.json({messages:[{id:f.wamid}]});
    });vi.stubGlobal('fetch',request);
    try{
      const sent=await createManagedOutboundSender(db)(f.asyncInput);expect(sent.outcome).toBe('sent');
      expect((await db`SELECT state FROM outbound_deliveries WHERE id=${sent.deliveryId}::uuid`)[0].state).toBe('delivered');
      expect(request).toHaveBeenCalledTimes(1);
    }finally{vi.unstubAllGlobals();}
  });
  it('reconciles stored async results after a crash between result and receipt application',async()=>{
    const f=await ownedAsyncFixture();
    const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json({messages:[{id:f.wamid}]}));vi.stubGlobal('fetch',request);
    try{
      const send=createManagedOutboundSender(db),sent=await send(f.asyncInput);
      await db`DELETE FROM studyx_private.whatsapp_direct_attempts WHERE provider_message_id=${f.wamid}`;
      await receipt(f,'read');
      expect((await db`SELECT state FROM outbound_deliveries WHERE id=${sent.deliveryId}::uuid`)[0].state).toBe('submitted');
      await send(f.asyncInput);
      expect((await db`SELECT state FROM outbound_deliveries WHERE id=${sent.deliveryId}::uuid`)[0].state).toBe('delivered');
      expect(request).toHaveBeenCalledTimes(1);
    }finally{vi.unstubAllGlobals();}
  });
  it('applies async rejection to its origin, then read prevails without another provider request',async()=>{
    const f=await ownedAsyncFixture();
    stubWhatsAppPilotFixture(f.input.scope,'+'+f.sender,['turn','message','media','projection','followup']);
    const [followup]=await db`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at)
      SELECT ${workspaceId}::uuid,c.contact_id,c.id,c.channel_thread_id,'scheduled',now(),'Continuar',now()
      FROM conversations c WHERE c.id=${f.turn.conversationId}::uuid RETURNING id`;
    f.asyncInput.idempotencyKey='agent-a-chat-followup:'+followup.id;
    const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json({messages:[{id:f.wamid}]}));vi.stubGlobal('fetch',request);
    try{
      const send=createManagedOutboundSender(db),sent=await send(f.asyncInput);
      expect(sent).toMatchObject({outcome:'sent',reason:null});
      await db`UPDATE agent_a_chat_followups SET state='sent',delivery_id=${sent.deliveryId}::uuid WHERE id=${followup.id}::uuid`;
      await receipt(f,'failed');
      expect((await send(f.asyncInput))).toMatchObject({outcome:'permanent',reason:'WHATSAPP_RECEIPT_FAILED'});
      expect((await db`SELECT state,result_reason FROM agent_a_chat_followups WHERE id=${followup.id}::uuid`)[0]).toMatchObject({state:'blocked',result_reason:'WHATSAPP_RECEIPT_FAILED'});
      await receipt(f,'read');
      expect((await send(f.asyncInput)).outcome).toBe('sent');
      expect((await db`SELECT state,result_reason FROM agent_a_chat_followups WHERE id=${followup.id}::uuid`)[0]).toMatchObject({state:'sent',result_reason:null});
      // Replaying the older failed capture cannot overwrite stronger evidence.
      const [failed]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${f.wamid} AND status='failed'`;
      await reconcileDirectWhatsAppReceipt(f.input.scope,failed.id,{db});
      expect((await db`SELECT state FROM agent_a_chat_followups WHERE id=${followup.id}::uuid`)[0].state).toBe('sent');
      expect((await db`SELECT state FROM outbound_deliveries WHERE id=${sent.deliveryId}::uuid`)[0].state).toBe('delivered');
      expect(request).toHaveBeenCalledTimes(1);
    }finally{vi.unstubAllGlobals();}
  });
  it('replays a confirmed failed report after a persistence crash without a second send',async()=>{
    const f=await prepare();f.sendText.mockRejectedValueOnce(new ConfirmedChannelError('permanent','WHATSAPP_131026'));
    const report=vi.fn().mockRejectedValueOnce(new Error('report persistence unavailable'));
    await expect(sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,recordReport:report})).rejects.toThrow('report persistence unavailable');
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('failed');
    expect((await db`SELECT state,physical_send_completed_at FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`)[0]).toMatchObject({state:'dead_letter',physical_send_completed_at:expect.any(Date)});
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('failed');
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('recovers accepted report persistence and its receipt without invoking any channel',async()=>{
    const f=await prepare();
    f.sendText.mockImplementationOnce(async()=>{await receipt(f,'read');return {providerMessageId:f.wamid,acceptedAt:new Date().toISOString()};});
    await expect(sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,recordReport:vi.fn().mockRejectedValue(new Error('report crash'))})).rejects.toThrow('report crash');
    vi.stubEnv('CRON_SECRET','synthetic-recovery');
    const drain=vi.spyOn(inboxDrain,'drainWhatsAppInbox').mockResolvedValue({claimed:0,completed:0,failed:0,stale:0,waits:0});
    const invoke=()=>recoverCron(new NextRequest('http://localhost/api/cron/whatsapp-recovery',{headers:{authorization:'Bearer synthetic-recovery'}}));
    try {
    const first=await invoke();
    expect(first.status).toBe(200);
    expect((await first.json()).recovered).toMatchObject({reconciled:1});
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`)[0].state).toBe('delivered');
    expect((await db`SELECT receipt_applied_status FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${f.input.parts[0].id}::uuid`)[0].receipt_applied_status).toBe('read');
    const second=await invoke();
    expect((await second.json()).recovered).toMatchObject({reconciled:0});
    expect(f.sendText).toHaveBeenCalledTimes(1);
    } finally { drain.mockRestore(); }
  });
  it('fix2 retries only durable confirmed Graph429 after backoff, but never an ambiguous timeout',async()=>{
    for(const confirmed of [true,false]) {
      const f=await ownedAsyncFixture();
      const request=vi.fn<typeof fetch>().mockImplementationOnce(async()=>{if(!confirmed)throw new Error('socket lost');return Response.json({error:{code:130429}},{status:429});})
        .mockImplementation(async()=>Response.json({messages:[{id:f.wamid}]}));vi.stubGlobal('fetch',request);
      try{
        const send=createManagedOutboundSender(db);expect((await send(f.asyncInput)).outcome).toBe('retryable');
        const before=await send(f.asyncInput);expect(request).toHaveBeenCalledTimes(1);
        if(confirmed){
          expect(before.reason).toBe('CONFIRMED_RETRY_PENDING');
          await db`UPDATE studyx_private.whatsapp_async_dispatches SET retry_available_at=now()-interval '1 second' WHERE idempotency_key=${f.asyncInput.idempotencyKey}`;
          expect((await send(f.asyncInput)).outcome).toBe('sent');expect(request).toHaveBeenCalledTimes(2);
        }else{
          expect(before.reason).toBe('LOGICAL_SEND_UNCERTAIN');expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress')).toBeNull();
        }
      }finally{vi.unstubAllGlobals();}
    }
  });
  it('fix3 atomically associates a reservation and recovers an expired proven-reserved child death',async()=>{
    const f=await prepare();
    const child=`import {sendAuthorizedWhatsAppParts} from './src/features/messaging/adapters/whatsapp-direct-delivery';
      import {PostgresWhatsAppRouteStore} from './src/features/messaging/adapters/postgres-whatsapp-route-store';
      class CrashRoutes extends PostgresWhatsAppRouteStore{async reserveIntent(...args){const value=await super.reserveIntent(...args);if(value)process.exit(77);return value;}}
      const channel={channel:'whatsapp',provider:'whatsapp_cloud',integrationId:'${f.input.scope.wabaId}:${f.input.scope.phoneNumberId}',maxTextLength:4096,sendText:async()=>{process.exit(78)}};
      void sendAuthorizedWhatsAppParts(${JSON.stringify(f.input)},{channel,routes:new CrashRoutes()}).catch(()=>process.exit(79));`;
    const result=spawnSync(process.execPath,['node_modules/tsx/dist/cli.mjs','-e',child],{cwd:process.cwd(),timeout:15000,encoding:'utf8',env:{STUDYX_WHATSAPP_PILOT_SCOPE_JSON:process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON,NODE_OPTIONS:process.env.NODE_OPTIONS,NODE_ENV:'test',PATH:process.env.PATH,HOME:process.env.HOME,DATABASE_URL:process.env.TEST_DATABASE_URL,BUSINESS_WORKSPACE_SLUG:slug,STUDYX_WHATSAPP_DIRECT_ENABLED:'true'}});
    expect(result.status,result.stderr).toBe(77);
    const [intent]=await db`SELECT phase,outbound_id,route_token FROM studyx_private.whatsapp_send_intents WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
    expect(intent).toMatchObject({phase:'reserved',outbound_id:f.input.parts[0].id});expect(intent.route_token).toBeTruthy();
    await db`UPDATE studyx_private.whatsapp_send_intents SET lease_until=now()-interval '1 second' WHERE route_token=${intent.route_token}::uuid`;
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('accepted');expect(f.sendText).toHaveBeenCalledTimes(1);
  });
  it('fix4 permits only the existing verified Botpress appointment template outside the scoped freeform window',async()=>{
    const f=await ownedAsyncFixture(APPOINTMENT_TEMPLATE_TEXT),destination='bp-existing-'+randomUUID();
    await new PostgresWhatsAppRouteStore(db).changeOwner(f.input.scope,1,'botpress');
    await db`UPDATE channel_threads SET metadata=metadata||jsonb_build_object('botpress_conversation_id',${destination}::text) WHERE id=(SELECT channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid)`;
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET occurred_at=now()-interval '25 hours' WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
    await db`UPDATE contact_channel_permissions SET reply_window_expires_at=now()-interval '1 hour' WHERE contact_id=${f.asyncInput.contactId}::uuid`;
    vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN','fake-bp');vi.stubEnv('BOTPRESS_MANAGED_EGRESS_BOT_ID',randomUUID());
    const request=vi.fn<typeof fetch>(async(url)=>String(url).includes('/conversations/')?Response.json({conversation:{tags:{'whatsapp:botPhoneNumberId':f.input.scope.phoneNumberId,'whatsapp:userPhone':'+'+f.sender}}}):Response.json({output:{conversationId:destination,messageId:'bp-template-message'}}));vi.stubGlobal('fetch',request);
    try{
      const result=await createManagedOutboundSender(db,undefined,{destination,userPhone:'+'+f.sender,botPhoneNumberId:f.input.scope.phoneNumberId,name:'approved-existing',language:'es'})(f.asyncInput);
      expect(result.outcome).toBe('sent');expect(request).toHaveBeenCalledTimes(2);expect(request.mock.calls.every(call=>!String(call[0]).includes('graph.facebook.com'))).toBe(true);
    }finally{vi.unstubAllGlobals();}
  });
  it('fix4 refreshes a rollback window only from verified same-account Botpress canonical ingress',async()=>{
    const scope={workspaceId,wabaId:String(randomInt(1e6,1e7)),phoneNumberId:String(randomInt(1e6,1e7))};
    const integration='bp-'+randomUUID(),destination='bp-chat-'+randomUUID(),sender=`1512${randomInt(1e8,1e9)}`;
    const envelope=()=>({schema_version:1 as const,source:'botpress' as const,channel:'whatsapp' as const,integration_id:integration,external_message_id:'bp-'+randomUUID(),external_conversation_id:destination,external_user_id:sender,phone_e164:'+'+sender,trace_id:randomUUID(),identity_owner:'agent_a_v1' as const,
      message:{type:'text' as const,text:'Hola, seguimos por aquí.',occurred_at:new Date().toISOString(),reply_to_external_message_id:null,metadata:{bot_phone_number_id:scope.phoneNumberId}}});
    const initial=await processInboundMessage(envelope());
    const [conversation]=await db`SELECT id,contact_id,channel_thread_id FROM conversations WHERE id=${initial.conversation_id}::uuid`;
    const routes=new PostgresWhatsAppRouteStore(db);await routes.create(scope,'meta');
    expect(await new (await import('@/features/messaging/adapters/postgres-whatsapp-scoped-identity')).PostgresWhatsAppScopedIdentity(db).bindVerifiedLegacy(scope,integration,conversation.channel_thread_id,sender)).toBe(true);
    await db`UPDATE messages SET created_at=now()-interval '25 hours',metadata=metadata||jsonb_build_object('occurred_at',(now()-interval '25 hours')::text,'occurred_at_trusted',true) WHERE conversation_id=${conversation.id}::uuid AND direction='inbound'`;
    await routes.changeOwner(scope,1,'botpress');
    const input={workspaceId,contactId:conversation.contact_id,conversationId:conversation.id,text:'x',authorizedEgress:{},idempotencyKey:randomUUID(),purpose:'transactional' as const};
    const before=await resolveOwnedWhatsAppRoute(db,input);expect(before&&before!=='hold'?new Date(before.windowExpiresAt!).getTime():Infinity).toBeLessThan(Date.now());
    await processInboundMessage(envelope());
    const route=await resolveOwnedWhatsAppRoute(db,input);expect(route&&route!=='hold'?new Date(route.windowExpiresAt!).getTime():0).toBeGreaterThan(Date.now());
  });

  it('round2 releases its route on a conclusive continuation denial, then permits the next legitimate send',async()=>{
    for(const denial of ['not_owner','superseded'] as const){
      const f=await prepare();
      const authorizeContinuation=async()=>({outcome:denial,trace_id:f.input.traceId,outbound_id:f.input.parts[0].id});
      expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,authorizeContinuation}))[0].outcome).toBe('held');
      expect(f.sendText).not.toHaveBeenCalled();
      const [route]=await db`SELECT reservation_token FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
      expect(route.reservation_token).toBeNull();
      expect(await db`SELECT 1 FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${f.input.parts[0].id}::uuid`).toHaveLength(0);
      expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0].outcome).toBe('accepted');expect(f.sendText).toHaveBeenCalledTimes(1);
    }
  });
  it('round2 recovers an async confirmed retry after abrupt death between dispatch reassociation and send start',async()=>{
    const f=await ownedAsyncFixture();
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error:{code:130429}},{status:429}))
      .mockImplementation(async()=>Response.json({messages:[{id:f.wamid}]}));vi.stubGlobal('fetch',request);
    try{
      const send=createManagedOutboundSender(db);expect((await send(f.asyncInput)).outcome).toBe('retryable');
      await db`UPDATE studyx_private.whatsapp_async_dispatches SET retry_available_at=now()-interval '1 second' WHERE idempotency_key=${f.asyncInput.idempotencyKey}`;
      const child=`import {sql} from './src/lib/db/orchestrator';import {createManagedOutboundSender} from './src/features/messaging/adapters/managed-outbound';
        const db=new Proxy(sql,{apply(target,thisArg,args){const query=Reflect.apply(target,thisArg,args);
          if(String(args[0]?.[0]).includes('INSERT INTO studyx_private.whatsapp_async_dispatches'))return query.then(()=>process.exit(77));return query;}});
        globalThis.fetch=async()=>{process.exit(78)};
        void createManagedOutboundSender(db)(${JSON.stringify(f.asyncInput)}).then(()=>process.exit(79)).catch(()=>process.exit(80));`;
      const result=spawnSync(process.execPath,['node_modules/tsx/dist/cli.mjs','-e',child],{cwd:process.cwd(),timeout:15000,encoding:'utf8',env:{STUDYX_WHATSAPP_PILOT_SCOPE_JSON:process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON,NODE_OPTIONS:process.env.NODE_OPTIONS,NODE_ENV:'test',PATH:process.env.PATH,HOME:process.env.HOME,DATABASE_URL:process.env.TEST_DATABASE_URL,BUSINESS_WORKSPACE_SLUG:slug,STUDYX_WHATSAPP_DIRECT_ENABLED:'true',WHATSAPP_CLOUD_ACCESS_TOKEN:'fake',WHATSAPP_CLOUD_PHONE_NUMBER_ID:f.input.scope.phoneNumberId,WHATSAPP_CLOUD_GRAPH_API_VERSION:'v23.0'}});
      expect(result.status,result.stderr).toBe(77);
      const [intent]=await db`SELECT phase,route_token FROM studyx_private.whatsapp_send_intents WHERE workspace_id=${workspaceId}::uuid AND logical_key=${'async:'+f.asyncInput.idempotencyKey}`;
      expect(intent.phase).toBe('reserved');
      await db`UPDATE studyx_private.whatsapp_send_intents SET lease_until=now()-interval '1 second' WHERE route_token=${intent.route_token}::uuid`;
      expect((await send(f.asyncInput)).outcome).toBe('sent');expect(request).toHaveBeenCalledTimes(2);
      const [count]=await db`SELECT request_count FROM studyx_private.whatsapp_async_dispatches WHERE idempotency_key=${f.asyncInput.idempotencyKey}`;expect(count.request_count).toBe(2);
    }finally{vi.unstubAllGlobals();}
  });

  it('round2 retains uncertainty when continuation throws or returns an unknown outcome',async()=>{
    for(const throws of [true,false]){
      const f=await prepare();
      const authorizeContinuation=async()=>{if(throws)throw new Error('lost continuation response');return {outcome:'unrecognized' as 'not_owner',trace_id:f.input.traceId,outbound_id:f.input.parts[0].id};};
      const result=sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel,authorizeContinuation});
      if(throws)await expect(result).rejects.toThrow('lost continuation response');else expect((await result)[0].outcome).toBe('held');
      const [route]=await db`SELECT reservation_token,reservation_uncertain FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId}`;
      expect(route.reservation_token).toBeNull();expect(route.reservation_uncertain).toBe(false);
      const [intent]=await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${f.input.parts[0].id}::uuid`;
      expect(intent.phase).toBe('uncertain');expect(f.sendText).not.toHaveBeenCalled();
    }
  });

});
