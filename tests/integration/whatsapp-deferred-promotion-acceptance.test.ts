import { randomInt, randomUUID } from 'node:crypto';
import { afterAll,afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { seedPriorModelNegotiation } from '../helpers/record-model-negotiation-facts';
import { answerTurn } from '../helpers/answer-turn';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { offerDirectCourseBonusV1 } from '@/features/promotions/application/direct-course-bonus-service';
import { readCourseBonusCapabilityV1 } from '@/features/promotions/application/read-course-bonus-capability';
import { continueWhatsAppCommerce } from '@/features/promotions/application/continue-whatsapp-commerce';
import { reconcileDirectWhatsAppReceipt } from '@/features/messaging/adapters/whatsapp-direct-delivery';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
afterAll(async()=>db?.end());afterEach(()=>vi.unstubAllEnvs());
beforeEach(()=>{vi.stubEnv('COURSE_BONUS_FLOW_MODE','direct');vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');vi.stubEnv('COURSE_BONUS_MAX_COURSES','3');});
async function fixture(){
  const slug='pending-'+randomUUID(),sender='1512'+randomInt(100000000,999999999);
  const [w]=await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Deferred fixture') RETURNING id`;
  const scope={workspaceId:String(w.id),wabaId:'123456789',phoneNumberId:'234567890'};
  await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
  stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','media','projection']);
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+sender,enabledAt:new Date(Date.now()-1000).toISOString(),blocks:['commerce']}));
  await db!`INSERT INTO offerings(workspace_id,code,display_name,description,offering_type,status,price_type,price_amount,currency,billing_interval)
    VALUES(${w.id},'introduccion_ecommerce','Introducción al Ecommerce','Curso','course','active','fixed',360,'USD','annual'),
    (${w.id},'fotografia_celulares_tiendas_online','Fotografía con celulares','Curso','course','active','fixed',360,'USD','annual')`;
  async function capture(text:string){
    const id='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from:sender,type:'text',text:{body:text}}}}],db!);
    const [row]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    return ingestDirectWhatsAppCapture(String(row.id),scope,1);
  }
  const first=await capture('Me parece muy caro');
  const [conversation]=await db!`SELECT contact_id FROM conversations WHERE id=${first.conversationId}::uuid`;
  const identity={workspace_id:String(w.id),contact_id:String(conversation.contact_id),conversation_id:first.conversationId,paid_offering_code:'introduccion_ecommerce'};
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,contact_id,conversation_id,selected_offering_code)
    VALUES(${w.id},${identity.contact_id}::uuid,${identity.conversation_id}::uuid,${identity.paid_offering_code})
    ON CONFLICT(workspace_id,conversation_id) DO UPDATE SET selected_offering_code=excluded.selected_offering_code`;
  await seedPriorModelNegotiation(db!,identity,2);
  const outbound=randomUUID(),wamid='wamid.'+randomUUID(),token=randomUUID();
  const offer=await offerDirectCourseBonusV1(db!,{...identity,source_turn_id:first.turnId,expected_offer_version:0,bonus_offering_codes:['fotografia_celulares_tiendas_online'],
    motive:{kind:'price_objection',quote:'Me parece muy caro'},declared_moves:['price_objection'],outbound:{id:outbound,content:'Te sumo Fotografía con celulares sin costo.',provider:'whatsapp_cloud',integration_id:scope.wabaId+':'+scope.phoneNumberId,channel:'whatsapp',destination:sender,idempotency_key:outbound}});
  if(!offer.ok)throw new Error(offer.reason);
  await db!`SELECT * FROM enqueue_outbound_delivery(${outbound}::uuid,'whatsapp_cloud',${scope.wabaId+':'+scope.phoneNumberId},'whatsapp','conversational',${sender},${outbound},'{}'::jsonb,3)`;
  await db!`UPDATE outbound_deliveries SET state='leased',attempt_count=1 WHERE message_id=${outbound}::uuid`;
  await db!`UPDATE outbound_deliveries SET state='submitted',submitted_at=clock_timestamp(),provider_message_id=${wamid} WHERE message_id=${outbound}::uuid`;
  await db!`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,revision,route_token,destination,provider_message_id,accepted_at)
    VALUES(${outbound}::uuid,1,${token}::uuid,${w.id},${scope.wabaId},${scope.phoneNumberId},1,${token}::uuid,${sender},${wamid},clock_timestamp())`;
  await answerTurn(db!,first.turnId);
  await db!`UPDATE inbound_batches SET state='claimed',claim_token=${randomUUID()}::uuid,claimed_by='fixture',claimed_at=now(),lease_until=now()+interval '1 minute' WHERE id=${first.batchId}::uuid`;
  const next=await capture('Sí, acepto esa promoción');
  const cap=()=>readCourseBonusCapabilityV1({workspace_slug:slug,contact_id:identity.contact_id,conversation_id:identity.conversation_id,selected_offering_code:identity.paid_offering_code,channel:'text',source_turn_id:next.turnId},{db:db!});
  const accept=()=>commitAgentDecision({turn_id:next.turnId,trace_id:randomUUID(),supports_multi_outbound:true,
    agent_turn_v2:{schema_version:2,proposal:{schema_version:1,move:{schema_version:1,move:'accept_promotion',secondary_moves:[],vetoes:[],confidence:1},
      response:{messages:['Perfecto, seguimos con ese paquete.'],call_offer:null},proposed_action:{type:'accept_promotion',promotion_code:offer.promotion_code,promotion_cycle_id:offer.promotion_cycle_id,offer_version:1,interest_offering_code:identity.paid_offering_code},
      course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null} as never},
    decision:{schema_version:3,intent:'commercial',kind:'reply',response:'Perfecto, seguimos con ese paquete.',response_type:'commercial_reply',business_action:null,memory_candidates:[],missing_information:[],next_state:'completed',reason_code:'INFORMATION',confidence:1,retrieval_used:null},
    model:{provider:'deepseek-direct',model:'fixture',prompt_version:'fixture'}});
  async function receipt(){
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'status',message_id:wamid,status:'read',occurred_at:new Date().toISOString(),payload:{id:wamid,status:'read',recipient_id:sender}}],db!);
    const [row]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid} AND status='read'`;
    await reconcileDirectWhatsAppReceipt(scope,String(row.id),{db:db!});return String(row.id);
  }
  return {identity,scope,offer,next,cap,accept,receipt,capture};
}
run('signed Meta customer acceptance before delivery receipt',()=>{
  it('commits the original customer intent without sealing or adding gifts, and revalidates on read',async()=>{
    const f=await fixture();expect(await f.cap()).toMatchObject({may_accept_offer:true,may_send_promoted_payment:false});
    const result=await f.accept();expect(result.status).toBe('committed');
    expect((await db!`SELECT status,pending_acceptance_turn_id,offer_version FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'offered',pending_acceptance_turn_id:f.next.turnId,offer_version:1});
    const captureId=await f.receipt();
    expect(await continueWhatsAppCommerce({scope:f.scope,revision:1},{captureId},{db:db!})).toMatchObject({accepted:1});
    expect((await db!`SELECT status,accepted_source_turn_id,offer_version FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'accepted',accepted_source_turn_id:f.next.turnId,offer_version:1});
    expect(await continueWhatsAppCommerce({scope:f.scope,revision:1},{captureId},{db:db!})).toMatchObject({accepted:0});
    expect(await db!`SELECT id FROM promotion_offer_bonus_offerings WHERE offer_id=${f.offer.offer_id}::uuid`).toHaveLength(1);
  });
  it('does not grant pending permission without the commerce gate',async()=>{
    const f=await fixture();vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','');
    expect(await f.cap()).toMatchObject({may_accept_offer:false,may_send_promoted_payment:false});
  });
  it('does not apply the stored acceptance after opt-out',async()=>{
    const f=await fixture();await f.accept();
    await db!`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${f.identity.contact_id}::uuid AND channel='whatsapp'`;
    const captureId=await f.receipt();
    expect(await continueWhatsAppCommerce({scope:f.scope,revision:1},{captureId},{db:db!})).toMatchObject({accepted:0});
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('offered');
  });
});
