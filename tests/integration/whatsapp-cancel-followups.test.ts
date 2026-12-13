import { afterAll,beforeAll,describe,it,expect,vi } from 'vitest';
import { randomInt,randomUUID } from 'node:crypto';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sendAuthorizedWhatsAppParts } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import { commitCommercialActionV1 } from '@/features/promotions/application/commercial-followup-service';
import { type WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
run('follow-ups of a fully cancelled decision',()=>{
  let db:ReturnType<typeof openLocalTestDatabase>;
  const slug=`cancel-followups-${randomUUID()}`;
  let workspaceId:string;
  beforeAll(async()=>{
    db=openLocalTestDatabase();vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const [w]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Cancel followups') RETURNING id`;workspaceId=w.id;
  });
  // The recovery sweep of other suites counts every pending follow-up in the database.
  afterAll(async()=>{await db`UPDATE course_bonus_followups SET status='cancelled',terminal_reason='TEST_CLEANUP'
    WHERE status='pending' AND offer_id IN (SELECT id FROM promotion_offers WHERE workspace_id=${workspaceId}::uuid)`;vi.unstubAllEnvs();await db?.end();await sql.end();});
  async function prepare(texts=['Podemos seguir por aquí.'],sharedScope?:{workspaceId:string;wabaId:string;phoneNumberId:string}){
    const scope=sharedScope??{workspaceId,wabaId:String(randomInt(1e6,1e7)),phoneNumberId:String(randomInt(1e6,1e7))};
    if(!sharedScope) await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
    const sender=`1512${randomInt(1e8,1e9)}`,incoming=`wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','media','projection']);
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'message',message_id:incoming,status:'',occurred_at:new Date().toISOString(),payload:{message:{id:incoming,from:sender,type:'text',text:{body:'Hola'}}}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${incoming}`;
    const turn=await ingestDirectWhatsAppCapture(capture.id,scope,1),traceId=randomUUID();
    await commitAgentDecision({turn_id:turn.turnId,trace_id:traceId,supports_send_fencing:true,supports_multi_outbound:true,
      agent_turn_v2:{schema_version:2 as const,proposal:{schema_version:1,move:{schema_version:1,move:'ask_course_information',secondary_moves:[],vetoes:[],confidence:1},
        response:{messages:texts,call_offer:null},proposed_action:{type:'none'},course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],
        confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null}},
      decision:{schema_version:3,intent:'commercial',kind:'reply',response:texts.join('\n\n'),response_type:'commercial_reply',business_action:null,memory_candidates:[],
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
  async function withFollowup(f:F){
    const [c]=await db`SELECT contact_id FROM conversations WHERE id=${f.turn.conversationId}::uuid`;
    const course='course-'+randomUUID(),bonus='bonus-'+randomUUID();
    for(const [code,name] of [[course,'Curso de prueba'],[bonus,'Complemento de prueba']])
      await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${workspaceId}::uuid,${code},${name},'course','active',${name},'fixed',360,'USD','one_time')`;
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan)
      VALUES(${workspaceId}::uuid,${f.turn.conversationId}::uuid,${c.contact_id}::uuid,${course},'one_time')
      ON CONFLICT(workspace_id,conversation_id) DO UPDATE SET selected_offering_code=excluded.selected_offering_code`;
    const committed=await db.begin(tx=>commitCommercialActionV1(tx,{workspace_id:workspaceId,contact_id:c.contact_id,conversation_id:f.turn.conversationId,
      paid_offering_code:course,source_turn_id:f.turn.turnId,source_outbound_message_id:f.input.parts[f.input.parts.length-1].id,now:new Date(Date.now()-120000),
      action:{type:'request_promotion_review',reason:'persistent_price_objection',bonus_offering_code:bonus}}));
    expect(committed.followup).toBeTruthy();
    return committed.followup!.id;
  }
  const state=async(id:string)=>(await db`SELECT f.status,f.terminal_reason,o.status AS offer_status FROM course_bonus_followups f JOIN promotion_offers o ON o.id=f.offer_id WHERE f.id=${id}::uuid`)[0];
  const closeWindow=(f:F)=>db`UPDATE studyx_private.whatsapp_webhook_inbox SET occurred_at=now()-interval '25 hours'
    WHERE workspace_id=${f.input.scope.workspaceId}::uuid AND phone_number_id=${f.input.scope.phoneNumberId} AND kind='message'`;
  it('cancels the commercial follow-up when every part of its decision was cancelled unsent',async()=>{
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');
    const f=await prepare();const id=await withFollowup(f);
    expect((await state(id)).status).toBe('pending');
    await closeWindow(f);
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0]).toMatchObject({outcome:'held'});
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${f.input.parts[0].id}::uuid`)[0].state).toBe('cancelled');
    expect(await state(id)).toMatchObject({status:'cancelled',terminal_reason:'WHATSAPP_WINDOW_CLOSED',offer_status:'cancelled'});
    expect(f.sendText).not.toHaveBeenCalled();
  });
  it('keeps the follow-up while another part of the decision can still be sent',async()=>{
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');
    const f=await prepare(['Primera parte.','Segunda parte.']);const id=await withFollowup(f);
    expect(f.input.parts).toHaveLength(2);
    await closeWindow(f);
    expect((await sendAuthorizedWhatsAppParts(f.input,{db,channel:f.channel}))[0]).toMatchObject({outcome:'held'});
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${f.input.parts[1].id}::uuid`)[0].state).not.toBe('cancelled');
    expect((await state(id)).status).toBe('pending');
  });
});
