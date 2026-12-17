import { dispatchNotifications } from '@/features/fulfillment/post-sale/service';
import { PostgresRetellContactToolStore } from '@/features/calls/adapters/postgres-retell-tools';
import { flushSheetProjections } from '@/lib/services/projection.service';
import { runEnrollmentWorker } from '@/features/fulfillment/central-carga/worker';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openLocalTestDatabase } from '../helpers/db';
import { fixture7602 } from '../helpers/line-7602-e2e';
import { scope } from '../helpers/line-7602-config';
import { isolated7602 as pin } from '@/features/messaging/domain/pilot-7602-commerce';
import { pilotConfigurationErrors, pilotPathAllowed } from '@/features/messaging/domain/pilot-7602';
import { ownsPrivate7602Operation, pilotOwnershipReady } from '@/features/messaging/adapters/pilot-7602-ownership';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { resolveDirectWhatsAppTarget } from '@/features/messaging/adapters/postgres-whatsapp-direct-ingress';
import { isDirectCallDestinationAllowed, isPilotPaymentEffectAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { processStripeWebhook } from '@/features/payments/application/process-stripe-webhook';
import { loadCallIntakeReadinessV1 } from '@/lib/repositories/call-intake-readiness.repository';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import Stripe from 'stripe';
import type postgres from 'postgres';

vi.mock('@/features/messaging/domain/pilot-7602-pins', async () => {
  const {createHash} = await import('node:crypto');
  const hash = (s:string) => createHash('sha256').update(s).digest('hex');
  return {testerHash:hash('+12025550110'),tabFileHash:hash('test-sheet')};
});
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });
afterEach(() => vi.unstubAllEnvs());
const phone = scope.participantPhoneE164;
const sender = phone.slice(1);
const sql = readFileSync('docs/runbooks/activacion-7602/02-identidad-privada.sql','utf8');
const block = sql.slice(sql.indexOf('DO $pilot$'), sql.indexOf('END $pilot$;')+12)
  .replace(/[0-9a-f]{64}/,createHash('sha256').update(phone).digest('hex'));

describe('7602 private deployment', () => {
  it('opens only the verified test channel and denies mixed configuration', () => {
    expect(pilotConfigurationErrors(fixture7602)).toEqual([]);
    for (const path of ['/retell/eventos','/retell/tools/enviar-link-pago','/api/webhooks/payments/stripe/sandbox'])
      expect(pilotPathAllowed(path,'POST',fixture7602)).toBe(true);
    for (const path of ['/api/webhooks/payments/stripe','/retell/tools/agendar-seguimiento','/api/cron/central-carga-enrollment'])
      for (const method of ['GET','POST']) expect(pilotPathAllowed(path,method,fixture7602)).toBe(false);
    expect(pilotPathAllowed('/api/cron/call-appointments','GET',fixture7602)).toBe(true);
    expect(pilotPathAllowed('/api/cron/call-appointments','POST',fixture7602)).toBe(false);
    for (const [key,value] of Object.entries({STUDYX_WHATSAPP_PUBLIC_ENABLED:'true', STUDYX_LEGACY_ROUTES_OWNER:'true',
      PAYMENT_LINK_ENVIRONMENT:'live',STRIPE_WEBHOOK_SECRET:'live',STRIPE_SANDBOX_SECRET_KEY:'other',
      CENTRAL_CARGA_BONUS_ENABLED:'true',CENTRAL_CARGA_SANDBOX_LIVE_UNTIL:'2027-01-01T00:00:00Z',
      CENTRAL_CARGA_ENVIRONMENT:'live',GOOGLE_SHEETS_TAB_NAME:'Sales',GOOGLE_SHEETS_SPREADSHEET_ID:'other',
      STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:'{}',XENDRA_CALL_URL:'https://example.org',BOTPRESS_MANAGED_EGRESS_TOKEN:'other'}))
      expect(pilotConfigurationErrors({...fixture7602,[key]:value})).toContain(key);
  });

  it.skipIf(!db).each([false, true])('isolates the sender, signed events and enrollment with bonus=%s',async (withBonus) => {
    const abort = new Error('rollback fixture');
    // Keep all data inside the loopback transaction, including the operator SQL.
    await expect(db!.begin(async tx => {
      const w = pin.workspaceId;
      const [previous] = await tx`INSERT INTO contacts(phone,channel_origin,summary) VALUES('+12025550199','whatsapp','Private history') RETURNING id`;
      await tx`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${w},${previous.id},'whatsapp')`;
      await tx`SELECT studyx_private.whatsapp_route_create(${w},'503','601','meta')`;
      const [oldThread] = await tx`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
        VALUES(${previous.id},'whatsapp_cloud','503:601','whatsapp',${sender}) RETURNING id`;
      await tx`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
        VALUES(${w},'503','601',${sender},${previous.id},${oldThread.id})`;
      const [other] = await tx`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${previous.id},'whatsapp',${oldThread.id}) RETURNING id`;
      await tx`SELECT set_config('pilot.tester',${phone},true)`;
      await tx.unsafe(block);
      await tx.unsafe(block);
      for (const [k,v] of Object.entries(fixture7602)) vi.stubEnv(k,v);
      await tx`SET LOCAL ROLE orchestrator_role`;
      expect(await pilotOwnershipReady(tx)).toBe(true);
      expect(await pilotOwnershipReady(tx,{...process.env,STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION:'2'})).toBe(false);
      const messages = [sender,'12025550199'].map(from => {
        const id = 'wamid.'+randomUUID();
        return { kind:'message' as const, message_id:id,status:'' as const,occurred_at:new Date().toISOString(),
          payload:{message:{id,from,type:'text',text:{body:'Hola'}}}};
      });
      await captureWhatsAppWebhookBatch('studyx',{businessAccountId:pin.wabaId,phoneNumberId:pin.phoneNumberId},messages,tx);
      const captures = await tx`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE phone_number_id=${pin.phoneNumberId}`;
      expect(captures).toHaveLength(1);
      const target = await resolveDirectWhatsAppTarget(tx,pin,captures[0].id,1);
      expect(target.contact).toMatchObject({id:pin.contactId,phone,summary:null});
      const input={workspaceId:w,contactId:pin.contactId,conversationId:target.conversation_id};
      const [policy] = await tx`SELECT studyx_private.whatsapp_pilot_conversation_allowed(
        ${w},${pin.contactId},${target.conversation_id},${tx.json(JSON.parse(fixture7602.STUDYX_WHATSAPP_PILOT_SCOPE_JSON))}::jsonb,'followup') AS mine,
        studyx_private.whatsapp_pilot_conversation_allowed(${w},${previous.id},${other.id},${tx.json(JSON.parse(fixture7602.STUDYX_WHATSAPP_PILOT_SCOPE_JSON))}::jsonb,'followup') AS other`;
      expect(policy).toEqual({mine:true,other:false});
      expect(await isDirectCallDestinationAllowed(tx,input,phone,randomUUID())).toBe(true);
      expect(await isDirectCallDestinationAllowed(tx,input,'+12025550199',randomUUID())).toBe(false);
      expect(await isDirectCallDestinationAllowed(tx,{...input,contactId:previous.id,conversationId:other.id},phone,randomUUID())).toBe(false);
      await tx`RESET ROLE`;
      const [offer] = await tx`SELECT id,code FROM offerings WHERE workspace_id=${w} AND status='active' LIMIT 1`;
      for(const [cid,conv] of [[previous.id,other.id],[pin.contactId,target.conversation_id]]){
        const mine = cid===pin.contactId;
        const [message] = await tx`INSERT INTO messages(contact_id,conversation_id,direction,content,conversation_seq)
          VALUES(${cid},${conv},'inbound','Llamame ahora',1) RETURNING id`;
        await tx`INSERT INTO conversation_sales_context_states_v1 (workspace_id,conversation_id,contact_id,selected_offering_code)
          VALUES(${w},${conv},${cid},${offer.code})`;
        const [call] = await tx`INSERT INTO call_sessions(workspace_id,contact_id,conversation_id,source_turn_id,consent_source_message_id,context_snapshot,context_hash,prompt_version,status,request_idempotency_key,provider,destination_phone_e164)
          VALUES(${w},${cid},${conv},${message.id},${message.id},'{}',decode(repeat('ab',32),'hex'),'test','dispatching',${randomUUID()},'retell',${phone}) RETURNING id`;
        expect(await ownsPrivate7602Operation(tx,call.id,'call')).toBe(mine);
        if(mine) expect((await loadCallIntakeReadinessV1(cid,conv,tx,{forUpdate:true})).intake.telefono).toBe(phone);
        const [pay] = await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,source_conversation_id,provider,amount,currency,environment,status,checkout_mode,plan_code,idempotency_key,created_at)
          VALUES(${w},${cid},${offer.id},${conv},'stripe',360,'USD','test','reserved','payment','one_time',${randomUUID()},'2026-12-17T12:00:00Z') RETURNING id`;
        await tx`SET LOCAL ROLE orchestrator_role`;
        expect(await isPilotPaymentEffectAllowed(tx,{paymentId:pay.id,contactId:cid,workspaceId:w},'enrollment')).toBe(mine);
        await tx`RESET ROLE`;
        const bonusCode = 'COURSE-' + randomUUID().slice(0,8);
        if (mine && withBonus) {
          const [bonus] = await tx`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
            VALUES(${w},${bonusCode},'Bonus','course','active','bonus','free') RETURNING id`;
          const [promo] = await tx`INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
            VALUES(${w},${'promo-'+randomUUID().slice(0,8)},${offer.id},ARRAY['text']::text[],true) RETURNING id,promotion_code`;
          await tx`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
            VALUES(${promo.id},${w},${bonus.id},1)`;
          await tx`INSERT INTO payment_bonus_offerings(payment_id,promotion_id,offering_id,promotion_code_snapshot,
            offering_code_snapshot,offering_display_name_snapshot,position)
            VALUES(${pay.id},${promo.id},${bonus.id},${promo.promotion_code},${bonusCode},'Bonus',1)`;
        }
        const stripe = new Stripe('sk_test_validation_only');
        const secret = fixture7602.STRIPE_SANDBOX_WEBHOOK_SECRET;
        const payload=JSON.stringify({id:'evt_'+randomUUID(),type:'checkout.session.completed',livemode:false,data:{object:{
          id:'cs_test_'+randomUUID(),livemode:false,client_reference_id:pay.id,payment_status:'paid',mode:'payment',amount_total:36000,currency:'usd'}}});
        const signed=stripe.webhooks.generateTestHeaderString({payload,secret});
        // recordPaymentEvent opens its own transaction. Reuse the outer fixture.
        const dbInTx=new Proxy(tx,{get(t,k){return k==='begin'?((fn:(sql:postgres.TransactionSql)=>unknown)=>fn(tx)):Reflect.get(t,k);}}) as unknown as postgres.Sql;
        if (mine) {
          const [legacy]=await tx`INSERT INTO sheet_projection_rows(workspace_id,projection_key,projection_type,
              spreadsheet_id,tab_name,row_number,payload,payload_hash,state,projected_at)
            VALUES(${w},${'lead:'+w+':'+previous.id},'lead','other-sheet','Other',2,'{}',repeat('b',64),'projected',now()) RETURNING *`;
          await tx`SET LOCAL ROLE orchestrator_role`;
          const voice = new PostgresRetellContactToolStore(dbInTx);
          const saved=await voice.saveCorrelatedContact({callId:call.id,workspaceSlug:'studyx',nombre:'Test',
            apellido:'Local',email:'student@example.org',sheets:{spreadsheetId:'test-sheet',tabName:'Piloto 7602'}});
          expect(saved.projected).toBe(true);
          const sent:unknown[]=[];
          await flushSheetProjections({worker_id:'pilot-sheets'},{
            sql:dbInTx,provider:{updateRow:async input=>{sent.push(input);}},
          });
          expect(sent).toMatchObject([{tabName:'Piloto 7602',contactId:cid,values:{telefono:phone}}]);
          expect((await tx`SELECT * FROM sheet_projection_rows WHERE id=${legacy.id}`)[0]).toEqual(legacy);
        } else {
          await tx`SET LOCAL ROLE orchestrator_role`;
          const store = new PostgresCallStore(dbInTx);
          await expect(store.resolveRetellCall({providerCallId:'retell_foreign',metadata:{internalCallId:call.id}})).rejects.toThrow();
          expect((await tx`SELECT provider_call_id FROM call_sessions WHERE id=${call.id}`)[0].provider_call_id).toBeNull();
        }
        for (let n=0;n<2;n++) {
          const result=await processStripeWebhook(payload,signed,{db:dbInTx,stripe,webhookSecret:secret,expectedEnvironment:'test'});
          if(mine) expect(result.verifiedPaymentId).toBe(pay.id);
          else expect(result.body.outcome).toBe('other_line');
        }
        await tx`RESET ROLE`;
        expect((await tx`SELECT status,pilot_quarantined_at FROM payments WHERE id=${pay.id}`)[0]).toMatchObject({
          status:mine?'paid':'reserved',pilot_quarantined_at:null});
        expect(await tx`SELECT id FROM fulfillment_jobs WHERE payment_id=${pay.id}`).toHaveLength(mine?1:0);
        const requests: Record<string, unknown>[] = [];
        const enroll = () => runEnrollmentWorker({scoped:true,payment_id:pay.id,limit:1},{
          sql:dbInTx,now:()=>Date.parse('2026-12-18T12:00:00Z'),
          fetchImpl:async (_url,init) => {
            requests.push(JSON.parse(String(init?.body)));
            return Response.json({payment_id:pay.id,enrollment_id:'local',student_id:'stud',enrollment_status:'active',
              ...(withBonus ? {bonus_enrollments:[{offering_code:bonusCode,enrollment_status:'active'}]} : {}),
              student_was_created:true,access:{login_email:'student@example.org',welcome_sent:true},
              created_at:'2026-12-18T12:00:00Z'},{status:201});
          },
        });
        if (mine) {
          await tx`UPDATE contacts SET name='Test Local',email='student@example.org' WHERE id=${cid}`;
          await tx`UPDATE payments SET paid_at='2026-12-18T11:59:00Z' WHERE id=${pay.id}`;
          await tx`SET LOCAL ROLE orchestrator_role`;
          const result=await enroll();
          expect(result.completed).toBe(1);
          await enroll();
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({environment:'live',student:{phone}});
          if (withBonus) {
            expect(requests[0]).toMatchObject({schema_version:2,bonus_offerings:[{code:bonusCode}]});
            expect(await tx`SELECT offering_code FROM central_bonus_enrollment_items WHERE payment_id=${pay.id}`)
              .toMatchObject([{offering_code:bonusCode}]);
          }
          expect(JSON.stringify(requests[0])).not.toContain(pin.internalKey);
          const notifications:string[]=[];
          for (let pass=0;pass<2;pass++) await dispatchNotifications(pay.id,{
            db:dbInTx,sender:async input=>{
              notifications.push(input.text);
              return {outcome:'sent',channel:'whatsapp',providerMessageId:'test-sent',deliveryId:null,reason:null};
            },generateNarrative:async()=>{throw Error('unexpected narrative');},
          });
          await tx`RESET ROLE`;
          expect(notifications.filter(text=>text.includes(fixture7602.POST_SALE_CAMPUS_URL))).toHaveLength(1);
        } else {
          await expect(enroll()).rejects.toThrow('PILOT_PAYMENT_SCOPE_REQUIRED');
          expect(requests).toHaveLength(0);
        }
      }
      await tx.unsafe(block);
      expect((await tx`SELECT summary FROM contacts WHERE id=${previous.id}`)[0].summary).toBe('Private history');
      expect((await tx`SELECT status FROM conversations WHERE id=${other.id}`)[0].status).toBe('open');
      throw abort;
    })).rejects.toBe(abort);
  });
});
