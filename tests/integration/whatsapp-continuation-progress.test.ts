import { openPublicStabilizationFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomInt,randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll,afterEach,describe,expect,it,vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { seedPriorModelNegotiation } from '../helpers/record-model-negotiation-facts';
import { answerTurn } from '../helpers/answer-turn';
import { sql } from '@/lib/db/orchestrator';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { offerDirectCourseBonusV1 } from '@/features/promotions/application/direct-course-bonus-service';
import { hashCallContext } from '@/features/calls/domain/call-context';
import * as recovery from '@/features/messaging/application/recover-whatsapp-direct-effects';
import * as continuation from '@/features/messaging/application/continue-whatsapp-direct-effects';
import { GET } from '@/app/api/cron/whatsapp-recovery/route';
vi.mock('@/features/messaging/application/drain-whatsapp-inbox',()=>({drainWhatsAppInbox:vi.fn(async()=>({claimed:0,completed:0}))}));
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
afterAll(async()=>{await db?.end();await sql.end();});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});

/** One or two participants on the same line, one active call and one real offered commerce cycle: two UNION candidates. */
async function fixture(publicLine=false){
  const slug='continuation-progress-'+randomUUID(),sender='1512'+randomInt(100000000,999999999);
  const enabledAt=new Date(Date.now()-10000).toISOString();
  const [workspace]=await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Continuation progress fixture') RETURNING id`;
  const scope={workspaceId:String(workspace.id),wabaId:'123456789',phoneNumberId:'234567890'};
  await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
  stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','call','media']);
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');vi.stubEnv('CRON_SECRET','fixture-progress');
  vi.stubEnv('COURSE_BONUS_FLOW_MODE','direct');vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED','true');vi.stubEnv('COURSE_BONUS_MAX_COURSES','3');
  const blocks=(value:string[])=>vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+sender,enabledAt,blocks:value}));
  blocks(['calls','commerce']);
  vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');}));
  if(publicLine) openPublicStabilizationFixture();
  async function capture(text:string,from=sender){
    const id='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from,type:'text',text:{body:text}}}}],db!);
    const [row]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    return ingestDirectWhatsAppCapture(String(row.id),scope,1);
  }
  const callSource=await capture('Llámame ahora',publicLine?'1513'+sender.slice(4):sender);await answerTurn(db!,callSource.turnId);
  const [caller]=await db!`SELECT contact_id FROM messages WHERE id=${callSource.turnId}::uuid`;
  const callId=randomUUID(),context={call_id:callId,nombre_lead:'',curso_interes:'Ecommerce',pais:'',email_lead:'',resumen_whatsapp:'Llamada autorizada.',prompt_version:'agent-b-v1'};
  await db!`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,consent_source_message_id,context_snapshot,context_hash,prompt_version,workspace_id)
    VALUES(${callId}::uuid,${callSource.turnId}::uuid,${caller.contact_id},${callSource.conversationId}::uuid,'telegram_sandbox',${'voice-call:'+callId},'requested',${callSource.turnId}::uuid,${db!.json(context)},decode(${hashCallContext(context)},'hex'),'agent-b-v1',${workspace.id})`;
  await db!`INSERT INTO offerings(workspace_id,code,display_name,description,offering_type,status,price_type,price_amount,currency,billing_interval)
    VALUES(${workspace.id},'introduccion_ecommerce','Introducción al Ecommerce','Curso','course','active','fixed',360,'USD','annual'),
      (${workspace.id},'fotografia_celulares_tiendas_online','Fotografía con celulares','Curso','course','active','fixed',360,'USD','annual')`;
  const source=await capture('Me parece muy caro');
  const [contact]=await db!`SELECT contact_id FROM messages WHERE id=${source.turnId}::uuid`;
  if(publicLine) expect(contact.contact_id).not.toBe(caller.contact_id);
  const identity={workspace_id:scope.workspaceId,contact_id:String(contact.contact_id),conversation_id:source.conversationId,paid_offering_code:'introduccion_ecommerce'};
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,contact_id,conversation_id,selected_offering_code)
    VALUES(${workspace.id},${contact.contact_id},${source.conversationId}::uuid,'introduccion_ecommerce')`;
  await seedPriorModelNegotiation(db!,identity,2);
  const outbound=randomUUID();
  const offer=await offerDirectCourseBonusV1(db!,{...identity,source_turn_id:source.turnId,expected_offer_version:0,bonus_offering_codes:['fotografia_celulares_tiendas_online'],motive:{kind:'price_objection',quote:'Me parece muy caro'},declared_moves:['price_objection'],outbound:{id:outbound,content:'Te sumo Fotografía con celulares sin costo.',provider:'whatsapp_cloud',integration_id:scope.wabaId+':'+scope.phoneNumberId,channel:'whatsapp',destination:sender,idempotency_key:outbound}});
  if(!offer.ok)throw new Error(offer.reason);
  await answerTurn(db!,source.turnId);
  const [commerce]=await db!`SELECT id FROM agent_decisions WHERE turn_id=${source.turnId}::uuid`;
  const [call]=await db!`SELECT id FROM agent_decisions WHERE turn_id=${callSource.turnId}::uuid`;
  await db!`INSERT INTO agent_decision_outbound_parts(decision_id,part_index,message_id) VALUES(${commerce.id},0,${outbound}::uuid)`;
  const acceptance=await capture('Sí, acepto');
  await db!`UPDATE promotion_offers SET pending_acceptance_turn_id=${acceptance.turnId}::uuid,pending_acceptance_offer_version=1,
    pending_acceptance_scope=${db!.json({...scope,revision:1,participantPhoneE164:'+'+sender})},pending_acceptance_created_at=clock_timestamp()
    WHERE id=${offer.offer_id}::uuid`;
  const checkpoints=()=>db!`SELECT decision_id,checked_at FROM studyx_private.whatsapp_continuation_checks WHERE workspace_id=${scope.workspaceId}::uuid ORDER BY decision_id`;
  return {scope,callDecision:String(call.id),commerceDecision:String(commerce.id),blocks,checkpoints};
}
async function cron(){
  const response=await GET(new NextRequest('http://localhost/api/cron/whatsapp-recovery',{headers:{authorization:'Bearer fixture-progress'}}));
  expect(response.status).toBe(200);const body=await response.json();expect(body.recovered).not.toBeNull();return body.recovered;
}
function limitOne(){
  const original=recovery.recoverDirectWhatsAppEffects;
  return vi.spyOn(recovery,'recoverDirectWhatsAppEffects').mockImplementation(options=>original({...options,limit:1}));
}
run('continuation recovery scan progress through the cron',()=>{
  it.each([false,true])('rotates calls and commerce under the scan limit, public=%s',async publicLine=>{
    const f=await fixture(publicLine),seen:string[]=[];
    const next=vi.spyOn(continuation,'continueAcknowledgedWhatsAppEffects').mockImplementation(async(_scope,identity)=>{seen.push(identity.decisionId!);return {outcome:'waiting' as const,resumed:0,waiting:true,retryAfterMs:1000};});
    const wired=limitOne();
    expect(await cron()).toMatchObject({continued:1,waiting:1});
    expect(await cron()).toMatchObject({continued:1,waiting:1});
    expect(wired).toHaveBeenCalledTimes(2);expect(next).toHaveBeenCalledTimes(2);
    expect(new Set(seen)).toEqual(new Set([f.callDecision,f.commerceDecision]));
    expect(await f.checkpoints()).toHaveLength(2);
  });
  it('checkpoints only the one operation examined before the deadline, leaving the next first for the next pass',async()=>{
    const f=await fixture(),seen:string[]=[],realNow=Date.now;
    let clock=realNow();vi.spyOn(Date,'now').mockImplementation(()=>clock);
    vi.spyOn(continuation,'continueAcknowledgedWhatsAppEffects').mockImplementation(async(_scope,identity)=>{seen.push(identity.decisionId!);clock+=8000;return {outcome:'waiting' as const,resumed:0,waiting:true,retryAfterMs:1000};});
    expect(await cron()).toMatchObject({continued:1});expect(await f.checkpoints()).toHaveLength(1);
    expect(await cron()).toMatchObject({continued:1});
    expect(new Set(seen)).toEqual(new Set([f.callDecision,f.commerceDecision]));expect(await f.checkpoints()).toHaveLength(2);
  });
  it('does not consume the scan position of a disabled block and resumes it when opened',async()=>{
    const f=await fixture();f.blocks(['commerce']);
    const next=vi.spyOn(continuation,'continueAcknowledgedWhatsAppEffects').mockResolvedValue({outcome:'waiting',resumed:0,waiting:true,retryAfterMs:1000});limitOne();
    expect(await cron()).toMatchObject({continued:1});
    expect((await f.checkpoints()).map(row=>row.decision_id)).toEqual([f.commerceDecision]);
    f.blocks(['post_turn']);expect(await cron()).toMatchObject({continued:0});expect(next).toHaveBeenCalledOnce();
    expect(await f.checkpoints()).toHaveLength(1);
    f.blocks(['calls','commerce']);expect(await cron()).toMatchObject({continued:1});
    expect(next.mock.calls[1][1]).toEqual({decisionId:f.callDecision});
  });
  it('makes progress with two concurrent recoverers while retaining idempotent continuation identity',async()=>{
    const f=await fixture(),seen:string[]=[];
    vi.spyOn(continuation,'continueAcknowledgedWhatsAppEffects').mockImplementation(async(_scope,identity)=>{seen.push(identity.decisionId!);await Promise.resolve();return {outcome:'waiting' as const,resumed:0,waiting:true,retryAfterMs:1000};});limitOne();
    await Promise.all([cron(),cron()]);
    await Promise.all([cron(),cron()]);
    expect(new Set(seen)).toEqual(new Set([f.callDecision,f.commerceDecision]));
    expect(await f.checkpoints()).toHaveLength(2);
    expect(seen.every(id=>id===f.callDecision||id===f.commerceDecision)).toBe(true);
  });
  it('allows the runtime role to touch only a decision of the exact current owned scope',async()=>{
    const f=await fixture();
    await db!.begin(async tx=>{
      await tx`SET LOCAL ROLE orchestrator_role`;
      const [permission]=await tx`SELECT has_function_privilege(current_user,'studyx_private.whatsapp_continuation_touch(uuid,text,text,bigint,uuid)','EXECUTE') AS runtime,
        has_function_privilege('anon','studyx_private.whatsapp_continuation_touch(uuid,text,text,bigint,uuid)','EXECUTE') AS anonymous,
        has_table_privilege(current_user,'studyx_private.whatsapp_continuation_checks','INSERT') AS direct_write`;
      expect(permission).toEqual({runtime:true,anonymous:false,direct_write:false});
      expect((await tx`SELECT studyx_private.whatsapp_continuation_touch(${f.scope.workspaceId}::uuid,${f.scope.wabaId},${f.scope.phoneNumberId},2,${f.callDecision}::uuid) AS touched`)[0].touched).toBe(false);
      expect((await tx`SELECT studyx_private.whatsapp_continuation_touch(${randomUUID()}::uuid,${f.scope.wabaId},${f.scope.phoneNumberId},1,${f.callDecision}::uuid) AS touched`)[0].touched).toBe(false);
      expect((await tx`SELECT studyx_private.whatsapp_continuation_touch(${f.scope.workspaceId}::uuid,${f.scope.wabaId},${f.scope.phoneNumberId},1,${f.callDecision}::uuid) AS touched`)[0].touched).toBe(true);
    });
    expect((await f.checkpoints()).map(row=>row.decision_id)).toEqual([f.callDecision]);
  });
});
