import { loadPaymentContactRequirementsV1 } from '@/lib/repositories/call-intake-readiness.repository';
import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';
import { POST as requestMaterial } from '@/app/retell/tools/enviar-material/route';
import { openPublicStabilizationFixture } from '../helpers/whatsapp-pilot-fixture';
import { NextRequest } from 'next/server';
import { GET as dispatchBonusCron } from '@/app/api/cron/whatsapp-commercial-followups/route';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import { sendChatFollowups } from '@/features/conversation/application/send-chat-followups';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { buildAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { MetaAppointmentTemplateChannel } from '@/features/messaging/adapters/meta-appointment-template.channel';
import { CallEventSchema } from '@/lib/contracts/call-event';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { PostgresRetellOrchestrationStore } from '@/features/calls/adapters/postgres-retell-orchestration-store';
import { PostgresCallAppointmentReminders, loadWhatsAppAppointmentDeadline, findLiveCallAppointment, consumeCallAppointment } from '@/features/calls/adapters/postgres-call-appointments';
import { sendCallAppointmentReminders } from '@/features/calls/application/send-call-appointment-reminders';
import type { TerminalCallForFollowup } from '@/features/calls/ports/post-call-followup-store';
import { commitCommercialActionV1, claimCommercialFollowupV1, scheduleCommercialFollowupRetryV1, dispatchDueCommercialFollowupsV1 } from '@/features/promotions/application/commercial-followup-service';
import { APPOINTMENT_TEMPLATE_TEXT } from '@/features/calls/domain/call-appointments';

// Quiet hours depend on the wall clock; these flows are not about them (covered in unit and followup suites).
const quiet = vi.hoisted(() => ({ real: false }));
vi.mock('@/shared/conversation/contact-quiet-hours', async (original) => {
  const actual = await original<typeof import('@/shared/conversation/contact-quiet-hours')>();
  return { ...actual, quietHoursDecisionV1: (input: Parameters<typeof actual.quietHoursDecisionV1>[0]) =>
    quiet.real ? actual.quietHoursDecisionV1(input) : { allowed: true as const } };
});
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('owned direct WhatsApp scheduled followups',()=>{
  let db:ReturnType<typeof openLocalTestDatabase>;
  const slug=`direct-followups-${randomUUID()}`;
  let workspaceId:string;
  beforeAll(async()=>{db=openLocalTestDatabase();vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');vi.stubEnv('BOTPRESS_API_TOKEN','');vi.stubEnv('BOTPRESS_BOT_ID','');
    const [w]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Studyx') RETURNING id`;workspaceId=w.id;});
  afterEach(async()=>{quiet.real=false;await db`UPDATE agent_a_chat_followups SET state='cancelled' WHERE workspace_id=${workspaceId}::uuid AND state='scheduled'`;});
  afterAll(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();await db?.end();await sql.end();});
  /** Emma has answered: the contact's batches are terminal, so system writers may send again. */
  const completeTurn=(contactId:string)=>db`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${contactId}::uuid AND state IN ('waiting','claimed')`;
  async function fixture(){
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const scope={workspaceId,wabaId:String(randomInt(1e6,1e7)),phoneNumberId:String(randomInt(1e6,1e7))};
    await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
    const sender=`1512${randomInt(1e8,1e9)}`,id=`wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','media','payment','followup','projection']);
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[
      {kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from:sender,type:'text',text:{body:'Retomamos por chat'}}}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    const turn=await ingestDirectWhatsAppCapture(capture.id,scope,1);
    const [c]=await db`SELECT contact_id,channel_thread_id FROM conversations WHERE id=${turn.conversationId}::uuid`;
    await completeTurn(c.contact_id);
    const [job]=await db`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at)
      VALUES(${workspaceId}::uuid,${c.contact_id}::uuid,${turn.conversationId}::uuid,${c.channel_thread_id}::uuid,'scheduled',now()-interval '1 second','Retomar el curso',now()) RETURNING id`;
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fixture');vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID',scope.wabaId);
    return {scope,sender,turn,job,contactId:c.contact_id};
  }
  async function voiceFixture() {
    const f=await fixture(),callId=randomUUID();
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,${'course-'+callId},'Curso de prueba','course','active','Curso de prueba','fixed',360,'USD','one_time')`;
    const course='course-'+callId;
    await seedWrittenCallIntakeV1({ keep_existing_conversation: true, phone: '+' + f.sender, nombre: 'Sol', apellido: 'Prueba', correo: 'sol@example.test' }, db);
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan)
      VALUES(${workspaceId}::uuid,${f.turn.conversationId}::uuid,${f.contactId}::uuid,${course},'one_time')`;
    const context={call_id:callId,nombre_lead:'Sol',curso_interes:course,pais:'',email_lead:'sol@example.test',resumen_whatsapp:'Seguimiento por chat',prompt_version:'fixture'};
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,workspace_id,provider,provider_call_id,request_idempotency_key,status,analysis_status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,completed_at)
      VALUES(${callId}::uuid,${f.turn.turnId}::uuid,${f.contactId}::uuid,${f.turn.conversationId}::uuid,${workspaceId}::uuid,'retell',${'retell:'+callId},${'call:'+callId},'completed','completed',
      ${f.turn.turnId}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'fixture',now()-interval '1 minute')`;
    const call:TerminalCallForFollowup={call_id:callId,contact_id:f.contactId,conversation_id:f.turn.conversationId,workspace_id:workspaceId,provider:'retell',channel:'whatsapp',status:'completed',result:null,analysis_status:'completed',prompt_version:'fixture',disconnection_reason:null,provider_disconnection_reason:null};
    return {...f,callId,call,course};
  }
  it.each(['accepted','refused','model_failure','invalid_draft'])('uses shared Meta promotion generation/fallback/retry (%s), denying late Botpress consumers',async mode=>{
    const refused=mode==='refused';
    const f=await voiceFixture();vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');
    const bonusCode='bonus-'+randomUUID();
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,${bonusCode},'Complemento de prueba','course','active','Complemento de prueba','fixed',360,'USD','one_time')`;
    const [outbound]=await db`INSERT INTO messages(conversation_id,contact_id,direction,content,in_reply_to)
      VALUES(${f.turn.conversationId}::uuid,${f.contactId}::uuid,'outbound','Reviso una alternativa.',${f.turn.turnId}::uuid) RETURNING id`;
    const committed=await db.begin(tx=>commitCommercialActionV1(tx,{workspace_id:workspaceId,contact_id:f.contactId,conversation_id:f.turn.conversationId,
      paid_offering_code:f.course,source_turn_id:f.turn.turnId,source_outbound_message_id:outbound.id,now:new Date(Date.now()-120000),
      action:{type:'request_promotion_review',reason:'persistent_price_objection',bonus_offering_code:bonusCode}}));
    expect(committed.followup).toBeTruthy();const id=committed.followup!.id;
    expect(await claimCommercialFollowupV1(id,f.sender,'late-botpress-event',{db})).toEqual({claimed:false});
    vi.stubEnv('AGENT_A_ADVISOR_NAME','Emma');vi.stubEnv('DEEPSEEK_API_KEY','fixture');
    const narrative={kind:'promotion_review',value_angle:'progression',cta:'advance',treatment:'tu'};
    let providerAttempts=0;
    const fetcher=vi.fn<typeof fetch>(async url=> {
      if(String(url).startsWith('https://api.deepseek.com/')) {
        if(mode==='model_failure') throw new Error('provider timeout');
        return Response.json({output_text:JSON.stringify(mode==='invalid_draft'?{kind:'price_objection_checkin',message:'Un borrador para otro tipo de turno.'}:narrative)});
      }
      providerAttempts++;
      return refused && providerAttempts===1 ? Response.json({error:{code:131056}},{status:429}) : Response.json({messages:[{id:'wamid.'+randomUUID()}]});
    });vi.stubGlobal('fetch',fetcher);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
    await dispatchDueCommercialFollowupsV1({lookahead_seconds:0},{db});expect(fetcher).not.toHaveBeenCalled();
    const [held]=await db`SELECT status FROM course_bonus_followups WHERE id=${id}::uuid`;expect(held.status).toBe('pending');
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const dispatched=await dispatchDueCommercialFollowupsV1({lookahead_seconds:0},{db});
    if(refused) {
      const [pending]=await db`SELECT status,whatsapp_narrative FROM course_bonus_followups WHERE id=${id}::uuid`;
      expect(pending).toMatchObject({status:'pending',whatsapp_narrative:narrative});
      await db`UPDATE course_bonus_followups SET due_at=now()-interval '1 second' WHERE id=${id}::uuid`;
      await db`UPDATE studyx_private.whatsapp_async_dispatches SET retry_available_at=now()-interval '1 second' WHERE contact_id=${f.contactId}::uuid`;
      await db`UPDATE outbound_deliveries SET next_attempt_at=now()-interval '1 second' WHERE contact_id=${f.contactId}::uuid`;
      expect(await scheduleCommercialFollowupRetryV1(id,0,{db,fetchImpl:fetcher})).toMatchObject({scheduled:true});
    } else expect(dispatched.scheduled).toBeGreaterThanOrEqual(1);
    const [finished]=await db`SELECT status FROM course_bonus_followups WHERE id=${id}::uuid`;expect(finished.status).toBe('sent');
    await scheduleCommercialFollowupRetryV1(id,0,{db,fetchImpl:fetcher});
    expect(fetcher).toHaveBeenCalledTimes(refused?3:2);
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).to).toBe(f.sender);
  });
  it.each([false,true])('cron leaves history and Botpress untouched on replay, public=%s', async publicLine => {
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true');
    vi.stubEnv('CRON_SECRET', 'fixture-cron-selector');
    vi.stubEnv('AGENT_A_ADVISOR_NAME', 'Emma');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    const fixtureFollowupIds:string[]=[];
    const previousManagedToken=process.env.BOTPRESS_MANAGED_EGRESS_TOKEN;
    const previousManagedBotId=process.env.BOTPRESS_MANAGED_EGRESS_BOT_ID;
    // Complete synthetic credentials make accidental legacy scheduling observable.
    vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN', 'fixture-managed-token');
    vi.stubEnv('BOTPRESS_MANAGED_EGRESS_BOT_ID', randomUUID());
    try {
    const main = await voiceFixture();
    const mainPolicy = process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON!;
    async function review(f: Awaited<ReturnType<typeof voiceFixture>>) {
      const bonusCode = 'bonus-'+randomUUID();
      await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${workspaceId}::uuid,${bonusCode},'Complemento de prueba','course','active','Complemento de prueba','fixed',360,'USD','one_time')`;
      const [outbound] = await db`INSERT INTO messages(conversation_id,contact_id,direction,content,in_reply_to)
        VALUES(${f.turn.conversationId}::uuid,${f.contactId}::uuid,'outbound','Reviso una alternativa.',${f.turn.turnId}::uuid) RETURNING id`;
      const result = await db.begin(tx=>commitCommercialActionV1(tx,{workspace_id:workspaceId,contact_id:f.contactId,conversation_id:f.turn.conversationId,
        paid_offering_code:f.course,source_turn_id:f.turn.turnId,source_outbound_message_id:outbound.id,now:new Date(Date.now()-120000),
        action:{type:'request_promotion_review',reason:'persistent_price_objection',bonus_offering_code:bonusCode}}));
      expect(result.followup).toBeTruthy();
      fixtureFollowupIds.push(result.followup!.id);
      return result.followup!.id;
    }
    const mainId = await review(main);
    const foreign = await voiceFixture();
    expect(foreign.scope).not.toEqual(main.scope);
    expect(foreign.sender).not.toBe(main.sender);
    expect(await new PostgresWhatsAppRouteStore(db).changeOwner(foreign.scope,1,'botpress')).toMatchObject({owner:'botpress',revision:2});
    await db`UPDATE channel_threads SET metadata=metadata||${db.json({botpress_conversation_id:'fixture-botpress-'+randomUUID()})}
      WHERE id=(SELECT channel_thread_id FROM conversations WHERE id=${foreign.turn.conversationId}::uuid)`;
    const foreignId = await review(foreign);
    // These two synthetic overdue jobs are first even in a reused disposable DB.
    await db`UPDATE course_bonus_followups SET due_at=now()-interval '1 day' WHERE id IN (${mainId}::uuid,${foreignId}::uuid)`;
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', mainPolicy);
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...main.scope,participantPhoneE164:'+'+main.sender,enabledAt:new Date(Date.now()-60000).toISOString(),blocks:['post_turn']}));
    if(publicLine) openPublicStabilizationFixture();
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', main.scope.wabaId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', main.scope.phoneNumberId);
    const [historical]=await db`INSERT INTO course_bonus_followups(offer_id,kind,due_at,status,idempotency_key,created_at,whatsapp_route)
      SELECT offer_id,'price_objection_checkin',now()-interval '1 day','pending',${'historical-'+randomUUID()},now()-interval '1 day',whatsapp_route FROM course_bonus_followups WHERE id=${mainId}::uuid RETURNING id`;
    fixtureFollowupIds.push(String(historical.id));
    const [before] = await db`SELECT to_jsonb(f) AS snapshot FROM course_bonus_followups f WHERE id=${foreignId}::uuid`;
    expect(before.snapshot).toMatchObject({status:'pending',attempt_count:0,schedule_attempt_count:0,claim_token:null,lease_until:null,provider_event_id:null,whatsapp_route:{owner:'botpress',revision:2}});
    const [due] = await db`SELECT count(*)::int AS count FROM course_bonus_followups WHERE id IN (${mainId}::uuid,${foreignId}::uuid) AND due_at<=now()`;
    expect(due.count).toBe(2);
    const narrative={kind:'promotion_review',value_angle:'progression',cta:'advance',treatment:'tu'};
    const foreignRequests:string[]=[];
    let graphSends=0;
    const fetcher=vi.fn<typeof fetch>(async (url,init)=>{
      const target=new URL(String(url));
      if(target.origin==='https://api.deepseek.com') return Response.json({output_text:JSON.stringify(narrative)});
      if(target.origin==='https://graph.facebook.com' && target.pathname.endsWith('/'+main.scope.phoneNumberId+'/messages')) {
        const payload=JSON.parse(String(init?.body));
        expect(payload.to).toBe(main.sender);
        graphSends++;
        return Response.json({messages:[{id:'wamid.'+randomUUID()}]});
      }
      foreignRequests.push(target.origin+target.pathname);
      throw new Error('UNEXPECTED_FOREIGN_PROVIDER_REQUEST');
    });
    vi.stubGlobal('fetch',fetcher);
    for(let replay=0;replay<2;replay++) {
      const response=await dispatchBonusCron(new NextRequest('http://localhost/api/cron/course-bonus-followups',{
        headers:{authorization:'Bearer fixture-cron-selector'},
      }));
      expect(response.status).toBe(200);
      const [after]=await db`SELECT to_jsonb(f) AS snapshot FROM course_bonus_followups f WHERE id=${foreignId}::uuid`;
      expect(after.snapshot).toEqual(before.snapshot);
      expect((await db`SELECT status,attempt_count,schedule_attempt_count FROM course_bonus_followups WHERE id=${historical.id}::uuid`)[0]).toMatchObject({status:'pending',attempt_count:0,schedule_attempt_count:0});
      const [sent]=await db`SELECT status FROM course_bonus_followups WHERE id=${mainId}::uuid`;
      expect(sent.status).toBe('sent');
      expect(graphSends).toBe(1);
      expect(foreignRequests).toEqual([]);
    }
    } finally {
      // Only this test's synthetic rows: retain the evidence, stop later global sweeps.
      try {
        if(fixtureFollowupIds.length) await db`UPDATE course_bonus_followups SET status='cancelled'
          WHERE id=ANY(${fixtureFollowupIds}::uuid[]) AND status='pending'`;
      } finally {
      vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED','false');
      vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN', previousManagedToken);
      vi.stubEnv('BOTPRESS_MANAGED_EGRESS_BOT_ID', previousManagedBotId);
      }
    }
  });
  it('records late authentic result and revocation after owner change, without applying optional selection',async()=>{
    const f=await voiceFixture();await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope,1,'botpress');
    const store=new PostgresRetellOrchestrationStore(db,{callEvents:new PostgresCallStore(db)});
    const event=CallEventSchema.parse({schema_version:1,event_id:'retell:tool:call_analyzed:'+f.callId,call_id:f.callId,event_type:'analyzed',sequence:3,
      occurred_at:new Date().toISOString(),provider:'retell',payload:{event_type:'analyzed',analysis:{result:'no_contactar',pidio_no_contactar:true,enviar_resumen_whatsapp:true}}});
    expect(await store.recordAnalyzedResult({workspaceSlug:slug,callId:f.callId,contactId:f.contactId,conversationId:f.turn.conversationId,event,course:'invalid-optional-course'})).toMatchObject({recorded:true});
    const [stored]=await db`SELECT result FROM call_sessions WHERE id=${f.callId}::uuid`;expect(stored.result).toBe('no_contactar');
    expect(await new PostgresPostCallFollowupStore(db).revalidateFollowup({call_id:f.callId,trace_id:randomUUID()})).toEqual({do_not_contact:true});
    const [permission]=await db`SELECT consent_status FROM contact_channel_permissions WHERE contact_id=${f.contactId}::uuid AND channel='whatsapp'`;expect(permission.consent_status).toBe('revoked');
  });
  it('records each tool retry and ties it to one authorized PDF send on the original chat', async () => {
    const f = await voiceFixture();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ messages: [{ id: 'wamid.' + randomUUID() }] }));
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('STUDYX_PUBLIC_ASSET_BASE_URL', 'https://assets.example.test');
    vi.stubEnv('RETELL_TOOLS_SECRET', 'retell-test');
    vi.stubEnv('VOICE_PROVIDER', 'xendra');
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,'masoterapia','Masoterapia','course','active','Curso de prueba','fixed',360,'USD','one_time')`;
    const invoke = () => requestMaterial(new Request('https://fixture.test/retell/tools/enviar-material', {
      method: 'POST', headers: { 'x-studyx-tools-secret': 'retell-test' },
      body: JSON.stringify({ name: 'enviar_material', args: { tipo: 'temario', curso: 'masoterapia' },
        call: { call_id: 'retell:' + f.callId, metadata: { internal_call_id: f.callId } } }),
    }));
    for (let attempt = 0; attempt < 2; attempt++) expect(await (await invoke()).json()).toMatchObject({ ok: true, enviado: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      to: f.sender, text: { body: expect.stringContaining('/programas/masoterapia.pdf') },
    });
    const rows = await db`SELECT * FROM studyx_private.retell_tool_requests WHERE call_id=${f.callId}::uuid`;
    expect(rows).toHaveLength(2);
    expect(rows[0].delivery_id).toBeTruthy();
    expect(rows[1]).toMatchObject({ workspace_id: workspaceId, delivery_id: rows[0].delivery_id,
      accepted: true, material_type: 'temario', send_state: 'submitted' });
    await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope, 1, 'botpress');
    expect(await (await invoke()).json()).toMatchObject({ ok: false, error: { code: 'WHATSAPP_SCHEDULE_OWNER_CHANGED' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reconfirms a written identity change on the same Meta thread without replacing the original conversation', async () => {
    const f = await voiceFixture();
    const [before] = await db`SELECT channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid`;
    await seedWrittenCallIntakeV1({ keep_existing_conversation: true, phone: '+' + f.sender,
      nombre: 'Sol', apellido: 'Prueba', correo: 'sol.confirmed@example.test' }, db);
    expect(await db`SELECT email FROM contacts WHERE id=${f.contactId}::uuid`)
      .toEqual([{ email: 'sol.confirmed@example.test' }]);
    expect(await db`SELECT status,channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid`)
      .toEqual([{ status: 'open', channel_thread_id: before.channel_thread_id }]);
    expect(await loadPaymentContactRequirementsV1(f.contactId, db)).toEqual([]);
    const question = await db`SELECT id FROM messages WHERE conversation_id=${f.turn.conversationId}::uuid
      AND direction='outbound' AND content LIKE 'Confirmas reemplazarlo por %'`;
    expect(question).toHaveLength(1);
  });

  it('sends requested material and payment link from B to canonical chat, never its alternate call number',async()=>{
    const f=await voiceFixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    await db`UPDATE call_sessions SET destination_phone_e164='+5491112345678' WHERE id=${f.callId}::uuid`;
    await db`INSERT INTO knowledge_sources(workspace_id,source_type,title,content,metadata) VALUES(${workspaceId}::uuid,'process',${f.callId},'Aquí tienes el material que pediste.',${db.json({material_type:'temario',course_code:f.course})})`;
    const store=new PostgresRetellOrchestrationStore(db,{sendOutbound:createManagedOutboundSender(db),paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/test-followup'}});
    const common={workspaceSlug:slug,callId:f.callId,contactId:f.contactId,conversationId:f.turn.conversationId,course:f.course};
    expect(await store.sendMaterial({...common,type:'temario'})).toMatchObject({sent:true,channel:'whatsapp'});
    expect(await store.requestAgentAPaymentLink({...common,paymentPlan:'one_time'})).toMatchObject({sent:true,channel:'whatsapp'});
    expect(await store.requestAgentAPaymentLink({...common,paymentPlan:'one_time'})).toMatchObject({sent:true,channel:'whatsapp'});
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.every(([,request])=>JSON.parse(String(request?.body)).to===f.sender)).toBe(true);
  });
  it.each([true,false])('requires explicit per-call summary commitment (%s) without inventing a verified pack',async promised=>{
    const f=await voiceFixture();
    await db`INSERT INTO call_events(call_id,provider,event_id,event_type,sequence,occurred_at,payload,payload_hash)
      VALUES(${f.callId}::uuid,'retell',${randomUUID()},'analyzed',3,now(),${db.json({event_type:'analyzed',analysis:{result:'seguimiento_agendado',enviar_resumen_whatsapp:promised,notas:'Hablamos de Curso de prueba'}})},decode(repeat('00',32),'hex'))`;
    const context=await new PostgresPostCallFollowupStore(db).loadNarrativeContext(f.call);
    if(promised) expect(context.course_recap).toMatchObject({commitment:'send_whatsapp_summary',verified_package:null});
    else expect(context.course_recap).toBeUndefined();
  });
  it('reads a reminder through the shared client, then locks and consumes it only once on confirmation',async()=>{
    const f=await voiceFixture();vi.stubEnv('STUDYX_CALL_APPOINTMENTS_ENABLED','true');
    expect(await loadWhatsAppAppointmentDeadline(db,f.callId)).toBeTruthy();
    await db`INSERT INTO retell_followup_requests(workspace_id,contact_id,call_id,when_text,channel,reason,scheduled_at,needs_resolution,appointment_revision,appointment_state)
      VALUES(${workspaceId}::uuid,${f.contactId}::uuid,${f.callId}::uuid,'ahora','llamada','Cliente acordó',now()-interval '1 second',false,1,'planned')`;
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    const sender=createManagedOutboundSender(db),text='Gracias por hablar conmigo!';
    await sender({workspaceId,contactId:f.contactId,conversationId:f.turn.conversationId,text,authorizedEgress:buildAuthorizedEgress({content:text,authorized_urls:[],protected_facts:[]}),idempotencyKey:'post-call:'+f.callId,preferredChannel:'whatsapp',purpose:'conversational'});
    const deps={store:new PostgresCallAppointmentReminders(db),compose:async()=> 'Puedes atender ahora? Si prefieres, seguimos por chat.',sender:(to:string)=>createManagedOutboundSender(db,to)};
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
    expect(await sendCallAppointmentReminders(deps)).toMatchObject({sent:0});
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    expect(await sendCallAppointmentReminders(deps)).toMatchObject({sent:1});
    expect(await sendCallAppointmentReminders(deps)).toMatchObject({sent:0});
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [state]=await db`SELECT status FROM call_sessions WHERE id=${f.callId}::uuid`;expect(state.status).toBe('completed');
    // The initial inbound predates the reminder. Use the production client, not the fixture client.
    const scope = { contact_id: f.contactId, conversation_id: f.turn.conversationId };
    expect(await findLiveCallAppointment(sql, { ...scope, turn_id: f.turn.turnId })).toBeNull();
    const [reply] = await db`INSERT INTO messages(conversation_id,contact_id,direction,content,conversation_seq)
      SELECT ${f.turn.conversationId}::uuid,${f.contactId}::uuid,'inbound','sí, dale',max(conversation_seq)+1
      FROM messages WHERE conversation_id=${f.turn.conversationId}::uuid RETURNING id`;
    const input = { ...scope, turn_id: reply.id };
    const appointment = await findLiveCallAppointment(sql, input);
    expect(appointment).toMatchObject({ revision: 1 });
    await sql.begin(async tx => {
      const locked = await findLiveCallAppointment(tx, input, true);
      expect(locked).toEqual(appointment);
      await consumeCallAppointment(tx, locked!);
    });
    expect(await findLiveCallAppointment(sql, input)).toBeNull();
    await expect(sql.begin(tx => consumeCallAppointment(tx, appointment!))).rejects.toThrow('CALL_APPOINTMENT_CONFIRMATION_STALE');
  });
  it('defers a chat followup outside contact-local hours to the next opening, or closes it when the window ends first',async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:`wamid.${randomUUID()}`}]}));vi.stubGlobal('fetch',fetcher);
    // 01:23 in New York (the +1512 contact), 04:23 in Buenos Aires. The route's reply window is ~24 h from now.
    const night=(days:number)=>{const d=new Date();d.setUTCDate(d.getUTCDate()+days);d.setUTCHours(6,23,0,0);return d;};
    const run=(now:Date)=>sendChatFollowups({store:new PostgresChatFollowups(db),compose:vi.fn(async()=>'Retomamos por aquí?'),
      sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true),now:()=>now});
    quiet.real=true;
    const open=await fixture();
    expect(await run(night(0))).toEqual({sent:0,blocked:0,retryable:1});
    const expected=night(0);expected.setUTCHours(19,0,0,0); // every US zone is back inside 09:00-21:00
    const [deferred]=await db`SELECT state,scheduled_at,lease_token FROM agent_a_chat_followups WHERE id=${open.job.id}::uuid`;
    expect(deferred).toMatchObject({state:'scheduled',lease_token:null});expect(new Date(deferred.scheduled_at)).toEqual(expected);
    await db`UPDATE agent_a_chat_followups SET state='cancelled' WHERE id=${open.job.id}::uuid`;
    const closed=await fixture();
    expect(await run(night(2))).toEqual({sent:0,blocked:1,retryable:0});
    expect(await db`SELECT state,result_reason FROM agent_a_chat_followups WHERE id=${closed.job.id}::uuid`).toEqual([{state:'blocked',result_reason:'QUIET_HOURS_WINDOW_CLOSED'}]);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('sends Emma chat followup once without Botpress credentials, accepted is not delivered',async()=>{
    const f=await fixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:`wamid.${randomUUID()}`}]}));vi.stubGlobal('fetch',fetcher);
    const deps={store:new PostgresChatFollowups(db),compose:vi.fn(async()=>'Retomamos por aquí?'),sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true)};
    expect(await sendChatFollowups(deps)).toMatchObject({sent:1});
    await sendChatFollowups(deps);expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).to).toBe(f.sender);
    const [delivery]=await db`SELECT state,delivered_at FROM outbound_deliveries WHERE idempotency_key=${'agent-a-chat-followup:'+f.job.id}`;
    expect(delivery).toMatchObject({state:'submitted',delivered_at:null});
  });
  it.each([false,true])('preserves agreed chat work while direct is disabled (after composition=%s), then resumes once',async afterComposition=>{
    const f=await fixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    const compose=vi.fn(async()=>{if(afterComposition)vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');return 'Retomamos por aquí?';});
    const deps={store:new PostgresChatFollowups(db),compose,sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true)};
    if(!afterComposition)vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
    await sendChatFollowups(deps);expect(fetcher).not.toHaveBeenCalled();
    const [pending]=await db`SELECT state FROM agent_a_chat_followups WHERE id=${f.job.id}::uuid`;expect(pending.state).toBe('scheduled');
    if(!afterComposition)expect(compose).not.toHaveBeenCalled();
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    await db`UPDATE agent_a_chat_followups SET lease_until=now()-interval '1 second' WHERE id=${f.job.id}::uuid`;
    expect(await sendChatFollowups(deps)).toMatchObject({sent:1});expect(compose).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('holds an owner change during composition, reassigning only after proving no send started',async()=>{
    const f=await fixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    const compose=vi.fn(async()=>{await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope,1,'botpress');return 'Retomamos por aquí?';});
    const deps={store:new PostgresChatFollowups(db),compose,sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true)};
    await sendChatFollowups(deps);expect(fetcher).not.toHaveBeenCalled();
    const [job]=await db`SELECT state FROM agent_a_chat_followups WHERE id=${f.job.id}::uuid`;expect(job.state).toBe('scheduled');
    const attempts=await db`SELECT id FROM outbound_deliveries WHERE idempotency_key=${'agent-a-chat-followup:'+f.job.id}`;expect(attempts).toHaveLength(0);
    await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope,2,'meta');
    // An explicit operator reassignment is permitted only after the no-attempt proof above.
    await db`UPDATE agent_a_chat_followups SET whatsapp_route=studyx_private.followup_route_snapshot(conversation_id),lease_until=NULL WHERE id=${f.job.id}::uuid`;
    expect(await sendChatFollowups(deps)).toMatchObject({sent:1});expect(fetcher).toHaveBeenCalledTimes(1);expect(compose).toHaveBeenCalledTimes(1);
  });
  /** A signed capture Emma's turn pipeline has not ingested yet: it is in the inbox, not in `messages`. */
  async function captureUnprocessedInbound(f:Awaited<ReturnType<typeof fixture>>){
    const id=`wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:f.scope.wabaId,phoneNumberId:f.scope.phoneNumberId},[
      {kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from:f.sender,type:'text',text:{body:'Una duda antes'}}}}],db);
    const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;return capture.id as string;
  }
  it('holds a chat followup while the contact has an unprocessed inbound, then sends once Emma has answered',async()=>{
    const f=await fixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    const captureId=await captureUnprocessedInbound(f);
    const deps={store:new PostgresChatFollowups(db),compose:vi.fn(async()=>'Retomamos por aquí?'),sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true,undefined,true)};
    expect(await sendChatFollowups(deps)).toMatchObject({retryable:1});expect(fetcher).not.toHaveBeenCalled();
    const [held]=await db`SELECT state FROM agent_a_chat_followups WHERE id=${f.job.id}::uuid`;expect(held.state).toBe('scheduled');
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_async_dispatches WHERE contact_id=${f.contactId}::uuid AND idempotency_key=${'agent-a-chat-followup:'+f.job.id}`).toHaveLength(0);
    // Emma's turn runs and answers the capture.
    const turn=await ingestDirectWhatsAppCapture(captureId,f.scope,1);await completeTurn(f.contactId);
    expect(turn.conversationId).toBe(f.turn.conversationId);
    await db`UPDATE agent_a_chat_followups SET lease_until=now()-interval '1 second' WHERE id=${f.job.id}::uuid`;
    expect(await sendChatFollowups(deps)).toMatchObject({sent:1});expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('holds while an ingested inbound batch is still waiting, and a dead capture never blocks',async()=>{
    const f=await fixture(),captureId=await captureUnprocessedInbound(f);
    const pending=()=>db`SELECT studyx_private.whatsapp_contact_inbound_pending(${workspaceId}::uuid,${f.contactId}::uuid) AS pending`.then(r=>r[0].pending);
    expect(await pending()).toBe(true);
    await db`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${captureId}::uuid,'k','dead')`;
    expect(await pending()).toBe(false);
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='pending' WHERE capture_id=${captureId}::uuid`;
    expect(await pending()).toBe(true);
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='completed' WHERE capture_id=${captureId}::uuid`;
    expect(await pending()).toBe(false);
    await ingestDirectWhatsAppCapture(captureId,f.scope,1);expect(await pending()).toBe(true);
    await completeTurn(f.contactId);expect(await pending()).toBe(false);
  });
  it('stops blocking on a capture or open batch older than 30 minutes, and blocks on fresh ones',async()=>{
    const f=await fixture(),captureId=await captureUnprocessedInbound(f);
    const pending=()=>db`SELECT studyx_private.whatsapp_contact_inbound_pending(${workspaceId}::uuid,${f.contactId}::uuid) AS pending`.then(r=>r[0].pending);
    expect(await pending()).toBe(true);
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=now()-interval '31 minutes' WHERE id=${captureId}::uuid`;
    expect(await pending()).toBe(false);
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=now()-interval '29 minutes' WHERE id=${captureId}::uuid`;
    expect(await pending()).toBe(true);
    // Same bound for an open inbound batch.
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=now()-interval '2 hours' WHERE id=${captureId}::uuid`;
    const turn=await ingestDirectWhatsAppCapture(captureId,f.scope,1);
    const [batch]=await db`SELECT id,state FROM inbound_batches WHERE contact_id=${f.contactId}::uuid AND state IN ('waiting','claimed')`;
    expect(batch).toBeTruthy();expect(turn.conversationId).toBe(f.turn.conversationId);
    expect(await pending()).toBe(true);
    await db`UPDATE inbound_batches SET updated_at=now()-interval '31 minutes' WHERE id=${batch.id}::uuid`;
    expect(await pending()).toBe(false);
  });
  it('answers the inbound-pending guard under orchestrator_role',async()=>{
    const f=await fixture();await captureUnprocessedInbound(f);
    const pending=await db.begin(async tx=>{
      await tx`SET LOCAL ROLE orchestrator_role`;
      return (await tx`SELECT studyx_private.whatsapp_contact_inbound_pending(${workspaceId}::uuid,${f.contactId}::uuid) AS pending`)[0].pending;
    });
    expect(pending).toBe(true);
  });
  it('does not block a Retell tool send while the contact has an unprocessed inbound',async()=>{
    const f=await voiceFixture(),fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    await captureUnprocessedInbound(f);
    await db`INSERT INTO knowledge_sources(workspace_id,source_type,title,content,metadata) VALUES(${workspaceId}::uuid,'process',${f.callId},'Aquí tienes el material que pediste.',${db.json({material_type:'temario',course_code:f.course})})`;
    const store=new PostgresRetellOrchestrationStore(db,{sendOutbound:createManagedOutboundSender(db),paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/test-followup'}});
    expect(await store.sendMaterial({workspaceSlug:slug,callId:f.callId,contactId:f.contactId,conversationId:f.turn.conversationId,course:f.course,type:'temario'})).toMatchObject({sent:true,channel:'whatsapp'});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('reuses authored chat copy only after a durable confirmed refusal and bounded retry',async()=>{
    const f=await fixture();
    const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error:{code:131056}},{status:429}))
      .mockResolvedValueOnce(Response.json({messages:[{id:'wamid.'+randomUUID()}]}));vi.stubGlobal('fetch',fetcher);
    const compose=vi.fn(async()=> 'Retomamos por aquí?');
    const deps={store:new PostgresChatFollowups(db),compose,sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true)};
    expect(await sendChatFollowups(deps)).toMatchObject({retryable:1});
    const [pending]=await db`SELECT state FROM agent_a_chat_followups WHERE id=${f.job.id}::uuid`;expect(pending.state).toBe('scheduled');
    await db`UPDATE agent_a_chat_followups SET lease_until=now()-interval '1 second' WHERE id=${f.job.id}::uuid`;
    await db`UPDATE studyx_private.whatsapp_async_dispatches SET retry_available_at=now()-interval '1 second' WHERE contact_id=${f.contactId}::uuid`;
    await db`UPDATE outbound_deliveries SET next_attempt_at=now()-interval '1 second' WHERE contact_id=${f.contactId}::uuid`;
    expect(await sendChatFollowups(deps)).toMatchObject({sent:1});expect(compose).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not retry an uncertain provider request or change its route owner',async()=>{
    const f=await fixture(),fetcher=vi.fn<typeof fetch>().mockRejectedValue(new Error('timeout'));vi.stubGlobal('fetch',fetcher);
    const deps={store:new PostgresChatFollowups(db),compose:async()=> 'Retomamos por aquí?',sender:(to:string)=>createManagedOutboundSender(db,to,undefined,true)};
    expect(await sendChatFollowups(deps)).toMatchObject({blocked:1});await sendChatFollowups(deps);
    expect(fetcher).toHaveBeenCalledTimes(1);expect(await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope,1,'botpress')).toBeNull();
  });
  it.each(['optout','expired','cancelled','migrated'] as const)('holds %s without a provider request or call',async reason=>{
    const f=await fixture();
    if(reason==='optout') await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${f.contactId}::uuid`;
    if(reason==='expired') await db`UPDATE studyx_private.whatsapp_webhook_inbox SET occurred_at=now()-interval '25 hours' WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${f.scope.phoneNumberId}`;
    if(reason==='cancelled') await db`UPDATE agent_a_chat_followups SET state='cancelled' WHERE id=${f.job.id}::uuid`;
    if(reason==='migrated') await new PostgresWhatsAppRouteStore(db).changeOwner(f.scope,1,'botpress');
    const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
    await sendChatFollowups({store:new PostgresChatFollowups(db),compose:async()=>'Retomamos por aquí?',sender:to=>createManagedOutboundSender(db,to,undefined,true)});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('blocks an old legacy job and missing scoped identity after registered route history',async()=>{
    const f=await fixture();await db`UPDATE agent_a_chat_followups SET whatsapp_route=NULL WHERE id=${f.job.id}::uuid`;
    const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
    const result=await createManagedOutboundSender(db)( {workspaceId,contactId:f.contactId,conversationId:f.turn.conversationId,
      text:'Retomamos?',authorizedEgress:buildAuthorizedEgress({content:'Retomamos?',authorized_urls:[],protected_facts:[]}),idempotencyKey:'agent-a-chat-followup:'+f.job.id,preferredChannel:'whatsapp',purpose:'conversational'});
    expect(result.reason).toBe('WHATSAPP_SCHEDULE_OWNER_CHANGED');expect(fetcher).not.toHaveBeenCalled();
    await db`UPDATE channel_threads SET metadata=metadata||${db.json({bot_phone_number_id:f.scope.phoneNumberId,workspace_id:workspaceId})} WHERE id=(SELECT channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid)`;
    await db`DELETE FROM studyx_private.whatsapp_scoped_identities WHERE canonical_thread_id=(SELECT channel_thread_id FROM conversations WHERE id=${f.turn.conversationId}::uuid)`;
    const [state]=await db`SELECT studyx_private.followup_route_snapshot(${f.turn.conversationId}::uuid) AS snapshot`;
    expect(state.snapshot.owner).toBe('unassigned');
  });
  it.each(['waba','phone'] as const)('rejects approved template on the wrong %s scope',async mismatch=>{
    const f=await fixture();
    vi.stubEnv('STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME','appointment');vi.stubEnv('STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE','es');
    vi.stubEnv('STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID',f.scope.phoneNumberId);
    if(mismatch==='waba') vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID','999');
    const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
    const result=await createManagedOutboundSender(db,f.sender,{destination:f.sender,userPhone:'+'+f.sender,
      name:'appointment',language:'es',botPhoneNumberId:mismatch==='phone'?'999':f.scope.phoneNumberId})({
      workspaceId,contactId:f.contactId,conversationId:f.turn.conversationId,text:APPOINTMENT_TEMPLATE_TEXT,
      authorizedEgress:buildAuthorizedEgress({content:APPOINTMENT_TEMPLATE_TEXT,authorized_urls:[],protected_facts:[]}),
      idempotencyKey:'template-scope:'+randomUUID(),preferredChannel:'whatsapp',purpose:'conversational'});
    expect(result.reason).toBe('META_TEMPLATE_SCOPE_MISMATCH');expect(fetcher).not.toHaveBeenCalled();
  });
  it('only sends the configured parameterless template and returns acceptance',async()=>{
    const f=await fixture();vi.stubEnv('STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME','appointment');vi.stubEnv('STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE','es');
    vi.stubEnv('STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID',f.scope.phoneNumberId);
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({messages:[{id:'wamid.appointment'}]}));
    const channel=new MetaAppointmentTemplateChannel({accessToken:'fixture',phoneNumberId:f.scope.phoneNumberId,graphApiVersion:'v23.0',integrationId:'fixture',timeoutMs:1000},
      {name:'appointment',language:'es',botPhoneNumberId:f.scope.phoneNumberId,destination:f.sender,userPhone:'+'+f.sender},fetcher);
    await expect(channel.sendText({destination:f.sender,text:APPOINTMENT_TEMPLATE_TEXT,correlationId:randomUUID()})).resolves.toHaveProperty('providerMessageId','wamid.appointment');
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).template).toEqual({name:'appointment',language:{code:'es'}});
    await expect(channel.sendText({destination:f.sender,text:'Other template',correlationId:randomUUID()})).rejects.toThrow('APPOINTMENT_TEMPLATE_SCOPE_MISMATCH');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
