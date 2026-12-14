import { PostgresConversationStateStoreV1 } from '@/features/conversation/adapters/postgres-conversation-state-store';
import { retireUnattemptedCallOnInbound } from '@/features/messaging/application/whatsapp-direct-call-dispatch';
import { openPublicStabilizationFixture } from '../helpers/whatsapp-pilot-fixture';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { ConfirmedVoiceProviderError } from '@/features/calls/ports/voice-provider';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sendAuthorizedWhatsAppParts } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import { ConfirmedChannelError, type WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { applyContactProfileUpdatesV1, loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';

const voice = vi.hoisted(() => ({ placeCall: vi.fn(), findCallByInternalId: vi.fn(), cancelCall: vi.fn() }));
vi.mock('@/app/api/agent/calls/[call_id]/dispatch/route-dependencies', () => ({ buildDispatchVoiceProvider: () => voice }));
vi.mock('@/lib/config', async importOriginal => ({ ...await importOriginal<object>(), loadVoiceDispatchConfig: () => ({}) }));
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('direct call continuation through the receipt handler', () => {
  const slug = `direct-turn-${randomUUID()}`;
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  beforeAll(async () => {
    db = openLocalTestDatabase();
    for (const [key, value] of Object.entries({ BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true',
      AGENT_A_ADVISOR_NAME: 'Emma', ORCHESTRATOR_API_KEY: 'fixture', ORCHESTRATOR_KEY_ID: 'fixture',
      STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture', DEEPSEEK_API_KEY: 'fixture',
      PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6', PAYMENT_LINK_CONTADO: 'https://example.test/1',
      WHATSAPP_CLOUD_ACCESS_TOKEN: 'fixture', WHATSAPP_CLOUD_PHONE_NUMBER_ID: account.phoneNumberId,
      WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0', GOOGLE_SHEETS_SPREADSHEET_ID: 'fixture-sheet', GOOGLE_SHEETS_TAB_NAME: 'Leads' })) vi.stubEnv(key, value);
    vi.stubEnv('GEMINI_API_KEY', undefined);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT'); }));
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Portable turn','staging',${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas', aliases: ['ingles'] })})`;
    await new PostgresWhatsAppRouteStore(db).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
  });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });
  it.each(['Llamame ahora por favor','Marcame ya mismo que estoy libre','Llamame ahora','Así es','puedo','si obvio','gracias','sin entrega','vencida','fuente ajena','invitación cancelada','acuse en otra venta','preferencia posterior','cambio durante espera'])('reserves an immediate call after a delivered availability question: %s', async reply => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','call','followup']);
    const captureText = async (text: string) => {
      const id='wamid.'+randomUUID();
      await captureWhatsAppWebhookBatch(slug,account,[{ kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),
        payload:{ message:{ id,from:sender,type:'text',text:{ body:text } } } }],db);
      const [capture]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
      return ingestDirectWhatsAppCapture(capture.id,scope,1);
    };
    const afterLink = ['Llamame ahora por favor','invitación cancelada','acuse en otra venta','preferencia posterior','cambio durante espera'].includes(reply);
    const intake = await captureText(afterLink ? 'Me sigue pareciendo caro. Soy Ana Pérez, mi correo es ana@example.test' : 'Quiero hablar. Soy Ana Pérez, mi correo es ana@example.test');
    const [member] = await db`SELECT contact_id,batch_id FROM messages WHERE id=${intake.turnId}::uuid`;
    await db`UPDATE inbound_batches SET due_at=now()-interval '1 second' WHERE id=${member.batch_id}::uuid`;
    const [claim] = await db`SELECT * FROM claim_inbound_batch(${member.batch_id}::uuid,'availability-fixture',120000)`;
    const profile = await loadContactProfileV1(member.contact_id,db);
    await db.begin(tx => applyContactProfileUpdatesV1(tx, { turn_id:intake.turnId,batch_id:member.batch_id,
      claim_token:claim.claim_token,expected_version:profile!.version,updates:[
        { field:'nombre',value:'Ana',operation:'set',source_message_id:intake.turnId,source_quote:'Ana' },
        { field:'apellido',value:'Pérez',operation:'set',source_message_id:intake.turnId,source_quote:'Pérez' },
        { field:'correo',value:'ana@example.test',operation:'set',source_message_id:intake.turnId,source_quote:'ana@example.test' },
      ] }));
    if (afterLink) {
      await db`INSERT INTO conversation_sales_context_states_v1
        (workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan,stage)
        VALUES (${workspaceId},${intake.conversationId},${member.contact_id},'ingles_1','monthly_12','payment_link_sent')
        ON CONFLICT(workspace_id,conversation_id) DO UPDATE SET selected_offering_code='ingles_1',
          selected_payment_plan='monthly_12',stage='payment_link_sent'`;
      await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,
        environment,checkout_mode,idempotency_key,plan_code,source_conversation_id,checkout_url)
        SELECT workspace_id,${member.contact_id},id,30,'USD','reserved','stripe','test','subscription',
          ${randomUUID()},'monthly_12',${intake.conversationId},'https://example.test/12' FROM offerings
          WHERE workspace_id=${workspaceId} AND code='ingles_1'`;
    }
    const direct = afterLink || reply === 'Marcame ya mismo que estoy libre';
    let earlier: string | undefined;
    const firstTrace = randomUUID(), secondTrace = randomUUID();
    const commit = async (turnId: string, dispatch: boolean) => commitAgentDecision({ turn_id:turnId,trace_id:dispatch ? secondTrace : firstTrace,
      supports_multi_outbound:true,supports_send_fencing:true,transport_ownership:{scope,revision:1},
      agent_turn_v2:{ schema_version:2,proposal:{ schema_version:1,
        move:{schema_version:1,move:afterLink && !dispatch ? 'price_objection' : direct && !dispatch ? 'provide_contact_details' : 'request_call',secondary_moves:[],vetoes:[],confidence:1},
        response:afterLink && !dispatch ? {messages:['Entiendo la duda con el precio.'],call_offer:'Si querés, te llamo y lo vemos juntos.'} : {messages:[dispatch ? 'Te llamamos ahora.' : direct ? 'Gracias por los datos.' : 'Puedes atender si te llamamos ahora?'],call_offer:null},
        proposed_action: dispatch ? {type:'request_call_now',reason:'direct_request', availability:{kind:'availability_reply',source_message_id:earlier ?? turnId,source_quote:earlier || ['sin entrega','vencida'].includes(reply) ? 'si obvio' : reply}} : {type:'none'},
        used_fact_ids:[],used_memory_ids:[],memory_candidates:[],profile_updates:[],profile_requests:[],repair_of:null,
      } },
      decision:{schema_version:4,intent:'commercial',kind:'reply',response:'Puedes atender si te llamamos ahora?',response_type:'commercial_reply',
        business_action:null,memory_candidates:[],missing_information:[],next_state:'waiting_user',reason_code:'INFORMATION',confidence:1,retrieval_used:null},
      model:{provider:'deepseek-direct',model:'fixture',prompt_version:'fixture'},
    });
    const committed=await commit(intake.turnId,false);
    voice.placeCall.mockReset().mockResolvedValue({providerCallId:'fixture-'+randomUUID(),acceptedAt:new Date().toISOString()});
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON', JSON.stringify({ ...scope, participantPhoneE164:'+'+sender,
      enabledAt:new Date(Date.now()-60000).toISOString(),blocks:['calls'] }));
    const callState = async()=> (await db`SELECT call_offer_count,call_offer_status,awaiting_reply FROM conversation_sales_context_states_v1
      WHERE conversation_id=${intake.conversationId}::uuid`)[0];
    if(afterLink) {
      expect(await callState()).toMatchObject({call_offer_count:0,call_offer_status:'not_offered'});
      expect(committed.outbounds).toHaveLength(2);
      const [info,offer]=committed.outbounds!;
      const [pending]=await db`SELECT call_offer_cycle_id FROM outbound_deliveries WHERE message_id=${offer.id}::uuid`;
      expect(pending.call_offer_cycle_id).toBeTruthy();
      const infoChannel: WhatsAppMediaChannel={provider:'whatsapp_cloud',channel:'whatsapp',integrationId:`${scope.wabaId}:${scope.phoneNumberId}`,
        maxTextLength:4096,sendText:vi.fn().mockResolvedValue({providerMessageId:'wamid.'+randomUUID(),acceptedAt:new Date().toISOString()}),
        sendImage:vi.fn(),sendDocument:vi.fn(),signalTyping:vi.fn()};
      const part=(p:typeof offer)=>({scope,revision:1,traceId:firstTrace,parts:[{id:p.id,attempt:p.delivery_attempt}]});
      expect((await sendAuthorizedWhatsAppParts(part(info),{db,channel:infoChannel}))[0].outcome).toBe('accepted');
      expect((await callState()).call_offer_count).toBe(0);
      if(reply==='invitación cancelada'){
        await captureText('Sigamos por acá.');
        expect((await sendAuthorizedWhatsAppParts(part(offer),{db,channel:infoChannel}))[0].reason).toBe('NEWER_INBOUND');
        expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${offer.id}::uuid`)[0].state).toBe('cancelled');
        expect(await callState()).toMatchObject({call_offer_count:0,call_offer_status:'not_offered'});
        expect(infoChannel.sendText).toHaveBeenCalledTimes(1);
        return;
      }
      if(reply==='cambio durante espera'){
        const limited={...infoChannel,sendText:vi.fn().mockRejectedValueOnce(new ConfirmedChannelError('transient','WHATSAPP_130429'))};
        const sleep=async()=>{await db`UPDATE conversation_sales_context_states_v1 SET call_preference='chat' WHERE conversation_id=${intake.conversationId}::uuid`;};
        const [result]=await sendAuthorizedWhatsAppParts(part(offer),{db,channel:limited,sleep});
        expect(result).toMatchObject({outcome:'failed',reason:'WHATSAPP_RETRY_NO_LONGER_ALLOWED'});
        expect(limited.sendText).toHaveBeenCalledTimes(1);
        expect((await callState()).call_offer_count).toBe(0);
        return;
      }
      if(reply==='acuse en otra venta'||reply==='preferencia posterior'){
        const reset=reply==='acuse en otra venta';
        const store=new PostgresConversationStateStoreV1(db);
        const channel={...infoChannel,sendText:vi.fn(async()=>{
          // The provider accepted the bubble while a newer turn committed.
          const next=await captureText(reset?'Me interesa otro curso':'Seguimos por chat');
          await store.transition({workspace_slug:slug,contact_id:member.contact_id,conversation_id:intake.conversationId,
            source_turn_id:next.turnId,stage:'exploring',selected_offering_code:null,selected_payment_plan:null,
            call_offer_status:reset?'not_offered':'declined',call_preference:reset?'unknown':'chat',
            call_offer_count:0,awaiting_reply:'none',reset_payment_reported:reset,payment_reported:false});
          return {providerMessageId:'wamid.'+randomUUID(),acceptedAt:new Date().toISOString()};
        })};
        expect((await sendAuthorizedWhatsAppParts(part(offer),{db,channel}))[0].outcome).toBe('accepted');
        expect((await sendAuthorizedWhatsAppParts(part(offer),{db,channel}))[0].outcome).toBe('accepted');
        expect(channel.sendText).toHaveBeenCalledTimes(1);
        expect(await callState()).toMatchObject({call_offer_count:reset?0:1,call_offer_status:reset?'not_offered':'declined',awaiting_reply:'none'});
        return;
      }
    }
    const deliver = async (committed:Awaited<ReturnType<typeof commit>>,traceId:string) => {
      const outboundProviderId = `wamid.ack.${randomUUID()}`;
      const channel: WhatsAppMediaChannel = { provider: 'whatsapp_cloud', channel: 'whatsapp', integrationId: `${scope.wabaId}:${scope.phoneNumberId}`,
        maxTextLength: 4096, sendText: vi.fn().mockResolvedValueOnce({ providerMessageId: outboundProviderId, acceptedAt: new Date().toISOString() }),
        sendImage: vi.fn(), sendDocument: vi.fn(), signalTyping: vi.fn() };
      await sendAuthorizedWhatsAppParts({ scope, revision: 1, traceId,
        parts: (committed.outbounds ?? []).map(part => ({ id: part.id, attempt: part.delivery_attempt })) }, { db, channel });
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'status',
        message_id: outboundProviderId, status: 'delivered', occurred_at: new Date().toISOString(), payload: { id: outboundProviderId, status: 'delivered', recipient_id: sender } }], db);
      const [receipt] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${outboundProviderId} AND status='delivered'`;
      await processStatus({captureId:receipt.id,scope,expectedRevision:1,kind:'status',token:randomUUID(),
        attempts:1,decisionId:null,deadlineAt:Date.now()+45000});
    };
    if(reply!=='sin entrega') await deliver(committed,firstTrace);
    if(afterLink){
      const [state]=await db`SELECT stage,selected_offering_code,selected_payment_plan,call_offer_count,awaiting_reply
        FROM conversation_sales_context_states_v1 WHERE conversation_id=${intake.conversationId}`;
      expect(state).toMatchObject({stage:'payment_link_sent',selected_offering_code:'ingles_1',
        selected_payment_plan:'monthly_12',call_offer_count:1,awaiting_reply:'call_or_chat'});
      expect(voice.placeCall).not.toHaveBeenCalled();
    }
    if(reply==='vencida' || reply==='Llamame ahora') await db`UPDATE agent_decisions SET created_at=now()-interval '16 minutes' WHERE turn_id=${intake.turnId}::uuid`;
    await db`SELECT * FROM complete_inbound_batch(${member.batch_id}::uuid,${claim.claim_token}::uuid)`;
    if(reply==='puedo') await captureText('si obvio');
    if(reply==='gracias') earlier=(await captureText('si obvio')).turnId;
    if(reply==='fuente ajena') earlier=intake.turnId;
    // Owner 2026-12-14: an immediacy request never dispatches; it needs the answer to a fresh, delivered availability question.
    const immediacy=['Llamame ahora por favor','Marcame ya mismo que estoy libre','Llamame ahora'].includes(reply);
    const reject=immediacy || ['sin entrega','vencida','fuente ajena'].includes(reply);
    const confirmation = await captureText(reject && !immediacy ? 'si obvio' : reply);
    if(reject){
      await expect(commit(confirmation.turnId,true)).rejects.toThrow('ACTION_NOT_AUTHORIZED');
      expect(await db`SELECT id FROM call_sessions WHERE contact_id=${member.contact_id}::uuid`).toHaveLength(0);
      expect(voice.placeCall).not.toHaveBeenCalled();
      return;
    }
    const result = await commit(confirmation.turnId,true);
    expect(result.call_request?.call_id).toBeTruthy();
    const [reserved] = await db`SELECT status,source_turn_id,consent_source_message_id FROM call_sessions WHERE id=${result.call_request!.call_id}::uuid`;
    expect(reserved).toMatchObject({status:'requested',source_turn_id:confirmation.turnId,consent_source_message_id:earlier ?? confirmation.turnId});
    expect(voice.placeCall).not.toHaveBeenCalled();
    if(reply==='si obvio'){
      await db`UPDATE call_sessions SET requested_at=now()-interval '1 day' WHERE id=${result.call_request!.call_id}::uuid`;
      const next=await captureText('Hola de nuevo');
      const [fresh]=await db`SELECT i.id,i.direct_batch_id FROM studyx_private.whatsapp_webhook_inbox i
        JOIN messages m ON m.batch_id=i.direct_batch_id WHERE m.id=${next.turnId}::uuid ORDER BY i.received_at DESC LIMIT 1`;
      const retire=(revision:number)=>retireUnattemptedCallOnInbound({scope,revision},fresh.id,fresh.direct_batch_id,db);
      expect(await retire(2)).toBe(0);
      expect(await retire(1)).toBe(1);
      expect(await retire(1)).toBe(0);
      expect(voice.placeCall).not.toHaveBeenCalled();
    } else {
      await deliver(result,secondTrace);
      expect(voice.placeCall).toHaveBeenCalledTimes(1);
    }
  });
  it.each(['public','allowed','read','revision','destination','revoked','expired','historical','oki_pending','waiting_natural','wrong_call','oki_classified','negative','destination_change','partial','trace','late_oki','late_revoked','late_destination','late_expired','acceptance_crash','provider_rejected','lease_taken','no_ack_sent','no_ack_failed','historical_no_ack','uncertain_no_ack','backdated_decline_pending'] as const)('resumes exact acknowledged reservation: %s', async variant => {
    const mode = variant === 'public' ? 'allowed' : variant;
    const sender = `1512${randomInt(10000000, 99999999)}`, incomingId = `wamid.${randomUUID()}`;
    const scope = { workspaceId, wabaId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    // The deployment serves this test's line; background workers only list rows of their own line.
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', scope.phoneNumberId);
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', 'false');
    stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','call','followup']);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message',
      message_id: incomingId, status: '', occurred_at: new Date().toISOString(), payload: { message: { id: incomingId, from: sender, type: 'text', text: { body: 'Llámame ahora' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${incomingId}`;
    const origin = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [contact] = await db`SELECT contact_id FROM messages WHERE id=${origin.turnId}::uuid`;
    const callId = randomUUID();
    const context = { call_id: callId, nombre_lead: '', curso_interes: 'Inglés', pais: '', email_lead: '', resumen_whatsapp: 'Llamada autorizada.', prompt_version: 'agent-b-v1' };
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,workspace_id,destination_phone_e164,destination_source_message_id)
      VALUES(${callId}::uuid,${origin.turnId}::uuid,${contact.contact_id}::uuid,${origin.conversationId}::uuid,
        'telegram_sandbox',${'voice-call:' + callId},'requested',${origin.turnId}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'agent-b-v1',
        ${workspaceId}::uuid,null,null)`;
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON', JSON.stringify({ ...scope, participantPhoneE164: '+'+sender,
      enabledAt: new Date(Date.now()-(['expired','no_ack_sent','no_ack_failed','uncertain_no_ack'].includes(mode) ? 600000 : 60000)).toISOString(), blocks: ['calls'] }));
    if (variant === 'public') openPublicStabilizationFixture();
    const traceId = randomUUID();
    const committed = await commitAgentDecision({ turn_id: origin.turnId, trace_id: traceId, supports_multi_outbound: true,
      supports_send_fencing: true, transport_ownership: { scope, revision: 1 },
      agent_turn_v2: { schema_version: 2, proposal: { schema_version: 1,
        move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: mode === 'partial' ? ['Continuamos por aquí.', 'Voy a continuar con lo que acordamos.'] : ['Continuamos por aquí.'], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
        used_fact_ids: [], used_memory_ids: [], memory_candidates: [], confirmed_phone: null, profile_updates: [], profile_requests: [], repair_of: null } },
      decision: { schema_version: 3, intent: 'commercial', kind: 'reply', response: 'Continuamos por aquí.', response_type: 'commercial_reply',
        business_action: null, memory_candidates: [], missing_information: [], next_state: 'waiting_user', reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
      model: { provider: 'deepseek-direct', model: 'fixture', prompt_version: 'fixture' } });
    const outboundProviderId = `wamid.ack.${randomUUID()}`;
    const channel: WhatsAppMediaChannel = { provider: 'whatsapp_cloud', channel: 'whatsapp', integrationId: `${scope.wabaId}:${scope.phoneNumberId}`,
      maxTextLength: 4096, sendText: vi.fn().mockResolvedValueOnce({ providerMessageId: outboundProviderId, acceptedAt: new Date().toISOString() })
        .mockResolvedValueOnce({ providerMessageId: outboundProviderId+'.second', acceptedAt: new Date().toISOString() }),
      sendImage: vi.fn(), sendDocument: vi.fn(), signalTyping: vi.fn() };
    await sendAuthorizedWhatsAppParts({ scope, revision: 1, traceId,
      parts: (committed.outbounds ?? []).map(part => ({ id: part.id, attempt: part.delivery_attempt })) }, { db, channel });
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'status',
      message_id: outboundProviderId, status: mode.includes('no_ack') ? (mode === 'no_ack_failed' ? 'failed' : 'sent') : mode === 'read' ? 'read' : 'delivered', occurred_at: new Date().toISOString(), payload: { id: outboundProviderId, status: mode.includes('no_ack') ? (mode === 'no_ack_failed' ? 'failed' : 'sent') : mode === 'read' ? 'read' : 'delivered', recipient_id: sender } }], db);
    const [receipt] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${outboundProviderId} AND status=${mode.includes('no_ack') ? (mode === 'no_ack_failed' ? 'failed' : 'sent') : mode === 'read' ? 'read' : 'delivered'}`;
    voice.placeCall.mockReset().mockResolvedValue({ providerCallId: 'fixture-call:'+callId, acceptedAt: new Date().toISOString() });
    voice.findCallByInternalId.mockReset().mockResolvedValue({ providerCallId: 'fixture-call:'+callId });
    const originalAttach = PostgresCallStore.prototype.attachProviderCall;
    const attach = vi.spyOn(PostgresCallStore.prototype, 'attachProviderCall');
    if (mode === 'acceptance_crash') attach.mockRejectedValueOnce(new Error('SYNTHETIC_CRASH_AFTER_PROVIDER_ACCEPTANCE'));
    attach.mockImplementation(async function (this: PostgresCallStore, ...args) { return originalAttach.apply(this,args); });
    if (mode === 'provider_rejected') voice.placeCall.mockRejectedValue(new ConfirmedVoiceProviderError('SYNTHETIC_PROVIDER_REJECTED'));
    if (mode === 'trace') await db`UPDATE studyx_private.whatsapp_direct_attempts SET trace_id=${randomUUID()}::uuid WHERE outbound_id=${committed.outbound!.id}::uuid`;
    if (mode === 'revision') await db`UPDATE studyx_private.whatsapp_direct_attempts SET revision=2 WHERE outbound_id=${committed.outbound!.id}::uuid`;
    if (mode === 'destination') await db`UPDATE studyx_private.whatsapp_direct_attempts SET destination='+15125550198' WHERE outbound_id=${committed.outbound!.id}::uuid`;
    if (mode === 'revoked') await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${contact.contact_id}::uuid`;
    if (mode === 'expired' || mode.includes('no_ack')) await db`UPDATE call_sessions SET requested_at=now()-interval '4 minutes' WHERE id=${callId}::uuid`;
    if (mode === 'historical') vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON', JSON.stringify({ ...scope,
      participantPhoneE164: '+'+sender, enabledAt: new Date(Date.now()+60000).toISOString(), blocks: ['calls'] }));
    if (['oki_pending','waiting_natural','wrong_call','oki_classified','negative','destination_change','backdated_decline_pending'].includes(mode)) {
      await db`UPDATE inbound_batches SET state='completed',completed_at=now() WHERE id=(SELECT batch_id FROM messages WHERE id=${origin.turnId}::uuid)`;
      const laterId = 'wamid.'+randomUUID();
      const text = ['waiting_natural','wrong_call'].includes(mode) ? 'Acá estoy esperando' : ['negative','backdated_decline_pending'].includes(mode) ? 'Ahora no puedo' : mode === 'destination_change' ? 'Llámame al +15125550199' : 'oki';
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message',
        message_id: laterId, status: '', occurred_at: new Date(Date.now()-(mode==='backdated_decline_pending'?86400000:0)).toISOString(), payload: { message: { id: laterId, from: sender, type: 'text', text: { body: text } } } }], db);
      if (!['oki_pending','backdated_decline_pending'].includes(mode)) {
        const [laterCapture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${laterId}`;
        const later = await ingestDirectWhatsAppCapture(laterCapture.id, scope, 1);
        await commitAgentDecision({ turn_id: later.turnId, trace_id: randomUUID(), supports_multi_outbound: true,
          supports_send_fencing: true, transport_ownership: { scope, revision: 1 },
          agent_turn_v2: { schema_version: 2, proposal: { schema_version: 1,
            preserved_call_id: mode === 'wrong_call' ? randomUUID() : ['waiting_natural','oki_classified'].includes(mode) ? callId : null,
            move: { schema_version: 1, move: mode === 'negative' ? 'decline_call' : 'unknown', secondary_moves: [], vetoes: [], confidence: 1 },
            response: { messages: ['De acuerdo.'], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
            used_fact_ids: [], used_memory_ids: [], memory_candidates: [], profile_updates: [], profile_requests: [], repair_of: null } },
          decision: { schema_version: 3, intent: 'commercial', kind: 'reply', response: 'De acuerdo.', response_type: 'commercial_reply',
            business_action: null, memory_candidates: [], missing_information: [], next_state: 'waiting_user', reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
          model: { provider: 'deepseek-direct', model: 'fixture', prompt_version: 'fixture' } });
      }
    }
    if (mode === 'uncertain_no_ack') {
      const routes=new PostgresWhatsAppRouteStore(db);
      const held=await routes.reserveIntent(scope,'meta',1,{logicalKey:'call:'+callId,contactId:contact.contact_id,traceId});
      expect(held).toBeTruthy();
      expect(await routes.markSending(scope,held!.token)).toBe(true);
    }
    const originalClaim = PostgresCallStore.prototype.claimDispatch;
    const barrier = vi.spyOn(PostgresCallStore.prototype, 'claimDispatch').mockImplementation(async function (this: PostgresCallStore, id, worker) {
      const result = await originalClaim.call(this,id,worker);
      if (result.outcome !== 'claimed') return result;
      if (mode === 'lease_taken') await db`UPDATE call_sessions SET dispatch_lease_owner='other-worker',dispatch_lease_until=now()+interval '2 minutes' WHERE id=${callId}::uuid`;
      if (mode === 'late_revoked') await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${contact.contact_id}::uuid`;
      if (mode === 'late_destination') await db`UPDATE contacts SET declared_phone='+15125550199' WHERE id=${contact.contact_id}::uuid`;
      if (mode === 'late_expired') await db`UPDATE call_sessions SET requested_at=now()-interval '4 minutes' WHERE id=${callId}::uuid`;
      if (mode === 'late_oki') {
        const laterId = 'wamid.'+randomUUID();
        await db`UPDATE inbound_batches SET state='completed',completed_at=now() WHERE id=(SELECT batch_id FROM messages WHERE id=${origin.turnId}::uuid)`;
        await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message',
          message_id: laterId, status: '', occurred_at: new Date().toISOString(), payload: { message: { id: laterId, from: sender, type: 'text', text: { body: 'oki' } } } }], db);
      }
      return result;
    });
    const job: WhatsAppInboxJob = { captureId: receipt.id, scope, expectedRevision: 1, kind: 'status', token: randomUUID(),
      attempts: 1, decisionId: null, deadlineAt: Date.now()+45000 };
    const firstStatus=await processStatus(job);
    if(mode==='backdated_decline_pending')expect(voice.placeCall).not.toHaveBeenCalled();
    expect(firstStatus).toMatchObject({ outcome: ['oki_pending','late_oki','acceptance_crash','lease_taken','backdated_decline_pending'].includes(mode) ? 'waiting' : 'done' });
    expect(voice.placeCall).toHaveBeenCalledTimes(['allowed','read','waiting_natural','oki_classified','acceptance_crash','provider_rejected'].includes(mode) ? 1 : 0);
    expect(await processStatus(job)).toMatchObject({ outcome: ['oki_pending','late_oki','lease_taken','backdated_decline_pending'].includes(mode) ? 'waiting' : 'done' });
    expect(voice.placeCall).toHaveBeenCalledTimes(['allowed','read','waiting_natural','oki_classified','acceptance_crash','provider_rejected'].includes(mode) ? 1 : 0);
    barrier.mockRestore();
    attach.mockRestore();
    if (mode === 'lease_taken') expect((await db`SELECT status,dispatch_lease_owner FROM call_sessions WHERE id=${callId}::uuid`)[0]).toMatchObject({ status: 'dispatching', dispatch_lease_owner: 'other-worker' });
    if (mode.startsWith('late_')) {
      const [state] = await db`SELECT status,dispatch_lease_owner FROM call_sessions WHERE id=${callId}::uuid`;
      expect(state).toMatchObject({ status: mode === 'late_oki' ? 'requested' : 'cancelled', dispatch_lease_owner: null });
      const [intent] = await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'call:'+callId}`;
      expect(intent.phase).toBe('settled');
      const [route] = await db`SELECT reservation_token FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}`;
      expect(route.reservation_token).toBeNull();
    }
    if (mode === 'partial') {
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'status',
        message_id: outboundProviderId+'.second', status: 'read', occurred_at: new Date().toISOString(),
        payload: { id: outboundProviderId+'.second', status: 'read', recipient_id: sender } }], db);
      const [secondReceipt] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${outboundProviderId+'.second'}`;
      await processStatus({ ...job, captureId: secondReceipt.id });
      expect(voice.placeCall).toHaveBeenCalledTimes(1);
    }
    if (mode === 'provider_rejected') {
      const [failed] = await db`SELECT status,error_code FROM call_sessions WHERE id=${callId}::uuid`;
      expect(failed).toMatchObject({ status: 'failed', error_code: 'SYNTHETIC_PROVIDER_REJECTED' });
      const pending = await new PostgresPostCallFollowupStore(db).listPendingFollowups({ grace_seconds: 0, call_id: callId, limit: 10 });
      expect(pending.some(call => call.call_id === callId)).toBe(true);
    }
    if (mode.includes('no_ack')) {
      const [unacknowledged]=await db`SELECT status,error_code FROM call_sessions WHERE id=${callId}::uuid`;
      expect(unacknowledged.status).toBe(['no_ack_sent','no_ack_failed'].includes(mode) ? 'cancelled' : 'requested');
      if (mode === 'uncertain_no_ack') {
        const [held]=await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'call:'+callId}`;
        expect(held.phase).toBe('sending');
      }
    }
    if (mode === 'expired') expect((await db`SELECT status,error_code FROM call_sessions WHERE id=${callId}::uuid`)[0])
      .toMatchObject({ status: 'cancelled', error_code: 'IMMEDIATE_CALL_REQUEST_EXPIRED' });
  });
});
