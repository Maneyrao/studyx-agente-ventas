import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import Stripe from 'stripe';
import { processStripeWebhook } from '@/features/payments/application/process-stripe-webhook';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { claimNotification, deliverNotification, dispatchNotifications, releaseNotification } from '@/features/fulfillment/post-sale/service';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { runEnrollmentWorker } from '@/features/fulfillment/central-carga/worker';
import { loadLatestPaymentVerificationV1 } from '@/features/payments/application/read-payment-verification';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => db?.end());
import { postSaleAccessTestConfig } from '../helpers/post-sale-config';
const config = { accessTemplate: postSaleAccessTestConfig, enabled: true, environment: 'test' as const, paidAfter: new Date('2026-10-09T00:00:00Z') };
async function fixture(environment = 'test', options: { bonus?: boolean; rawStripe?: boolean } = {}) {
  const suffix = randomUUID();
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${suffix}, 'StudyX') RETURNING id`;
  const [c] = await db!`INSERT INTO contacts(phone,status,channel_origin,name,email)
    VALUES (${`+54911${Math.floor(10000000 + Math.random()*89999999)}`},'prospecto','whatsapp','Ana Prueba','ana@example.com') RETURNING id,phone`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES (${w.id},${c.id})`;
  const [o] = await db!`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval) VALUES (${w.id},'TEST','Curso Prueba','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
  const [t] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${c.id},'botpress','whatsapp','whatsapp',${suffix},${db!.json({botpress_conversation_id: suffix})}) RETURNING id`;
  const [v] = await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES (${c.id},'whatsapp',${t.id}) RETURNING id`;
  let promotion: { id: string; promotion_code: string } | undefined;
  let bonus: { id: string; code: string; display_name: string } | undefined;
  if (options.bonus) {
    [bonus] = await db!`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type)
      VALUES (${w.id},${`BONUS-${suffix.slice(0,8)}`},'Inglés 2','active','Continuación','free') RETURNING id,code,display_name`;
    [promotion] = await db!`INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
      VALUES (${w.id},${`promo-${suffix.slice(0,8)}`},${o.id},ARRAY['text']::text[],true) RETURNING id,promotion_code`;
    if (!promotion || !bonus) throw new Error('bonus fixture creation failed');
    await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
      VALUES (${promotion.id},${w.id},${bonus.id},1)`;
  }
  const [p] = await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
    idempotency_key,provider_session_id,plan_code,registration_email,registration_name,source_conversation_id)
    VALUES (${w.id},${c.id},${o.id},'360.00','USD',${options.bonus ? 'reserved' : 'pending'},'stripe',${environment},'payment',${suffix},${`cs_test_${suffix}`},
      'one_time','ana@example.com','Ana Prueba',${v.id}) RETURNING id`;
  if (bonus && promotion) {
    await db!`INSERT INTO payment_bonus_offerings(payment_id,promotion_id,offering_id,promotion_code_snapshot,
      offering_code_snapshot,offering_display_name_snapshot,position)
      VALUES (${p.id},${promotion.id},${bonus.id},${promotion.promotion_code},${bonus.code},${bonus.display_name},1)`;
    await db!`UPDATE payments SET status='creating_checkout' WHERE id=${p.id}`;
    await db!`UPDATE payments SET status='pending' WHERE id=${p.id}`;
  }
  let replayStripe: (()=>Promise<unknown>) | undefined;
  if(options.rawStripe) {
    const stripe=new Stripe('sk_test_dummy_key_never_used_for_network');const secret='whsec_test_secret_for_vitest';
    const payload=JSON.stringify({id:`evt_${suffix.replaceAll('-','')}`,object:'event',livemode:false,type:'checkout.session.completed',created:Math.floor(Date.now()/1000),
      data:{object:{object:'checkout.session',id:`cs_test_${suffix}`,mode:'payment',payment_status:'paid',amount_total:36000,currency:'usd',
        metadata:{payment_id:p.id,workspace_id:w.id,offering_id:o.id}}}});
    const signature=stripe.webhooks.generateTestHeaderString({payload,secret});
    replayStripe=()=>processStripeWebhook(payload,signature,{db:db!,stripe,webhookSecret:secret,expectedEnvironment:'test'});
    expect(await replayStripe()).toMatchObject({status:200,body:{outcome:'applied'}});
  } else {
    await db!`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}`;
    await db!`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES (${p.id},${w.id})`;
  }
  const [n] = await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${p.id} AND kind='payment_received'`;
  return { participantPhoneE164:c.phone as string,replayStripe,paymentId: p.id as string, notificationId:n.id as string, botpressId:suffix,
    workspaceSlug:suffix,workspaceId:w.id as string,conversationId:v.id as string,threadId:t.id as string,contactId:c.id as string,
    bonusCode: bonus?.code ?? null, bonusName: bonus?.display_name ?? null };
}
const eventFetch = (async () => new Response(JSON.stringify({event:{id:'event-confirmed'}}),{status:201})) as typeof fetch;
const deps = () => ({ db: db!, config, fetchImpl: eventFetch });
run('post-sale payment / central / Agent A pipeline', () => {
  async function own(f: Awaited<ReturnType<typeof fixture>>, owner: 'meta'|'botpress' = 'meta') {
    const scope={workspaceId:f.workspaceId,wabaId:'101',phoneNumberId:'202'};
    const participant = { phone: f.participantPhoneE164 };
    stubWhatsAppPilotFixture(scope, participant.phone, ['turn','message','enrollment','post_sale']);
    await new PostgresWhatsAppRouteStore(db!).create(scope,owner);
    await db!`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
      VALUES(${scope.workspaceId},${scope.wabaId},${scope.phoneNumberId},${participant.phone.slice(1)},${f.contactId},${f.threadId})`;
    return scope;
  }
  it.each([{created:true,partial:false},{created:false,partial:false},{created:false,partial:true}])(
    'delivers direct verified paid+bonus access with support open and without Botpress ID ($created / $partial)', async ({created,partial}) => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try {
      const f=await fixture('test',{bonus:true,rawStripe:true});await own(f);
      await db!`INSERT INTO contact_support_holds(workspace_id,contact_id,conversation_id,kind)
        VALUES (${f.workspaceId},${f.contactId},${f.conversationId},'access')`;
      await db!`UPDATE channel_threads SET metadata='{}'::jsonb WHERE id=${f.threadId}`;
      if(partial) await db!`UPDATE fulfillment_jobs SET max_attempts=1 WHERE payment_id=${f.paymentId}`;
      let centralRequests=0;
      const centralFetch=(async()=>{centralRequests++;return new Response(JSON.stringify({payment_id:f.paymentId,
        enrollment_id:'enrolled-direct',student_id:'student-direct',enrollment_status:created?'active':'already_enrolled',student_was_created:created,
        supports_partial_recovery:true,access:{login_email:'ana@example.com',welcome_sent:false},
        bonus_enrollments:[{offering_code:f.bonusCode,enrollment_status:partial?'failed':'active'}]}),{status:200});}) as typeof fetch;
      const workerDeps={sql:db!,fetchImpl:centralFetch,config:{enabled:true,baseUrl:'https://central.test',signingSecret:'synthetic-secret-long',
        environment:'test' as const,paidAfter:config.paidAfter,allowSandboxContacts:true}};
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      const messages:string[]=[];const event=vi.fn(eventFetch);
      const d={...deps(),fetchImpl:event,sender:async(input:{text:string;expectedWhatsAppRoute?:unknown})=>{
        expect(input.expectedWhatsAppRoute).toEqual({owner:'meta',revision:1});messages.push(input.text);
        return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'direct-access',deliveryId:null,reason:null};}};
      expect(await dispatchNotifications(f.paymentId,d)).toEqual({dispatched:1});
      expect(event).not.toHaveBeenCalled();expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('CURSO PRINCIPAL: Curso Prueba');
      expect(messages[0].includes(`CURSO BONIFICADO: ${f.bonusName}`)).toBe(!partial);
      expect(messages[0].includes(postSaleAccessTestConfig.initialPassword)).toBe(created);
      if(partial) expect(messages[0]).toContain(`El equipo está terminando de habilitar ${f.bonusName}`);
      if(!created) expect(messages[0]).toContain('usuario y contraseña de siempre');
      // Replaying the exact signed raw Stripe event cannot re-enroll or reserve another notice.
      expect(await f.replayStripe!()).toMatchObject({status:200,body:{outcome:'duplicate'}});
      expect(await db!`SELECT id FROM payment_events WHERE payment_id=${f.paymentId}`).toHaveLength(1);
      expect(await db!`SELECT id FROM fulfillment_jobs WHERE payment_id=${f.paymentId}`).toHaveLength(1);
      expect(await db!`SELECT payment_id FROM payment_bonus_offerings WHERE payment_id=${f.paymentId}`).toHaveLength(1);
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      expect(centralRequests).toBe(1);expect(await dispatchNotifications(f.paymentId,d)).toEqual({dispatched:0});
      const records=await db!`SELECT prepared_narrative FROM post_sale_notifications WHERE payment_id=${f.paymentId}`;
      expect(JSON.stringify(records)).not.toContain(postSaleAccessTestConfig.initialPassword);
    } finally {vi.unstubAllEnvs();}
  });
  it('holds Meta ownership with the direct flag off and never falls back to a Botpress event',async()=>{
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
    try {
      const f=await fixture();await own(f);
      const fetchImpl=vi.fn(eventFetch);const sender=vi.fn();
      expect(await dispatchNotifications(f.paymentId,{...deps(),fetchImpl,sender})).toEqual({dispatched:0});
      expect(fetchImpl).not.toHaveBeenCalled();expect(sender).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });
  it('persists safe direct narrative across held retries and excludes past access credentials from model history',async()=>{
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try {
      const f=await fixture();await own(f);
      await db!`INSERT INTO messages(conversation_id,contact_id,direction,content,metadata)
        VALUES(${f.conversationId},${f.contactId},'outbound',${`Access ${postSaleAccessTestConfig.initialPassword}`},
          ${db!.json({idempotency_key:'post-sale:old-payment:access_ready'})})`;
      const generateNarrative=vi.fn(async(claim: {history:Array<{content:string}>})=>{
        expect(claim.history).toEqual([]);return {narrative:{intro:'Recibimos tu pago. Estoy preparando tu acceso.',suggestion:''},usedFallback:false,events:[]};
      });
      let attempts=0;const texts:string[]=[];
      const d={...deps(),generateNarrative,sender:async(input:{text:string})=>{
        texts.push(input.text);attempts++;
        return {outcome:attempts===1?'rejected_by_policy' as const:'sent' as const,channel:'whatsapp' as const,
          providerMessageId:attempts===1?null:'prepared-sent',deliveryId:null,reason:attempts===1?'WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT':null};
      }};
      await dispatchNotifications(f.paymentId,d);
      expect((await db!`SELECT status FROM post_sale_notifications WHERE id=${f.notificationId}`)[0].status).toBe('pending');
      await db!`UPDATE post_sale_notifications SET available_at=now() WHERE id=${f.notificationId}`;
      await dispatchNotifications(f.paymentId,d);
      expect(generateNarrative).toHaveBeenCalledTimes(1);expect(texts).toHaveLength(2);expect(texts[0]).toBe(texts[1]);
    }finally{vi.unstubAllEnvs();}
  });
  it.each([true,false])('real managed sender retries only durable confirmed Graph refusal (%s)',async(confirmed)=>{
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','intercepted-meta');
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID','202');vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    try {
      const f=await fixture('test',{bonus:true});const scope=await own(f);
      await db!`UPDATE channel_threads SET metadata='{}'::jsonb WHERE id=${f.threadId}`;
      await db!`INSERT INTO contact_channel_permissions(contact_id,channel,consent_status) VALUES(${f.contactId},'whatsapp','granted')`;
      await captureWhatsAppWebhookBatch(f.workspaceSlug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
        {kind:'message',message_id:`wamid.${randomUUID()}`,status:'',occurred_at:new Date().toISOString(),payload:{message:{from:f.participantPhoneE164.slice(1),type:'text',text:{body:'Hola'}}}}],db!);
      // Window evidence only: Emma already answered it, so the contact has no pending inbound.
      await db!`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) SELECT id,'fixture','completed' FROM studyx_private.whatsapp_webhook_inbox WHERE phone_number_id=${scope.phoneNumberId} AND kind='message' ON CONFLICT DO NOTHING`;
      const central=vi.fn(async()=>Response.json({payment_id:f.paymentId,enrollment_id:'retry-enrollment',student_id:'retry-student',
        enrollment_status:'active',student_was_created:true,access:{login_email:'ana@example.com',welcome_sent:false},
        bonus_enrollments:[{offering_code:f.bonusCode,enrollment_status:'active'}]},{status:201}));
      const workerDeps={sql:db!,fetchImpl:central as typeof fetch,config:{enabled:true,baseUrl:'https://central.test',signingSecret:'synthetic-secret-long',environment:'test' as const,paidAfter:config.paidAfter,allowSandboxContacts:true}};
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      const request=vi.fn<typeof fetch>().mockImplementationOnce(async()=>{
        if(!confirmed) throw new Error('socket lost');return Response.json({error:{code:130429}},{status:429});
      }).mockImplementation(async()=>Response.json({messages:[{id:`wamid.post-sale-retried-${f.paymentId}`}]}));vi.stubGlobal('fetch',request);
      const deliveryDeps={...deps()};
      await dispatchNotifications(f.paymentId,deliveryDeps);
      const [first]=await db!`SELECT status,available_at,dispatch_attempts FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`;
      const key=`post-sale:${f.paymentId}:access_ready`;
      const [durable]=await db!`SELECT confirmed_refusal,retry_available_at,request_count FROM studyx_private.whatsapp_async_dispatches WHERE idempotency_key=${key}`;
      expect(request).toHaveBeenCalledTimes(1);expect(durable.confirmed_refusal).toBe(confirmed);
      expect(first.status).toBe(confirmed?'pending':'ambiguous');
      if(confirmed) {
        expect(first.available_at.getTime()).toBe(durable.retry_available_at.getTime());
        const [deadline]=await db!`SELECT n.available_at=d.retry_available_at AS exact_match FROM post_sale_notifications n
          JOIN studyx_private.whatsapp_async_dispatches d ON d.idempotency_key=${key}
          WHERE n.payment_id=${f.paymentId} AND n.kind='access_ready'`;
        expect(deadline.exact_match).toBe(true);
        expect(await dispatchNotifications(f.paymentId,deliveryDeps)).toEqual({dispatched:0});
        await db!`UPDATE studyx_private.whatsapp_async_dispatches SET retry_available_at=now()-interval '1 second' WHERE idempotency_key=${key}`;
        await db!`UPDATE post_sale_notifications SET available_at=now()-interval '1 second' WHERE payment_id=${f.paymentId} AND kind='access_ready'`;
        expect(await dispatchNotifications(f.paymentId,deliveryDeps)).toEqual({dispatched:1});
        expect(request).toHaveBeenCalledTimes(2);
        const requests=request.mock.calls.map(([,init])=>JSON.parse(String(init?.body)));
        expect(requests[0].text.body).toBe(requests[1].text.body);
        expect(requests[1].text.body).toContain(postSaleAccessTestConfig.initialPassword);
        expect((await db!`SELECT status FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`)[0].status).toBe('sent');
      } else {
        expect(await dispatchNotifications(f.paymentId,deliveryDeps)).toEqual({dispatched:0});
        expect(request).toHaveBeenCalledTimes(1);
      }
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      expect(central).toHaveBeenCalledTimes(1);
      expect(await db!`SELECT id FROM central_enrollments WHERE payment_id=${f.paymentId}`).toHaveLength(1);
      expect(await db!`SELECT offering_code FROM central_bonus_enrollment_items WHERE payment_id=${f.paymentId}`).toHaveLength(1);
    }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
  });
  it('holds an uncertain direct access delivery after enrollment without repeating Central or credentials',async()=>{
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try {
      const f=await fixture();await own(f);
      const central=vi.fn(async()=>new Response(JSON.stringify({payment_id:f.paymentId,enrollment_id:'failed-send-enrollment',student_id:'failed-send-student',
        enrollment_status:'active',student_was_created:true,access:{login_email:'ana@example.com',welcome_sent:false}}),{status:201}));
      const workerDeps={sql:db!,fetchImpl:central as typeof fetch,config:{enabled:true,baseUrl:'https://central.test',signingSecret:'synthetic-secret-long',environment:'test' as const,paidAfter:config.paidAfter,allowSandboxContacts:true}};
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      const sender=vi.fn(async()=>{throw new Error('connection lost after request');});
      await dispatchNotifications(f.paymentId,{...deps(),sender});
      await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},workerDeps);
      expect(await dispatchNotifications(f.paymentId,{...deps(),sender})).toEqual({dispatched:0});
      expect(sender).toHaveBeenCalledTimes(1);expect(central).toHaveBeenCalledTimes(1);
      expect((await db!`SELECT status FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`)[0].status).toBe('ambiguous');
      expect(await db!`SELECT id FROM central_enrollments WHERE payment_id=${f.paymentId}`).toHaveLength(1);
    }finally{vi.unstubAllEnvs();}
  });
  it('fences a stale Botpress dispatch token even after returning to the same owner and chat',async()=>{
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic';process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    const f=await fixture();const scope=await own(f,'botpress');
    const events:Array<{payload:{dispatch_token:string}}>=[];
    const fetchImpl=vi.fn(async(_url:unknown,input?:RequestInit)=>{events.push(JSON.parse(String(input?.body)));return eventFetch(_url as string,input);});
    await dispatchNotifications(f.paymentId,{...deps(),fetchImpl});
    const oldToken=events[0].payload.dispatch_token;
    expect(await claimNotification(f.notificationId,f.botpressId,deps())).toEqual({claimed:false});
    await new PostgresWhatsAppRouteStore(db!).changeOwner(scope,1,'meta');
    await new PostgresWhatsAppRouteStore(db!).changeOwner(scope,2,'botpress');
    await db!`UPDATE post_sale_notifications SET lease_until=now()-interval '1 second',available_at=now() WHERE id=${f.notificationId}`;
    await dispatchNotifications(f.paymentId,{...deps(),fetchImpl});
    const newToken=events[1].payload.dispatch_token;expect(newToken).not.toBe(oldToken);
    expect(await claimNotification(f.notificationId,f.botpressId,deps(),oldToken)).toEqual({claimed:false});
    expect(await claimNotification(f.notificationId,f.botpressId,deps(),newToken)).toMatchObject({claimed:true});
  });
  it('rejects a late Botpress claim and delivery after owner/revision changed',async()=>{
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic';process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try{
      const f=await fixture();const scope=await own(f,'botpress');
      await dispatchNotifications(f.paymentId,deps());
      const [dispatch]=await db!`SELECT claim_token FROM post_sale_notifications WHERE id=${f.notificationId}`;
      const claim=await claimNotification(f.notificationId,f.botpressId,deps(),dispatch.claim_token);if(!claim.claimed) throw new Error('claim');
      await new PostgresWhatsAppRouteStore(db!).changeOwner(scope,1,'meta');
      expect(await claimNotification(f.notificationId,f.botpressId,deps())).toEqual({claimed:false});
      const sender=vi.fn();
      expect(await deliverNotification(f.notificationId,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
        narrative:{intro:'Recibimos tu pago.',suggestion:''}},{...deps(),sender})).toEqual({outcome:'not_authorized'});
      expect(sender).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });
  it('dispatches access-delayed for a partial bonus despite an active paid enrollment', async () => {
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic'; process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    const f=await fixture('test',{bonus:true});
    await db!`UPDATE fulfillment_jobs SET max_attempts=1 WHERE payment_id=${f.paymentId}`;
    const fetchImpl=(async () => new Response(JSON.stringify({payment_id:f.paymentId,enrollment_id:'partial-paid',
      student_id:'existing-student',enrollment_status:'already_enrolled',student_was_created:false,
      access:{login_email:'ana@example.com',welcome_sent:false},supports_partial_recovery:true,
      bonus_enrollments:[{offering_code:f.bonusCode,enrollment_status:'failed'}]}),{status:200})) as typeof fetch;
    expect(await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},{sql:db!,fetchImpl,
      config:{enabled:true,baseUrl:'https://central.test',signingSecret:'secret-synthetic-123456',
        environment:'test',paidAfter:config.paidAfter,allowSandboxContacts:true}})).toMatchObject({dead_lettered:1});
    expect(await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`).toHaveLength(0);
    expect(await loadLatestPaymentVerificationV1({workspace_slug:f.workspaceSlug,contact_id:f.contactId},db!))
      .toMatchObject({status:'paid',fulfillment:null});
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:1});
    const [delayed]=await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_delayed'`;
    const claim=await claimNotification(delayed.id,f.botpressId,deps());
    expect(claim).toMatchObject({claimed:true,kind:'access_delayed'});
    if (!claim.claimed) throw new Error('delay claim');
    const messages:string[]=[];
    expect(await deliverNotification(delayed.id,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{intro:'Recibimos tu pago. Estamos revisando el alta de tus cursos.',suggestion:''}},
    {...deps(),sender:async (input:{text:string})=>{messages.push(input.text);return {
      outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'delay-sent',deliveryId:null,reason:null,
    };}})).toEqual({outcome:'sent'});
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('CURSOS HABILITADOS\n📚 CURSO PRINCIPAL: Curso Prueba');
    expect(messages[0]).not.toContain('🎁 CURSO BONIFICADO:');
    expect(messages[0]).toContain(`El equipo está terminando de habilitar ${f.bonusName}; te avisamos por acá.`);
    expect(messages[0]).toContain('📌 Ingresa con tu usuario y contraseña de siempre: ana@example.com');
    expect(await db!`SELECT payment_id FROM bonus_fulfillment_cases WHERE payment_id=${f.paymentId}`).toHaveLength(1);
    // Recovery reserves a distinct final notice; the partial cannot consume it.
    await db!`INSERT INTO central_bonus_enrollment_items(central_enrollment_id,payment_id,offering_code,enrollment_status,position)
      SELECT id,payment_id,${f.bonusCode},'active',1 FROM central_enrollments WHERE payment_id=${f.paymentId}`;
    const [ready] = await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`;
    expect(ready).toBeDefined();
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:1});
    const recovered = await claimNotification(ready.id,f.botpressId,deps());
    if (!recovered.claimed) throw new Error('recovery claim');
    expect(recovered).toMatchObject({delivery_mode:'access_template',history:[]});
    const recoveryInput={claim_token:recovered.claim_token,botpress_conversation_id:f.botpressId};
    const sender=async(input:{text:string})=>{messages.push(input.text); return {
      outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'recovered-sent',deliveryId:null,reason:null,
    };};
    const results=await Promise.all([deliverNotification(ready.id,recoveryInput,{...deps(),sender}),
      deliverNotification(ready.id,recoveryInput,{...deps(),sender})]);
    expect(results.filter(r=>r.outcome==='sent')).toHaveLength(1);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain(`🎁 CURSO BONIFICADO: ${f.bonusName}`);
    expect(messages[1]).not.toContain('El equipo está terminando');
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:0});
    expect(await db!`SELECT id FROM bonus_fulfillment_cases WHERE payment_id=${f.paymentId}`).toHaveLength(1);

  });
  it('does not dispatch another environment; concurrent events have one claimant and one send', async () => {
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic'; process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    const live=await fixture('live');
    expect(await dispatchNotifications(live.paymentId,deps())).toEqual({dispatched:0});
    const f=await fixture();
    const results=await Promise.all([dispatchNotifications(f.paymentId,deps()),dispatchNotifications(f.paymentId,deps())]);
    expect(results.reduce((n,x)=>n+x.dispatched,0)).toBe(1);
    expect(await claimNotification(f.notificationId,'wrong-conversation',deps())).toEqual({claimed:false});
    const claims=await Promise.all([claimNotification(f.notificationId,f.botpressId,deps()),claimNotification(f.notificationId,f.botpressId,deps())]);
    expect(claims.filter(x=>x.claimed)).toHaveLength(1);
    const claimed=claims.find(x=>x.claimed)!; if(!claimed.claimed) throw new Error('claim');
    let sends=0;
    const deliveryDeps={...deps(),sender:async()=>{ sends++; return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'sent',deliveryId:null,reason:null}; }};
    const input={claim_token:claimed.claim_token,botpress_conversation_id:f.botpressId,narrative:{intro:'Recibimos tu pago, estamos preparando tu acceso.',suggestion:''}};
    const sent=await Promise.all([deliverNotification(f.notificationId,input,deliveryDeps),deliverNotification(f.notificationId,input,deliveryDeps)]);
    expect(sends).toBe(1); expect(sent.some(x=>x.outcome==='sent')).toBe(true);
    await db!`UPDATE payments SET status='paid' WHERE id=${f.paymentId}`;
    expect(await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${f.paymentId}`).toHaveLength(1);
  });
  it('coalesces immediate payment and enrollment into one access message', async () => {
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic'; process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    const f=await fixture();
    const messages:string[]=[];
    const auditRedactions:Array<readonly string[]|undefined>=[];
    const deliveryDeps={...deps(),sender:async(input:{text:string;auditRedactions?:readonly string[]})=>{
      messages.push(input.text);
      auditRedactions.push(input.auditRedactions);
      return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:`sent-${messages.length}`,deliveryId:null,reason:null};
    }};
    const centralFetch=(async (_url:unknown,init?:RequestInit)=>{
      const body=JSON.parse(String(init?.body));
      expect(body.student.email).toBe('ana@example.com'); expect(body.environment).toBe('test');
      return new Response(JSON.stringify({payment_id:f.paymentId,enrollment_id:'enr-test',student_id:'stu-test',enrollment_status:'active',student_was_created:true,
        access:{login_email:'ana@example.com',welcome_sent:false}}),{status:201});
    }) as typeof fetch;
    const workerConfig={enabled:true as const,baseUrl:'https://central.test',signingSecret:'secret-synthetic-123456',environment:'test' as const,paidAfter:config.paidAfter,allowSandboxContacts:true};
    expect(await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},{sql:db!,config:workerConfig,fetchImpl:centralFetch})).toMatchObject({completed:1});
    const [ready]=await db!`SELECT id,status FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`;
    expect(ready.status).toBe('pending');
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:1});
    const claim=await claimNotification(ready.id,f.botpressId,deps()); if(!claim.claimed) throw new Error('ready claim');
    expect(await deliverNotification(ready.id,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      },deliveryDeps)).toEqual({outcome:'sent'});

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(postSaleAccessTestConfig.campusUrl);
    expect(messages[0]).toContain('📌 USUARIO: ana@example.com\n\n📌 CONTRASEÑA: Efixture.123');
    expect(messages[0]).toContain('ADMINISTRACIÓN: admin@example.test');
    expect(auditRedactions).toEqual([[postSaleAccessTestConfig.initialPassword]]);
    const audits=await db!`SELECT payload FROM audit_log WHERE entity_id=${ready.id}::uuid`;
    expect(JSON.stringify(audits)).not.toContain(postSaleAccessTestConfig.initialPassword);
    expect(JSON.stringify(audits)).toContain('[REDACTED]');

    expect(await db!`SELECT kind,status FROM post_sale_notifications WHERE payment_id=${f.paymentId} ORDER BY kind`).toEqual([
      {kind:'access_ready',status:'sent'},
      {kind:'payment_received',status:'cancelled'},
    ]);
    expect(await db!`SELECT id FROM central_enrollments WHERE payment_id=${f.paymentId}`).toHaveLength(1);

    expect(await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},{sql:db!,config:workerConfig,fetchImpl:centralFetch})).toMatchObject({claimed:0,completed:0});
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:0});
    expect(messages).toHaveLength(1);
    expect(await db!`SELECT id FROM central_enrollments WHERE payment_id=${f.paymentId}`).toHaveLength(1);
  });
  it('announces a bonus only after the complete Central v2 result and sends no invoice', async () => {
    process.env.BOTPRESS_MANAGED_EGRESS_TOKEN='synthetic'; process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID='bot-test';
    const f=await fixture('test',{bonus:true});
    const messages:string[]=[];
    const centralFetch=(async (_url:unknown,init?:RequestInit)=>{
      const request=JSON.parse(String(init?.body));
      expect(request).toMatchObject({schema_version:2,bonus_offerings:[{code:f.bonusCode}]});
      return new Response(JSON.stringify({payment_id:f.paymentId,enrollment_id:'enr-v2',student_id:'stu-v2',
        enrollment_status:'active',student_was_created:true,access:{login_email:'ana@example.com',welcome_sent:true},
        bonus_enrollments:[{offering_code:f.bonusCode,enrollment_status:'active'}]}),{status:201});
    }) as typeof fetch;
    const workerConfig={enabled:true as const,baseUrl:'https://central.test',signingSecret:'secret-synthetic-123456',
      environment:'test' as const,paidAfter:config.paidAfter,allowSandboxContacts:true};
    expect(await runEnrollmentWorker({scoped:true,payment_id:f.paymentId,limit:1},
      {sql:db!,config:workerConfig,fetchImpl:centralFetch,bonusConfig:{enabled:false,fulfillmentPaused:false}}))
      .toMatchObject({completed:1});
    const [ready]=await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${f.paymentId} AND kind='access_ready'`;
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:1});
    const claim=await claimNotification(ready.id,f.botpressId,deps()); if(!claim.claimed) throw new Error('ready claim');
    expect(await deliverNotification(ready.id,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      },
      {...deps(),sender:async(input:{text:string})=>{messages.push(input.text); return {outcome:'sent' as const,
        channel:'whatsapp' as const,providerMessageId:'sent-v2',deliveryId:null,reason:null};}})).toEqual({outcome:'sent'});
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('📚 CURSO PRINCIPAL: Curso Prueba');
    expect(messages[0]).toContain(`🎁 CURSO BONIFICADO: ${f.bonusName}`);
    expect(messages[0]).not.toMatch(/invoice|comprobante/iu);
  });
  it('reuses the same claim after invalid model prose and sends the safe fallback once', async () => {
    const f=await fixture(); await dispatchNotifications(f.paymentId,deps());
    const claim=await claimNotification(f.notificationId,f.botpressId,deps()); if(!claim.claimed) throw new Error('claim');
    let sends=0;
    const deliveryDeps={...deps(),sender:async()=>{ sends++; return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'sent-safe',deliveryId:null,reason:null}; }};
    expect(await deliverNotification(f.notificationId,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{intro:'Tu contraseña es ClaveInventada99',suggestion:''}},deliveryDeps))
      .toEqual({outcome:'invalid_content',reason:'POST_SALE_UNAUTHORIZED_PROSE'});
    expect(await deliverNotification(f.notificationId,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{intro:'El curso sale USD 47.',suggestion:''}},deliveryDeps))
      .toEqual({outcome:'invalid_content',reason:'POST_SALE_EGRESS_INVALID'});
    expect(await deliverNotification(f.notificationId,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{intro:'Recibimos tu pago. Estoy preparando tu acceso.',suggestion:''}},deliveryDeps))
      .toEqual({outcome:'sent'});
    expect(sends).toBe(1);
  });
  it('releases failed generation but holds ambiguous delivery without resending', async () => {
    const f=await fixture(); await dispatchNotifications(f.paymentId,deps());
    const first=await claimNotification(f.notificationId,f.botpressId,deps()); if(!first.claimed) throw new Error('claim');
    await releaseNotification(f.notificationId,first.claim_token,deps());
    await db!`UPDATE post_sale_notifications SET available_at=now() WHERE id=${f.notificationId}`;
    await dispatchNotifications(f.paymentId,deps());
    const claim=await claimNotification(f.notificationId,f.botpressId,deps()); if(!claim.claimed) throw new Error('claim');
    expect(await deliverNotification(f.notificationId,{claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,narrative:{intro:'Recibimos tu pago.',suggestion:''}},
      {...deps(),sender:async()=>{throw new Error('connection lost');}})).toEqual({outcome:'ambiguous'});
    expect(await dispatchNotifications(f.paymentId,deps())).toEqual({dispatched:0});
  });
});
