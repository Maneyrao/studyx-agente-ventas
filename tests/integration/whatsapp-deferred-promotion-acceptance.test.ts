import { openPublicStabilizationFixture } from '../helpers/whatsapp-pilot-fixture';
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
import { processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { sql } from '@/lib/db/orchestrator';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { buildBusinessContextView, buildCatalogIndexView } from '@/features/orchestration/domain/business-context';
import { buildCanonicalFactRegistry } from '@/features/conversation/domain/canonical-fact-registry';
import { applyContactProfileUpdatesV1 } from '@/lib/repositories/contact-profile.repository';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
afterAll(async()=>{await db?.end();await sql.end();});afterEach(()=>vi.unstubAllEnvs());
beforeEach(()=>{vi.stubEnv('COURSE_BONUS_FLOW_MODE','direct');vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');vi.stubEnv('COURSE_BONUS_MAX_COURSES','3');});
async function fixture(purchase=false){
  const slug='pending-'+randomUUID(),sender='1512'+randomInt(100000000,999999999);
  const [w]=await db!`INSERT INTO workspaces(slug,display_name,metadata) VALUES(${slug},'Deferred fixture',${db!.json({payment_options:[
    {code:'monthly_12',currency:'USD',total_amount:'360.00',installments:12,installment_amount:'30.00',payment_link:'https://buy.stripe.com/test_deferred'},
    {code:'monthly_6',currency:'USD',total_amount:'360.00',installments:6,installment_amount:'60.00',payment_link:'https://buy.stripe.com/test_six'},
    {code:'one_time',currency:'USD',total_amount:'360.00',installments:1,installment_amount:'360.00',payment_link:'https://buy.stripe.com/test_once'},
  ]})}) RETURNING id`;
  const scope={workspaceId:String(w.id),wabaId:'123456789',phoneNumberId:'234567890'};
  await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
  stubWhatsAppPilotFixture(scope,'+'+sender,purchase?['turn','message','media','projection','payment']:['turn','message','media','projection']);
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
  const first=await capture('Me parece muy caro. Soy Ana Pérez y mi correo es ana@example.com');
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
  if(purchase){
    const [claim]=await db!`SELECT claim_token FROM inbound_batches WHERE id=${first.batchId}::uuid`;
    await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,{turn_id:first.turnId,batch_id:first.batchId,claim_token:claim.claim_token,expected_version:0,updates:[
      {field:'nombre',value:'Ana',operation:'set',source_message_id:first.turnId,source_quote:'Ana'},
      {field:'apellido',value:'Pérez',operation:'set',source_message_id:first.turnId,source_quote:'Pérez'},
      {field:'correo',value:'ana@example.com',operation:'set',source_message_id:first.turnId,source_quote:'ana@example.com'},
    ]}));
    vi.stubEnv('PAYMENT_LINK_12M','https://buy.stripe.com/test_deferred');
    await db!`UPDATE conversation_sales_context_states_v1 SET stage='plan_selected',selected_payment_plan='monthly_12',awaiting_reply='payment_confirmation' WHERE conversation_id=${identity.conversation_id}::uuid`;
  }
  const next=await capture(purchase?'Sí, acepto esa promoción, pásame el link en 12 cuotas':'Sí, acepto esa promoción');
  const businessStore=new PostgresBusinessContextStore(db!);
  const rawBusiness=await businessStore.loadBusinessContext(slug);
  const rawCatalog=await businessStore.loadCompleteIndex(slug);
  const context=buildBusinessContextView(rawBusiness!);
  expect(context.workspace.payment_options).toHaveLength(3);
  expect(buildCanonicalFactRegistry({business_context:context,catalog_index:buildCatalogIndexView(rawCatalog!)}).facts.has('payment:introduccion_ecommerce:monthly_12:label:v1')).toBe(true);
  const cap=()=>readCourseBonusCapabilityV1({workspace_slug:slug,contact_id:identity.contact_id,conversation_id:identity.conversation_id,selected_offering_code:identity.paid_offering_code,channel:'text',source_turn_id:next.turnId},{db:db!});
  const accept=(turnId=next.turnId)=>commitAgentDecision({turn_id:turnId,trace_id:randomUUID(),supports_multi_outbound:true,
    agent_turn_v2:{schema_version:2,proposal:{schema_version:1,move:{schema_version:1,move:purchase?'request_payment_link':'accept_promotion',secondary_moves:purchase?['select_payment_plan']:[],vetoes:[],confidence:1,...(purchase?{payment_plan:'monthly_12'}:{})},
      response:{messages:[purchase?'Te comparto el enlace.':'Perfecto, seguimos con ese paquete.'],call_offer:null},proposed_action:purchase?{type:'send_payment_link',offering_code:identity.paid_offering_code,payment_plan:'monthly_12',promotion_code:offer.promotion_code}:{type:'accept_promotion',promotion_code:offer.promotion_code,promotion_cycle_id:offer.promotion_cycle_id,offer_version:1,interest_offering_code:identity.paid_offering_code},
      course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],confirmed_phone:null,profile_updates:[],profile_requests:[],repair_of:null} as never},
    decision:{schema_version:3,intent:'commercial',kind:'reply',response:'Perfecto, seguimos con ese paquete.',response_type:'commercial_reply',business_action:null,memory_candidates:[],missing_information:[],next_state:'completed',reason_code:'INFORMATION',confidence:1,retrieval_used:null},
    model:{provider:'deepseek-direct',model:'fixture',prompt_version:'fixture'}});
  async function receipt(){
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'status',message_id:wamid,status:'read',occurred_at:new Date().toISOString(),payload:{id:wamid,status:'read',recipient_id:sender}}],db!);
    const [row]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid} AND status='read'`;
    return String(row.id);
  }
  const status=(captureId:string)=>processStatus({scope,expectedRevision:1,captureId,kind:'status',token:randomUUID(),attempts:1,decisionId:null});
  const deadAudio=async()=>{
    const id='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from:sender,type:'audio',audio:{id:'789',mime_type:'audio/ogg',sha256:'invalid'}}}}],db!);
    await db!`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state,attempts) SELECT id,${scope.workspaceId+':'+scope.wabaId+':'+scope.phoneNumberId+':'+sender},'dead',8 FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
  };
  const requestAgain=async()=>{const nextRequest=await capture('Pásame de nuevo el enlace de la promoción en 12 cuotas');return accept(nextRequest.turnId);};
  return {identity,scope,offer,next,cap,accept,receipt,capture,status,deadAudio,requestAgain};
}
run('signed Meta customer acceptance before delivery receipt',()=>{
  it.each([false,true])('revalidates the original acceptance on read, public=%s',async publicLine=>{
    const f=await fixture();
    if(publicLine) openPublicStabilizationFixture();
    expect(await f.cap()).toMatchObject({may_accept_offer:true,may_send_promoted_payment:false});
    const result=await f.accept();expect(result.status).toBe('committed');
    expect((await db!`SELECT status,pending_acceptance_turn_id,offer_version FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'offered',pending_acceptance_turn_id:f.next.turnId,offer_version:1});
    const captureId=await f.receipt();
    expect(await f.status(captureId)).toMatchObject({outcome:'done'});
    expect((await db!`SELECT status,accepted_source_turn_id,offer_version FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'accepted',accepted_source_turn_id:f.next.turnId,offer_version:1});
    expect(await f.status(captureId)).toMatchObject({outcome:'done'});
    expect(await db!`SELECT id FROM promotion_offer_bonus_offerings WHERE offer_id=${f.offer.offer_id}::uuid`).toHaveLength(1);
  });
  it('retains the acceptance from an early purchase request while withholding checkout until delivery',async()=>{
    const f=await fixture(true);
    await expect(f.accept()).rejects.toMatchObject({subjects:expect.arrayContaining(['direct_bonus:bonus_without_reply'])});
    expect((await db!`SELECT status,pending_acceptance_turn_id FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'offered',pending_acceptance_turn_id:f.next.turnId});
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.identity.contact_id}::uuid`).toHaveLength(0);
    const captureId=await f.receipt();await f.status(captureId);
    expect((await db!`SELECT status,accepted_source_turn_id FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'accepted',accepted_source_turn_id:f.next.turnId});
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.identity.contact_id}::uuid`).toHaveLength(0);
    expect((await f.requestAgain()).status).toBe('committed');
    const [payment]=await db!`SELECT id,checkout_url FROM payments WHERE contact_id=${f.identity.contact_id}::uuid`;
    expect(payment).toBeTruthy();
    expect((await f.requestAgain()).status).toBe('committed');
    expect(await db!`SELECT id,checkout_url FROM payments WHERE contact_id=${f.identity.contact_id}::uuid`).toMatchObject([{id:payment.id,checkout_url:payment.checkout_url}]);
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.identity.contact_id}::uuid`).toHaveLength(1);
  });
  it('does not let an exhausted audio without a batch block the recorded acceptance',async()=>{
    const f=await fixture();await f.accept();await f.deadAudio();
    const captureId=await f.receipt();await f.status(captureId);
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('accepted');
  });
  it('waits for a newer message to be classified and revalidates a purchase decline',async()=>{
    const f=await fixture();await f.accept();const newer=await f.capture('Quiero preguntar algo más');
    const captureId=await f.receipt();await f.status(captureId);
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('offered');
    await answerTurn(db!,newer.turnId);
    // The existing canonical transition of a model-owned purchase decline is closed.
    await db!`UPDATE conversation_sales_context_states_v1 SET stage='closed' WHERE conversation_id=${f.identity.conversation_id}::uuid`;
    await f.status(captureId);
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('offered');
  });
  it('applies the narrow SQL acceptance guard under the runtime role',async()=>{
    const f=await fixture();await f.accept();const captureId=await f.receipt();
    await reconcileDirectWhatsAppReceipt(f.scope,captureId,{db:db!});
    const result=await db!.begin(async tx=>{
      await tx`SET LOCAL ROLE orchestrator_role`;
      return continueWhatsAppCommerce({scope:f.scope,revision:1},{captureId},{db:tx});
    });
    expect(result.accepted).toBe(1);
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('accepted');
  });
  it('preserves the same authorization when the receipt is processed before the customer turn commit',async()=>{
    const f=await fixture();await f.status(await f.receipt());
    expect(await f.cap()).toMatchObject({may_accept_offer:true,may_send_promoted_payment:false});
    expect((await f.accept()).status).toBe('committed');
    expect((await db!`SELECT status,accepted_source_turn_id FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0]).toMatchObject({status:'accepted',accepted_source_turn_id:f.next.turnId});
  });
  it('does not grant pending permission without the commerce gate',async()=>{
    const f=await fixture();vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','');
    expect(await f.cap()).toMatchObject({may_accept_offer:false,may_send_promoted_payment:false});
  });
  it('does not apply the stored acceptance after opt-out',async()=>{
    const f=await fixture();await f.accept();
    await db!`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${f.identity.contact_id}::uuid AND channel='whatsapp'`;
    const captureId=await f.receipt();
    expect(await f.status(captureId)).toMatchObject({outcome:'done'});
    expect((await db!`SELECT status FROM promotion_offers WHERE id=${f.offer.offer_id}::uuid`)[0].status).toBe('offered');
  });
});
