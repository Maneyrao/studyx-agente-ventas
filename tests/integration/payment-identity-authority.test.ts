import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import { reserveZellePayment } from '@/features/payments/application/reserve-zelle-payment';
import { replacePendingCheckoutV1 } from '@/features/payments/application/replace-pending-checkout';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { sql } from '@/lib/db/orchestrator';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { withDeliveredReconfirmationV1 } from '../helpers/contact-profile-reconfirmation';
import { applyContactProfileUpdatesV1, loadContactProfileV1, type ContactProfileApplyInputV1 } from '@/lib/repositories/contact-profile.repository';
import { loadContactIntakeV1, loadContactRegistrationIdentityV1 } from '@/lib/repositories/contact-intake.repository';
import { loadCallIntakeReadinessV1, loadPaymentContactRequirementsV1 } from '@/lib/repositories/call-intake-readiness.repository';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import { prepareAgentTurnV2 } from '@/features/conversation/application/prepare-agent-turn-v2';
import { PostgresConversationStateStoreV1 } from '@/features/conversation/adapters/postgres-conversation-state-store';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { buildBusinessContextView, buildCatalogIndexView } from '@/features/orchestration/domain/business-context';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  for (const [key,value] of Object.entries({ STUDYX_ZELLE_ENABLED:'true',PAYMENT_LINK_ENVIRONMENT:'test',PAYMENT_LINK_SANDBOX_CONTADO:'https://buy.stripe.com/test_identity',
    ZELLE_CONFIRM_SECRET:'local-fixture',RESEND_API_KEY:'local-fixture',ZELLE_NOTIFY_EMAIL:'ops@example.test',
    ZELLE_NOTIFY_FROM:'zelle@example.test',ZELLE_CONFIRM_BASE_URL:'https://confirm.example.test' })) vi.stubEnv(key,value);
  vi.stubGlobal('fetch',vi.fn(async () => { throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT'); }));
});
afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

async function fixture(complete = true, paymentProvider:'stripe'|'zelle' = 'zelle') {
  const tag = randomUUID();
  const slug = `identity-authority-${tag}`;
  const [workspace] = await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Identity authority fixture') RETURNING id`;
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);
  const paymentOptions = [
    {code:'monthly_12',installments:12,installment_amount:'30.00'},
    {code:'monthly_6',installments:6,installment_amount:'60.00'},
    {code:'one_time',installments:1,installment_amount:'360.00'},
  ].map(option=>({...option,currency:'USD',total_amount:'360.00',payment_link:'https://buy.stripe.com/test_identity'}));
  await db!`UPDATE workspaces SET metadata=${db!.json({payment_options:paymentOptions})} WHERE id=${workspace.id}::uuid`;
  const phone = `+1512${randomInt(10000000,99999999)}`;
  const email = `ana.${tag}@example.test`;
  const written = complete
    ? await seedWrittenCallIntakeV1({phone,nombre:'Ana',apellido:'Paz',correo:email,keep_existing_conversation:true},db!)
    : await processInboundMessage({schema_version:1,source:'botpress',channel:'whatsapp',integration_id:'vitest-identity-authority',
      external_message_id:randomUUID(),provider_message_id:randomUUID(),external_conversation_id:tag,external_user_id:tag,
      phone_e164:phone,trace_id:randomUUID(),identity_owner:'agent_a_v1',
      message:{type:'text',text:'Necesito información',occurred_at:new Date().toISOString(),reply_to_external_message_id:null}});
  const [offering] = await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
    VALUES(${workspace.id}::uuid,'identity_course','Identity course','course','active','Local fixture','fixed',360,'USD','annual') RETURNING id`;
  const scope = {workspace_id:workspace.id as string,contact_id:written.contact.id,conversation_id:written.conversation_id,offering_id:offering.id as string};
  const [source] = await db!<Array<{payload:InboundEnvelope}>>`SELECT event.payload FROM messages message JOIN channel_events event ON event.id=message.source_event_id
    WHERE message.id=${written.turn_id}::uuid`;
  async function next(text = paymentProvider==='zelle'?'Quiero pagar por Zelle':'Quiero pagar por tarjeta') {
    return processInboundMessage({...source.payload,identity_owner:'agent_a_v1',external_message_id:randomUUID(),provider_message_id:randomUUID(),trace_id:randomUUID(),
      message:{...source.payload.message,text,occurred_at:new Date().toISOString()}});
  }
  const request = await next();
  scope.conversation_id = request.conversation_id;
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,contact_id,conversation_id,selected_offering_code,selected_payment_plan,stage,awaiting_reply)
    VALUES(${scope.workspace_id}::uuid,${scope.contact_id}::uuid,${scope.conversation_id}::uuid,'identity_course','one_time','plan_selected','payment_confirmation')`;

  const key = `identity-stripe:${tag}`;
  async function reserve(provider:'stripe'|'zelle',turnId=request.turn_id) {
    return provider==='stripe'
      ? reservePaymentLink(db!,{...scope,plan_code:'one_time',idempotency_key:key,payment_link_url:'https://buy.stripe.com/test_identity'})
      : reserveZellePayment(db!,{...scope,source_turn_id:turnId});
  }
  async function revise(paymentId:string,provider:'stripe'|'zelle',turnId=request.turn_id) {
    return replacePendingCheckoutV1(db!,{...scope,previous_payment_id:paymentId,source_turn_id:turnId,plan_code:'one_time',
      target_provider:provider,idempotency_key:`identity-revision:${randomUUID()}`,
      ...(provider==='stripe'?{payment_link_url:'https://buy.stripe.com/test_identity'}:{})});
  }
  async function profileRequest(text:string, updates:ContactProfileApplyInputV1['updates']) {
    const inbound = await next(text);
    const token = randomUUID();
    await db!`UPDATE inbound_batches SET state='claimed',claim_token=${token}::uuid,claimed_by='identity-authority',
      claimed_at=now(),lease_until=now()+interval '5 minutes',representative_turn_id=${inbound.turn_id}::uuid
      WHERE id=${inbound.batch.id}::uuid`;
    return {turn_id:inbound.turn_id,batch_id:inbound.batch.id,claim_token:token,
      expected_version:(await loadContactProfileV1(scope.contact_id,db!))!.version,
      updates:updates.map(update=>({...update,source_message_id:inbound.turn_id,source_quote:text}))};
  }
  return {tag,slug,scope,email,phone,next,request,reserve,revise,profileRequest};
}
const snapshot = async (paymentId:string) => (await db!`SELECT registration_name,registration_email,amount::text,provider FROM payments WHERE id=${paymentId}::uuid`)[0];

run('registration identity uses the written confirmed profile', () => {
  it.each(['stripe','zelle'] as const)('%s snapshot ignores drift in raw name/email columns', async provider => {
    const f = await fixture();
    await db!`UPDATE contacts SET name='Raw Wrong Name',email='raw-unwritten@example.test' WHERE id=${f.scope.contact_id}::uuid`;
    const reserved = await f.reserve(provider);
    expect(await snapshot(reserved.payment_id)).toMatchObject({registration_name:'Ana Paz',registration_email:f.email,amount:'360.00',provider});
  });

  it.each(['stripe','zelle'] as const)('%s raw drift does not replace a checkout on reuse or same-plan revision', async provider => {
    const f = await fixture();
    const original = await f.reserve(provider);
    const before = await snapshot(original.payment_id);
    await db!`UPDATE contacts SET name='Raw Wrong Name',email='raw-unwritten@example.test' WHERE id=${f.scope.contact_id}::uuid`;
    expect((await f.reserve(provider)).payment_id).toBe(original.payment_id);
    expect(await f.revise(original.payment_id,provider)).toMatchObject({outcome:'reused',payment_id:original.payment_id});
    expect(await snapshot(original.payment_id)).toEqual(before);
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.scope.contact_id}::uuid`).toHaveLength(1);
    expect(await db!`SELECT payment_id FROM payment_intent_supersessions WHERE payment_id=${original.payment_id}::uuid`).toHaveLength(0);
  });

  it.each((['stripe','zelle'] as const).flatMap(provider =>
    (['nombre','correo','both'] as const).map(field=>({provider,field}))))(
    '$provider creates a revision only after a later confirmed canonical $field correction', async ({provider,field}) => {
      const f = await fixture();
      const original = await f.reserve(provider);
      const before = await snapshot(original.payment_id);
      const newEmail = `maria.${f.tag}@example.test`;
      const changes:ContactProfileApplyInputV1['updates'] = [
        ...(field!=='correo' ? [{field:'nombre' as const,value:'María',operation:'correct' as const,source_message_id:'',source_quote:''}] : []),
        ...(field!=='nombre' ? [{field:'correo' as const,value:newEmail,operation:'correct' as const,source_message_id:'',source_quote:''}] : []),
      ];
      const request = await f.profileRequest(`Mi nombre correcto es María. Mi correo correcto es ${newEmail}`,changes);
      const pending = await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,request));
      expect(pending.accepted_fields).toEqual([]);
      expect(pending.rejections).toEqual(changes.map(change=>({field:change.field,code:'RECONFIRMATION_REQUIRED'})));
      expect(await loadContactRegistrationIdentityV1(f.scope.contact_id,db!)).toEqual({name:'Ana Paz',email:f.email});
      expect(await snapshot(original.payment_id)).toEqual(before);
      expect((await loadPaymentContactRequirementsV1(f.scope.contact_id,db!)).length).toBeGreaterThan(0);
      await expect(f.reserve(provider,request.turn_id)).rejects.toMatchObject({code:provider==='zelle'?'ZELLE_PAYMENT_CONTACT_REQUIRED':'PAYMENT_CONTACT_REQUIRED'});
      await expect(f.revise(original.payment_id,provider,request.turn_id)).rejects.toMatchObject({code:'PAYMENT_CONTACT_REQUIRED'});
      expect(await snapshot(original.payment_id)).toEqual(before);
      expect(await db!`SELECT id FROM payments WHERE contact_id=${f.scope.contact_id}::uuid`).toHaveLength(1);

      const confirmation = await withDeliveredReconfirmationV1(db!,request);
      expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,confirmation))).accepted_fields)
        .toEqual(changes.map(change=>change.field));
      await db!`SELECT * FROM complete_inbound_batch(${confirmation.batch_id}::uuid,${confirmation.claim_token}::uuid)`;
      // A payment request must be a newer real inbound, after confirmation.
      const later = await f.next(provider==='zelle'?'Quiero pagar por Zelle':'Enviame el enlace de pago');
      const revised = provider==='zelle' ? await f.reserve(provider,later.turn_id) : await f.revise(original.payment_id,provider,later.turn_id);
      expect(revised.payment_id).not.toBe(original.payment_id);
      expect(await snapshot(revised.payment_id)).toMatchObject({
        registration_name:field==='correo'?'Ana Paz':'María Paz',registration_email:field==='nombre'?f.email:newEmail,provider});
      expect(await snapshot(original.payment_id)).toEqual(before);
      expect(await db!`SELECT id FROM payments WHERE contact_id=${f.scope.contact_id}::uuid`).toHaveLength(2);
      expect(await db!`SELECT payment_id FROM payment_intent_supersessions WHERE payment_id=${original.payment_id}::uuid`).toHaveLength(1);
      if(provider==='zelle') expect(await db!`SELECT payment_id FROM zelle_payment_claims WHERE payment_id=${revised.payment_id}::uuid`).toHaveLength(1);
    });

  it.each((['missing','retracted'] as const).flatMap(state=>(['stripe','zelle'] as const).map(provider=>({state,provider}))))(
    'owned $state identity cannot recover raw columns or authorize $provider payment', async ({state,provider}) => {
    const f = await fixture(state==='retracted');
    const original=state==='retracted'?await f.reserve(provider):null;
    const before=original?await snapshot(original.payment_id):null;
    if(state==='retracted') {
      const withdrawal=await f.profileRequest('Retiro mi nombre y mi correo',(['nombre','correo'] as const).map(field=>({
        field,value:null,operation:'retract',source_message_id:'',source_quote:''})));
      expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,withdrawal))).accepted_fields).toEqual(['nombre','correo']);
      await db!`SELECT * FROM complete_inbound_batch(${withdrawal.batch_id}::uuid,${withdrawal.claim_token}::uuid)`;
    }
    await db!`UPDATE contacts SET name='Raw Wrong Name',email='raw-unwritten@example.test' WHERE id=${f.scope.contact_id}::uuid`;
    const request=await f.next('Enviame el enlace de pago');
    expect(await loadContactRegistrationIdentityV1(f.scope.contact_id,db!)).toEqual({name:null,email:null});
    expect(await loadContactIntakeV1(f.scope.contact_id,db!)).toMatchObject({nombre:null,correo:null});
    expect((await loadPaymentContactRequirementsV1(f.scope.contact_id,db!)).length).toBeGreaterThan(0);
    await expect(f.reserve(provider,request.turn_id)).rejects.toMatchObject({code:provider==='zelle'?'ZELLE_INTAKE_INCOMPLETE':'PAYMENT_CONTACT_REQUIRED'});
    if(original) {
      await expect(f.revise(original.payment_id,provider,request.turn_id)).rejects.toMatchObject({code:'PAYMENT_CONTACT_REQUIRED'});
      expect(await snapshot(original.payment_id)).toEqual(before);
    }
    const store=new PostgresBusinessContextStore(db!);
    const [business,catalog]=await Promise.all([store.loadBusinessContext(f.slug),store.loadCompleteIndex(f.slug)]);
    const prepared=await prepareAgentTurnV2({turn:{id:request.turn_id,...f.scope},workspace_slug:f.slug,
      current_customer_messages:['Enviame el enlace de pago'],current_customer_ids:[request.turn_id],semantic_rejections:'advisory',
      business_context:business?buildBusinessContextView(business):null,catalog_index:catalog?buildCatalogIndexView(catalog):null,
      proposal:{schema_version:1,move:{schema_version:1,move:'request_payment_link',secondary_moves:[],vetoes:[],confidence:1,
        payment_plan:'one_time'},proposed_action:{type:'send_payment_link',offering_code:'identity_course',payment_plan:'one_time'},
        course_mentions:[{offering_code:'identity_course',role:'paid'}],response:{messages:['Continuamos por este chat.'],call_offer:null},
        used_fact_ids:[],used_memory_ids:[],memory_candidates:[],repair_of:null}}, {
      state_store:new PostgresConversationStateStoreV1(db!),contact_intake:id=>loadContactIntakeV1(id,db!),
      call_intake_readiness:(id,conversationId)=>loadCallIntakeReadinessV1(id,conversationId,db!)});
    expect(prepared.decision.business_action).toBeNull();
    expect(prepared.action_rejection?.codes).toContain('MISSING_INTAKE');
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.scope.contact_id}::uuid`).toHaveLength(original?1:0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves the whole-contact legacy fallback before a profile owns identity',async()=>{
    const [contact]=await db!`INSERT INTO contacts(phone,name,email,channel_origin) VALUES(${`+1512${randomInt(10000000,99999999)}`},'Legacy Person','legacy@example.test','whatsapp') RETURNING id`;
    expect(await loadContactProfileV1(contact.id,db!)).toBeNull();
    expect(await loadContactRegistrationIdentityV1(contact.id,db!)).toEqual({name:'Legacy Person',email:'legacy@example.test'});
  });


  it('a decision never re-sends an externally pending checkout after a confirmed identity correction',async()=>{
    const f=await fixture(true,'stripe');
    const commit=(turnId:string)=>commitAgentDecision({turn_id:turnId,trace_id:randomUUID(),supports_multi_outbound:true,
      agent_turn_v2:{schema_version:2,proposal:{schema_version:1,
        move:{schema_version:1,move:'request_payment_link',secondary_moves:[],vetoes:[],confidence:1,payment_plan:'one_time'},
        proposed_action:{type:'send_payment_link',offering_code:'identity_course',payment_plan:'one_time'},
        course_mentions:[{offering_code:'identity_course',role:'paid'}],response:{messages:['Te comparto el enlace de pago.'],call_offer:null},
        used_fact_ids:[],used_memory_ids:[],memory_candidates:[],repair_of:null}},
      decision:{schema_version:4,intent:'commercial',kind:'reply',response:'Respuesta autorizada por backend.',response_type:'commercial_reply',
        confidence:1,reason_code:'CONVERSATION_PIPELINE_V1_PENDING_BACKEND',business_action:null,memory_candidates:[],missing_information:[],next_state:'waiting_user',retrieval_used:null} as never,
      model:{provider:'deepseek-direct',model:'no-model-invocation',prompt_version:'identity-authority-fixture'}});
    const firstRequest=await f.next('Enviame el enlace de pago');
    expect((await commit(firstRequest.turn_id)).status).toBe('committed');
    const [original]=await db!`SELECT id FROM payments WHERE idempotency_key=${`agent-a-payment-link:${firstRequest.turn_id}`}`;
    expect(original).toBeDefined();
    const before=await snapshot(original.id);
    await db!`UPDATE payments SET status='creating_checkout' WHERE id=${original.id}::uuid`;
    await db!`UPDATE payments SET status='pending',provider_session_id=${`cs_test_identity_${f.tag}`} WHERE id=${original.id}::uuid`;
    const email=`corrected.${f.tag}@example.test`;
    const correction=await f.profileRequest(`Mi correo correcto es ${email}`,[{field:'correo',value:email,operation:'correct',source_message_id:'',source_quote:''}]);
    expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,correction))).rejections)
      .toEqual([{field:'correo',code:'RECONFIRMATION_REQUIRED'}]);
    const confirmed=await withDeliveredReconfirmationV1(db!,correction);
    expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,confirmed))).accepted_fields).toEqual(['correo']);
    await db!`SELECT * FROM complete_inbound_batch(${confirmed.batch_id}::uuid,${confirmed.claim_token}::uuid)`;
    const later=await f.next('Enviame otra vez el enlace de pago');
    const outboundsBefore=await db!`SELECT id FROM messages WHERE conversation_id=${f.scope.conversation_id}::uuid AND direction='outbound'`;
    await expect(commit(later.turn_id)).rejects.toMatchObject({reason:'PAYMENT_CONTACT_CHANGED'});
    expect(await snapshot(original.id)).toEqual(before);
    expect(await db!`SELECT id FROM payments WHERE contact_id=${f.scope.contact_id}::uuid`).toHaveLength(1);
    expect(await db!`SELECT payment_id FROM payment_intent_supersessions WHERE payment_id=${original.id}::uuid`).toHaveLength(0);
    expect(await db!`SELECT id FROM messages WHERE conversation_id=${f.scope.conversation_id}::uuid AND direction='outbound'`).toEqual(outboundsBefore);
    expect(fetch).not.toHaveBeenCalled();
  });

});
