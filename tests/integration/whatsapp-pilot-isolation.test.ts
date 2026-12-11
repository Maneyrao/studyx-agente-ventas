import { reserveStripeVerificationLink } from '@/features/payments/application/reserve-payment-link';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import { jsonbParam } from '@/lib/db/json';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { dispatchCall } from '@/features/calls/application/dispatch-call';
import { enqueueLeadProjection } from '@/lib/services/projection.service';
import { createCheckout } from '@/features/payments/application/create-checkout';
import { reconcileDirectWhatsAppReceipt, sendAuthorizedWhatsAppParts } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { isPilotCaptureAllowed, isPilotConversationAllowed, isPilotEffectAllowed, quarantinePilotEffectQueue, isPilotOutboundQuarantined, isPilotProjectionEffectAllowed, isPilotPaymentEffectAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { createDirectWhatsAppProcessors } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppScopedIdentity } from '@/features/messaging/adapters/postgres-whatsapp-scoped-identity';
import { normalizeDirectWhatsAppMediaCapture } from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import type { WhatsAppWebhookEvent } from '@/features/messaging/adapters/whatsapp-webhook';
import type { DbClient } from '@/lib/db/types';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); });
afterEach(() => vi.unstubAllEnvs());
const participant = '15555550123', foreign = '19995550123';
async function fixture(test: (f: { db: DbClient; scope: { workspaceId: string; wabaId: string; phoneNumberId: string }; jobs: PostgresWhatsAppInboxJobs; capture: (sender: string, kind?: 'message' | 'status') => Promise<string>; configure: () => void }) => Promise<void>) {
  const rollback = new Error('fixture rollback');
  try {    
await clients[0].begin(async db => {
      const slug = `pilot-${randomUUID()}`;
      const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Pilot isolation') RETURNING id`;
      const scope = { workspaceId: String(w.id), wabaId: '123456789', phoneNumberId: '234567890' };
      await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
      const configure = () => { vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true'); vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ ...scope, participantPhoneE164: '+' + participant, allowedEffects: ['turn', 'message', 'media'] })); };
      vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
      configure();
      const capture = async (sender: string, kind: 'message' | 'status' = 'message') => {
        const messageId = `wamid.${randomUUID()}`;
        await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind, message_id: messageId, status: kind === 'status' ? 'delivered' : '', occurred_at: new Date().toISOString(), payload: kind === 'message' ? { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } : { id: messageId, status: 'delivered' } } as WhatsAppWebhookEvent], db);
        const [row] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`; return String(row.id);
      };
      await test({ db, scope, jobs: new PostgresWhatsAppInboxJobs(db, scope), capture, configure }); throw rollback;
    });  
} catch (e) { if (e !== rollback) throw e; }
}
run('durable exact participant pilot isolation', () => {
  it('mixed batch never claims or consumes third-party attempts, while allowed work progresses', () => fixture(async ({ db, scope, jobs, capture }) => {
    const denied = await capture(foreign); const allowed = await capture(participant);
    const job = await jobs.claim('mixed', 1000); expect(job?.captureId).toBe(allowed); await jobs.finish(job!);
    expect(await jobs.claim('mixed', 1000)).toBeNull(); expect(await jobs.nextDueInMs()).toBeNull();
    const [row] = await db`SELECT i.pilot_quarantined_at,coalesce(j.attempts,0) AS attempts FROM studyx_private.whatsapp_webhook_inbox i LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=i.id WHERE i.id=${denied}::uuid`;
    expect(row.pilot_quarantined_at).not.toBeNull(); expect(row.attempts).toBe(0);
    expect(await isPilotCaptureAllowed(db, { ...scope, wabaId: '999' }, allowed)).toBe(false);
  }));
  it('capture-only then enabling never releases old captures even for the permitted participant', () => fixture(async ({ db, scope, jobs, capture, configure }) => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'false'); const id = await capture(participant); configure();
    expect(await jobs.claim('enabled-later', 1000)).toBeNull(); expect(await jobs.nextDueInMs()).toBeNull();
    expect(await isPilotCaptureAllowed(db, scope, id)).toBe(false);
    const [row] = await db`SELECT pilot_eligible_at,pilot_quarantined_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${id}::uuid`;
    expect(row.pilot_eligible_at).toBeNull(); expect(row.pilot_quarantined_at).not.toBeNull();
  }));
  it('missing restriction cannot release foreign backlog, and statuses without sender still reconcile', () => fixture(async ({ jobs, capture }) => {
    await capture(foreign); vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '');
    const receipt = await capture('', 'status'); const job = await jobs.claim('receipt', 1000); expect(job?.captureId).toBe(receipt); expect(job?.kind).toBe('status'); await jobs.finish(job!);
    expect(await jobs.claim('no-backlog', 1000)).toBeNull(); expect(await jobs.nextDueInMs()).toBeNull();
  }));
  it('recovered leased work is durably held before another claim and cannot generate', () => fixture(async ({ db, scope, jobs, capture, configure }) => {
    const id = await capture(participant); const job = (await jobs.claim('old', 1000))!;
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '{}'); expect(await jobs.nextDueInMs()).toBeNull(); configure();
    expect(await jobs.claim('new', 1000)).toBeNull(); expect(await isPilotCaptureAllowed(db, scope, id)).toBe(false);
    const generate = vi.fn(); const ports = { owns: () => isPilotCaptureAllowed(db, scope, id), coalesce: generate, confirmed: generate, claim: generate, run: generate, deliver: generate, receipt: generate };
    expect(await createDirectWhatsAppProcessors(ports).processCapture(job)).toMatchObject({ outcome: 'held', reason: 'OWNERSHIP_NOT_CONFIRMED' }); expect(generate).not.toHaveBeenCalled();
    const [row] = await db`SELECT attempts,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${id}::uuid`;
    expect(row.attempts).toBe(1); expect(row.state).toBe('held');
  }));
  it('persisted full identity allows its recipient, denies foreign overrides and absent phone proof', () => fixture(async ({ db, scope, capture }) => {
    const id = await capture(participant); const identity = (await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, id))!;
    const [conversation] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const input = { workspaceId: scope.workspaceId, contactId: identity.contactId, conversationId: String(conversation.id) };
    expect(await isPilotConversationAllowed(db, input, participant, 'message')).toBe(true);
    expect(await isPilotConversationAllowed(db, input, foreign, 'message')).toBe(false);
    expect(await isPilotConversationAllowed(db, input, participant, 'call')).toBe(false);
    await db`UPDATE studyx_private.whatsapp_routes SET owner='botpress',revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`;
    expect(await isPilotEffectAllowed(db,input,'call')).toBe(true);
    await db`UPDATE studyx_private.whatsapp_routes SET owner='meta',revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`;
    const [sqlPolicy] = await db`SELECT studyx_private.whatsapp_pilot_conversation_allowed(${input.workspaceId}::uuid,${input.contactId}::uuid,${input.conversationId}::uuid,${jsonbParam(db,JSON.parse(process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON!))},'followup') AS allowed`;
    expect(sqlPolicy.allowed).toBe(false);
    const [allowedPolicy]=await db`SELECT studyx_private.whatsapp_pilot_conversation_allowed(${input.workspaceId}::uuid,${input.contactId}::uuid,${input.conversationId}::uuid,${jsonbParam(db,JSON.parse(process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON!))},'message') AS allowed`;
    expect(allowedPolicy.allowed).toBe(true);
    await db`UPDATE contacts SET phone='+' || ${foreign} WHERE id=${identity.contactId}::uuid`;
    expect(await isPilotConversationAllowed(db, input, participant, 'message')).toBe(false);
  }));
  it('revoked ownership and disabled ingress deny already persisted conversations', () => fixture(async ({ db, scope, capture }) => {
    const id = await capture(participant); const identity = (await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, id))!;
    const [c] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const input = { workspaceId: scope.workspaceId, contactId: identity.contactId, conversationId: String(c.id) };
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'false');
    expect(await isPilotConversationAllowed(db, input, participant, 'message')).toBe(false);
    expect(await isPilotCaptureAllowed(db, scope, id)).toBe(false);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    await db`UPDATE studyx_private.whatsapp_routes SET owner='paused',revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`;
    expect(await isPilotConversationAllowed(db, input, participant, 'message')).toBe(false);
    expect(await isPilotCaptureAllowed(db, scope, id)).toBe(false);
  }));
  it('rejects foreign media before loading or interpreting it', () => fixture(async ({ db, scope, capture }) => {
    const id = await capture(foreign); const fetchImpl = vi.fn();
    await expect(normalizeDirectWhatsAppMediaCapture(scope, id, 1, { db, fetchImpl })).rejects.toThrow('WHATSAPP_MEDIA_NOT_AUTHORIZED'); expect(fetchImpl).not.toHaveBeenCalled();
  }));
  it('independent effect permissions quarantine queued providers before attempts and never revive', () => fixture(async ({ db, scope, capture }) => {
    const id = await capture(participant); const identity = (await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, id))!;
    const [c] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const input = { workspaceId: scope.workspaceId, contactId: identity.contactId, conversationId: String(c.id) };
    for (const effect of ['call', 'payment', 'enrollment', 'post_sale', 'projection'] as const) expect(await isPilotEffectAllowed(db, input, effect)).toBe(false);
    const [offering] = await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
   VALUES(${scope.workspaceId}::uuid,'PILOT-TEST','Test','course','active','Test','fixed',360,'USD','one_time') RETURNING id`;
    const [p] = await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,provider,environment,checkout_mode,idempotency_key,source_conversation_id)
   VALUES(${scope.workspaceId}::uuid,${identity.contactId}::uuid,${offering.id}::uuid,360,'USD','fake','test','payment',${randomUUID()},NULL) RETURNING id`;
    await db`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES(${p.id}::uuid,${scope.workspaceId}::uuid)`;
    await db`INSERT INTO post_sale_notifications(payment_id,kind) VALUES(${p.id}::uuid,'payment_received')`;
    await db`INSERT INTO sheet_projection_rows(projection_key,workspace_id,projection_type,spreadsheet_id,tab_name,row_number,payload,payload_hash)
   VALUES(${'lead:' + scope.workspaceId + ':' + identity.contactId},${scope.workspaceId}::uuid,'lead','fake','Test',2,'[]',${'0'.repeat(64)})`;
    for (const effect of ['enrollment', 'projection', 'post_sale'] as const) await quarantinePilotEffectQueue(db, effect);
    const provider = { createCheckoutSession: vi.fn() };
    await expect(createCheckout(db as Parameters<typeof createCheckout>[0], { payment_id: String(p.id) }, { provider })).rejects.toThrow('PILOT_SCOPE_DENIED');
    expect(provider.createCheckoutSession).not.toHaveBeenCalled();
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ ...scope, participantPhoneE164: '+' + participant, allowedEffects: ['turn', 'message', 'enrollment', 'projection', 'post_sale', 'payment'] }));
    await expect(createCheckout(db as Parameters<typeof createCheckout>[0], { payment_id: String(p.id) }, { provider })).rejects.toThrow('PILOT_SCOPE_DENIED');
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '');
    for (const effect of ['enrollment', 'projection', 'post_sale'] as const) await quarantinePilotEffectQueue(db, effect);
    const [job] = await db`SELECT status,attempt_count,pilot_quarantined_at FROM fulfillment_jobs WHERE payment_id=${p.id}::uuid`;
    const [sheet] = await db`SELECT id,state,attempt_count,pilot_quarantined_at FROM sheet_projection_rows WHERE workspace_id=${scope.workspaceId}::uuid`;
    const [post] = await db`SELECT status,dispatch_attempts,pilot_quarantined_at FROM post_sale_notifications WHERE payment_id=${p.id}::uuid`;
    const [payment] = await db`SELECT status,pilot_quarantined_at FROM payments WHERE id=${p.id}::uuid`;
    expect(job).toMatchObject({ status: 'pending', attempt_count: 0 }); expect(sheet).toMatchObject({ state: 'pending', attempt_count: 0 });
    expect(post).toMatchObject({ status: 'pending', dispatch_attempts: 0 }); expect(payment.status).toBe('reserved'); expect(payment.pilot_quarantined_at).not.toBeNull();
    expect(job.pilot_quarantined_at).not.toBeNull();expect(sheet.pilot_quarantined_at).not.toBeNull();expect(post.pilot_quarantined_at).not.toBeNull();
    const replay=await enqueueLeadProjection({workspaceId:scope.workspaceId,contactId:identity.contactId,spreadsheetId:'fake',tabName:'Test',nombre:'Test',apellido:'Test',telefono:participant,email:'test@example.test',cursoInteres:'Test',plan:'monthly_12',sourceOrder:10,sourceKey:'fresh',ultimaSenal:'test',traceId:randomUUID()},{sql:db});
    expect(replay?.changed).toBe(false);
    const [unchanged]=await db`SELECT payload,pilot_quarantined_at,attempt_count FROM sheet_projection_rows WHERE workspace_id=${scope.workspaceId}::uuid`;
    const projection={projectionRowId:String(sheet.id),workspaceId:scope.workspaceId,contactId:identity.contactId,spreadsheetId:'fake',tabName:'Test',rowNumber:2};
    for(const denied of [projection,{...projection,projectionRowId:randomUUID()},{...projection,workspaceId:randomUUID()},{...projection,contactId:randomUUID()},{...projection,spreadsheetId:'crossed'}])expect(await isPilotProjectionEffectAllowed(db,denied)).toBe(false);
    expect(unchanged.payload).toEqual([]);expect(unchanged.pilot_quarantined_at).not.toBeNull();expect(unchanged.attempt_count).toBe(0);
    // An expired lease may represent a lost provider response. Hold its eligibility,
    // retaining the lease owner, financial state and attempt count for manual review.
    await db`UPDATE fulfillment_jobs SET status='leased',attempt_count=1,leased_by='old',lease_until=now()-interval '1 minute' WHERE payment_id=${p.id}::uuid`;
    await quarantinePilotEffectQueue(db,'enrollment');
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+participant,allowedEffects:['turn','enrollment']}));
    await quarantinePilotEffectQueue(db,'enrollment');
    const [held]=await db`SELECT status,attempt_count,leased_by,pilot_quarantined_at,lease_until<now() AS expired FROM fulfillment_jobs WHERE payment_id=${p.id}::uuid`;
    expect(held).toMatchObject({status:'leased',attempt_count:1,leased_by:'old',expired:true});
    const claimed=await db`SELECT payment_id FROM claim_fulfillment_jobs('new',100,120)`;
    expect(claimed.map(row=>row.payment_id)).not.toContain(p.id);
    expect(await db`SELECT id FROM claim_sheet_projection_rows('new',100,120) WHERE workspace_id=${scope.workspaceId}::uuid`).toHaveLength(0);
    expect(held.pilot_quarantined_at).not.toBeNull();
  }));
  it('never dispatches a reserved call to an alternate third-party phone',()=>fixture(async({db,scope,capture})=>{
    const id=await capture(participant);const identity=(await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope,id))!;
    const [c]=await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const [m]=await db`INSERT INTO messages(contact_id,conversation_id,direction,content) VALUES(${identity.contactId}::uuid,${c.id}::uuid,'inbound','Call request') RETURNING id`;
    const callId=randomUUID();
    await db`INSERT INTO call_sessions(id,workspace_id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,destination_phone_e164,consent_source_message_id,context_snapshot,context_hash,prompt_version)
      VALUES(${callId}::uuid,${scope.workspaceId}::uuid,${m.id}::uuid,${identity.contactId}::uuid,${c.id}::uuid,'telegram_sandbox',${randomUUID()},'requested',${'+'+foreign},${m.id}::uuid,'{}',decode(${'0'.repeat(64)},'hex'),'test')`;
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+participant,allowedEffects:['turn','call']}));
    const nested={begin:async(fn:(tx:DbClient)=>Promise<unknown>)=>fn(db)} as unknown as ConstructorParameters<typeof PostgresCallStore>[0];
    const provider={placeCall:vi.fn(),findCallByInternalId:vi.fn(),cancelCall:vi.fn()};
    expect(await dispatchCall({callId,workerId:'denied'},{store:new PostgresCallStore(nested),provider})).toEqual({status:'busy',providerCallId:null});
    expect(provider.placeCall).not.toHaveBeenCalled();expect(provider.findCallByInternalId).not.toHaveBeenCalled();
    const [row]=await db`SELECT status,dispatch_lease_until FROM call_sessions WHERE id=${callId}::uuid`;
    expect(row.status).toBe('requested');expect(row.dispatch_lease_until).toBeNull();
  }));
  it('senderless signed receipts reconcile by account and send, while uncertain sends never retry', () => fixture(async ({ db, scope, capture }) => {
    const id = await capture(participant); const identity = (await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, id))!;
    const [c] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const [m] = await db`INSERT INTO messages(contact_id,conversation_id,direction,content) VALUES(${identity.contactId}::uuid,${c.id}::uuid,'outbound','Test') RETURNING id`;
    const wamid = 'wamid.' + randomUUID(), traceId = randomUUID(), token = randomUUID();
    await db`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,revision,route_token,destination,provider_message_id,accepted_at)
   VALUES(${m.id}::uuid,1,${traceId}::uuid,${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},1,${token}::uuid,${participant},${wamid},now())`;
    await captureWhatsAppWebhookBatch(process.env.BUSINESS_WORKSPACE_SLUG!, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'status', message_id: wamid, status: 'delivered', occurred_at: new Date().toISOString(), payload: { id: wamid, status: 'delivered', recipient_id: participant } }], db);
    const [r] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid}`;
    const report = vi.fn(); vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '');
    expect(await reconcileDirectWhatsAppReceipt({ ...scope, wabaId: '999' }, String(r.id), { db, recordReport: report })).toBe(0);
    const [untouched] = await db`SELECT delivered_at,receipt_applied_status FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${m.id}::uuid AND attempt=1`;
    expect(untouched).toEqual({ delivered_at: null, receipt_applied_status: null });
    expect(await reconcileDirectWhatsAppReceipt(scope, String(r.id), { db, recordReport: report })).toBe(1);
    const [confirmed] = await db`SELECT workspace_id,waba_id,phone_number_id,provider_message_id,delivered_at,receipt_applied_status
      FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${m.id}::uuid AND attempt=1`;
    expect(confirmed).toMatchObject({ workspace_id: scope.workspaceId, waba_id: scope.wabaId, phone_number_id: scope.phoneNumberId,
      provider_message_id: wamid, receipt_applied_status: 'delivered' });
    expect(confirmed.delivered_at).not.toBeNull();
    // This fixture has no canonical delivery/origin: reconciliation persists
    // exact signed evidence without inventing a delivery report or a send.
    expect(await db`SELECT id FROM outbound_deliveries WHERE message_id=${m.id}::uuid`).toHaveLength(0);
    expect(report).not.toHaveBeenCalled();
    await db`UPDATE studyx_private.whatsapp_direct_attempts SET accepted_at=NULL,provider_message_id=NULL,delivered_at=NULL WHERE outbound_id=${m.id}::uuid`;
    const sendText = vi.fn(); const channel = { provider: 'whatsapp_cloud' as const, channel: 'whatsapp' as const, integrationId: scope.wabaId + ':' + scope.phoneNumberId, maxTextLength: 4096, sendText, sendDocument: vi.fn(), sendImage: vi.fn(), signalTyping: vi.fn() };
    expect(await sendAuthorizedWhatsAppParts({ scope, revision: 1, traceId, parts: [{ id: String(m.id), attempt: 1 }] }, { db, channel })).toEqual([{ outboundId: String(m.id), outcome: 'uncertain' }]); expect(sendText).not.toHaveBeenCalled();
  }));
  it('effect authority rejects unresolved and crossed persisted origins while preserving positive Botpress',()=>fixture(async({db,scope,capture})=>{
    const id=await capture(participant);const identity=(await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope,id))!;
    const [c]=await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const input={workspaceId:scope.workspaceId,contactId:identity.contactId,conversationId:String(c.id)};
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id) VALUES(${scope.workspaceId}::uuid,${c.id}::uuid,${identity.contactId}::uuid)`;
    for(const invalid of [{...input,conversationId:randomUUID()},{...input,contactId:randomUUID()},{...input,workspaceId:randomUUID()},{...input,conversationId:null}])expect(await isPilotEffectAllowed(db,invalid,'payment')).toBe(false);
    await expect(reserveStripeVerificationLink(db,{workspace_id:scope.workspaceId,contact_id:identity.contactId,conversation_id:String(c.id),offering_id:randomUUID(),idempotency_key:randomUUID(),payment_link_url:'https://buy.stripe.com/test_fake'})).rejects.toThrow('PILOT_SCOPE_DENIED');
    await db`UPDATE studyx_private.whatsapp_routes SET owner='botpress',revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`;
    expect(await isPilotEffectAllowed(db,input,'payment')).toBe(true);
    const [offering]=await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval) VALUES(${scope.workspaceId}::uuid,'VERIFY','Test','course','active','Test','fixed',360,'USD','one_time') RETURNING id`;
    const verified=await reserveStripeVerificationLink(db,{workspace_id:scope.workspaceId,contact_id:identity.contactId,conversation_id:String(c.id),offering_id:String(offering.id),idempotency_key:randomUUID(),payment_link_url:'https://buy.stripe.com/internal-verification'});
    expect(verified.status).toBe('reserved');
    expect(await isPilotEffectAllowed(db,{...input,conversationId:null},'payment')).toBe(true);
    await db`INSERT INTO conversations(contact_id,channel,channel_thread_id,status) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid,'closed')`;
    expect(await isPilotEffectAllowed(db,{...input,conversationId:null},'payment')).toBe(false);
  }));
  it('legacy binding proves exactly one workspace even when the contact belongs to two active workspaces',()=>fixture(async({db,scope})=>{
    const [other]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${'cross-'+randomUUID()},'Other') RETURNING id`;
    const [contact]=await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+foreign},'whatsapp') RETURNING id`;
    for(const workspace of [scope.workspaceId,String(other.id)])await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspace}::uuid,${contact.id}::uuid)`;
    const integration='legacy-'+randomUUID();
    const [thread]=await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata) VALUES(${contact.id}::uuid,'botpress',${integration},'whatsapp',${randomUUID()},${jsonbParam(db,{bot_phone_number_id:'345678901'})}) RETURNING id`;
    const [c]=await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${contact.id}::uuid,'whatsapp',${thread.id}::uuid) RETURNING id`;
    const input={workspaceId:scope.workspaceId,contactId:String(contact.id),conversationId:String(c.id)};
    expect(await isPilotEffectAllowed(db,input,'payment')).toBe(false);
    await db`INSERT INTO channel_account_thread_bindings(workspace_id,contact_id,provider,integration_id,channel,bot_phone_number_id,canonical_thread_id,reason) VALUES(${scope.workspaceId}::uuid,${contact.id}::uuid,'botpress',${integration},'whatsapp','345678901',${thread.id}::uuid,'verified test account')`;
    expect(await isPilotEffectAllowed(db,input,'payment')).toBe(true);
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id) VALUES(${other.id}::uuid,${c.id}::uuid,${contact.id}::uuid)`;
    expect(await isPilotEffectAllowed(db,{...input,workspaceId:String(other.id)},'payment')).toBe(false);
  }));
  it('existing financial payment source cannot authorize unknown, crossed, Meta or held obligations',()=>fixture(async({db,scope,capture})=>{
    const [other]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${'financial-'+randomUUID()},'Other') RETURNING id`;
    const [contact]=await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+foreign},'whatsapp') RETURNING id`;
    for(const workspace of [scope.workspaceId,String(other.id)])await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspace}::uuid,${contact.id}::uuid)`;
    const [c]=await db`INSERT INTO conversations(contact_id,channel) VALUES(${contact.id}::uuid,'whatsapp') RETURNING id`;
    const [o]=await db`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval) VALUES(${scope.workspaceId}::uuid,'FINANCIAL','Test','active','Test','fixed',360,'USD','one_time') RETURNING id`;
    const reserve=async(contactId:string,conversationId:string)=>{
      const [p]=await db`INSERT INTO payments(workspace_id,contact_id,offering_id,source_conversation_id,amount,currency,provider,environment,checkout_mode,idempotency_key) VALUES(${scope.workspaceId}::uuid,${contactId}::uuid,${o.id}::uuid,${conversationId}::uuid,360,'USD','fake','test','payment',${randomUUID()}) RETURNING id`;
      return {paymentId:String(p.id),workspaceId:scope.workspaceId,contactId};
    };
    const valid=await reserve(String(contact.id),String(c.id));
    expect(await isPilotEffectAllowed(db,{workspaceId:scope.workspaceId,contactId:String(contact.id),conversationId:String(c.id)},'enrollment')).toBe(false);
    expect(await isPilotPaymentEffectAllowed(db,valid,'enrollment')).toBe(true);
    for(const invalid of [{...valid,paymentId:randomUUID()},{...valid,workspaceId:String(other.id)},{...valid,contactId:randomUUID()}])expect(await isPilotPaymentEffectAllowed(db,invalid,'enrollment')).toBe(false);
    await db`UPDATE payments SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${valid.paymentId}::uuid`;
    expect(await isPilotPaymentEffectAllowed(db,valid,'enrollment')).toBe(false);
    const id=await capture(participant),identity=(await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope,id))!;
    const [meta]=await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    expect(await isPilotPaymentEffectAllowed(db,await reserve(String(contact.id),String(meta.id)),'enrollment')).toBe(false);
    expect(await isPilotPaymentEffectAllowed(db,await reserve(identity.contactId,String(meta.id)),'enrollment')).toBe(false);
    const integration='financial-'+randomUUID();
    const [thread]=await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata) VALUES(${contact.id}::uuid,'botpress',${integration},'whatsapp',${randomUUID()},${jsonbParam(db,{bot_phone_number_id:'456789012'})}) RETURNING id`;
    await db`UPDATE conversations SET channel_thread_id=${thread.id}::uuid WHERE id=${c.id}::uuid`;
    await db`INSERT INTO channel_account_thread_bindings(workspace_id,contact_id,provider,integration_id,channel,bot_phone_number_id,canonical_thread_id,reason) VALUES(${other.id}::uuid,${contact.id}::uuid,'botpress',${integration},'whatsapp','456789012',${thread.id}::uuid,'verified different workspace')`;
    expect(await isPilotPaymentEffectAllowed(db,await reserve(String(contact.id),String(c.id)),'enrollment')).toBe(false);
  }));
  it.each(['business','call'] as const)('financial source rejects conflicting canonical %s ownership without any transport binding',kind=>fixture(async({db,scope})=>{
    const [other]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${'source-'+randomUUID()},'Other source') RETURNING id`;
    const [contact]=await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+foreign},'whatsapp') RETURNING id`;
    for(const workspace of [scope.workspaceId,String(other.id)])await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspace}::uuid,${contact.id}::uuid)`;
    const [c]=await db`INSERT INTO conversations(contact_id,channel) VALUES(${contact.id}::uuid,'whatsapp') RETURNING id`;
    if(kind==='business')await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id) VALUES(${other.id}::uuid,${c.id}::uuid,${contact.id}::uuid)`;
    else {
      await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id) VALUES(${other.id}::uuid,${c.id}::uuid,${contact.id}::uuid)`;
      const [m]=await db`INSERT INTO messages(contact_id,conversation_id,direction,content) VALUES(${contact.id}::uuid,${c.id}::uuid,'inbound','Test') RETURNING id`;
      await db`INSERT INTO call_sessions(workspace_id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,consent_source_message_id,context_snapshot,context_hash,prompt_version) VALUES(${other.id}::uuid,${m.id}::uuid,${contact.id}::uuid,${c.id}::uuid,'retell',${randomUUID()},'requested',${m.id}::uuid,'{}',decode(${'0'.repeat(64)},'hex'),'test')`;
    }
    const [o]=await db`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval) VALUES(${scope.workspaceId}::uuid,'SOURCE','Test','active','Test','fixed',360,'USD','one_time') RETURNING id`;
    const [p]=await db`INSERT INTO payments(workspace_id,contact_id,offering_id,source_conversation_id,amount,currency,provider,environment,checkout_mode,idempotency_key) VALUES(${scope.workspaceId}::uuid,${contact.id}::uuid,${o.id}::uuid,${c.id}::uuid,360,'USD','fake','test','payment',${randomUUID()}) RETURNING id`;
    const input={paymentId:String(p.id),workspaceId:scope.workspaceId,contactId:String(contact.id)};
    expect(await isPilotEffectAllowed(db,{...input,conversationId:String(c.id)},'enrollment')).toBe(false);
    expect(await isPilotPaymentEffectAllowed(db,input,'enrollment')).toBe(false);
  }));
  it('canonical business ownership authorizes independent commerce without inventing a transport',()=>fixture(async({db,scope})=>{
    const [contact]=await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+foreign},'whatsapp') RETURNING id`;
    const [c]=await db`INSERT INTO conversations(contact_id,channel) VALUES(${contact.id}::uuid,'whatsapp') RETURNING id`;
    const input={workspaceId:scope.workspaceId,contactId:String(contact.id),conversationId:String(c.id)};
    expect(await isPilotEffectAllowed(db,input,'payment')).toBe(false);
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id) VALUES(${scope.workspaceId}::uuid,${c.id}::uuid,${contact.id}::uuid)`;
    expect(await isPilotEffectAllowed(db,input,'payment')).toBe(true);
  }));
  it('reserved followups stay quarantined after scope restoration, lease expiry and ownership change',()=>fixture(async({db,scope,capture})=>{
    const id=await capture(participant);const identity=(await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope,id))!;
    const [c]=await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
    const policy={...scope,participantPhoneE164:'+'+participant,allowedEffects:['turn','message','followup']};vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify(policy));
    const [f]=await db`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at) VALUES(${scope.workspaceId}::uuid,${identity.contactId}::uuid,${c.id}::uuid,${identity.canonicalThreadId}::uuid,'scheduled',now()-interval '1 second','Test',now()) RETURNING id`;
    const store=new PostgresChatFollowups(db),reserved=(await store.claimDue())[0];expect(reserved.id).toBe(f.id);
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON','{}');expect(await store.claimDue()).toEqual([]);
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify(policy));
    await db`UPDATE agent_a_chat_followups SET lease_until=now()-interval '1 second' WHERE id=${f.id}::uuid`;
    expect(await store.claimDue()).toEqual([]);expect(await store.destination(reserved)).toBeNull();
    const [held]=await db`SELECT state,lease_token,pilot_quarantined_at FROM agent_a_chat_followups WHERE id=${f.id}::uuid`;
    expect(held.state).toBe('scheduled');expect(held.lease_token).toBe(reserved.lease_token);expect(held.pilot_quarantined_at).not.toBeNull();
    await db`UPDATE studyx_private.whatsapp_routes SET owner='botpress',revision=revision+1 WHERE workspace_id=${scope.workspaceId}::uuid`;
    expect(await isPilotOutboundQuarantined(db,{workspaceId:scope.workspaceId,contactId:identity.contactId,idempotencyKey:'agent-a-chat-followup:'+f.id})).toBe(true);
  }));
  it('text requires turn permission while audio and image require independent media permission',()=>fixture(async({db,scope,capture})=>{
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+participant,allowedEffects:['turn','message']}));
    const id=await capture(participant),fetchImpl=vi.fn();
    expect(await normalizeDirectWhatsAppMediaCapture(scope,id,1,{db,fetchImpl})).toBeNull();
    for(const kind of ['audio','image']){
      await db`UPDATE studyx_private.whatsapp_webhook_inbox SET payload=jsonb_set(payload,'{message,type}',${jsonbParam(db,kind)}) WHERE id=${id}::uuid`;
      await expect(normalizeDirectWhatsAppMediaCapture(scope,id,1,{db,fetchImpl})).rejects.toThrow('WHATSAPP_MEDIA_NOT_AUTHORIZED');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  }));
  it('unverified contacts, cross-workspace IDs and alternate effective destinations deny', () => fixture(async ({ db, scope }) => {
    const input = { workspaceId: scope.workspaceId, contactId: randomUUID(), conversationId: randomUUID() };
    expect(await isPilotConversationAllowed(db, input, participant, 'message')).toBe(false);
    expect(await isPilotConversationAllowed(db, { ...input, workspaceId: randomUUID() }, participant, 'message')).toBe(false);
    expect(await isPilotConversationAllowed(db, input, foreign, 'call')).toBe(false);
  }));
});

run('public WhatsApp channel', () => {
  it('isolates two live clients, checks deferred permissions and never releases pilot or invalid captures', () => fixture(async ({ db, scope, jobs, capture, configure }) => {
    const old = [await capture(participant), await capture(foreign)];
    const policy = { ...scope, mode: 'public', allowedEffects: ['turn', 'message', 'followup'] };
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', 'true');
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify(policy));
    old.push(await capture('123'));
    const live = [await capture(participant), await capture(foreign)];
    const ids = new Set(live);
    const contacts = new Set<string>();
    for (const [index, id] of live.entries()) {
      const who = index === 0 ? participant : foreign;
      const identity = (await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, id))!;
      contacts.add(identity.contactId);
      const [conv] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${identity.contactId}::uuid,'whatsapp',${identity.canonicalThreadId}::uuid) RETURNING id`;
      const input = { workspaceId: scope.workspaceId, contactId: identity.contactId, conversationId: String(conv.id) };
      expect(await isPilotConversationAllowed(db, input, who, 'message')).toBe(true);
      expect(await isPilotConversationAllowed(db, input, index === 0 ? foreign : participant, 'message')).toBe(false);
      expect(await isPilotEffectAllowed(db, input, 'payment')).toBe(false);
      const [result] = await db`SELECT studyx_private.whatsapp_pilot_conversation_allowed(${scope.workspaceId}::uuid,${identity.contactId}::uuid,${conv.id}::uuid,${jsonbParam(db,policy)},'followup') AS allowed`;
      expect(result.allowed).toBe(true);
    }
    expect(contacts.size).toBe(2);
    for (let i = 0; i < 2; i++) {
      const job = (await jobs.claim('public', 5000))!;
      expect(ids.delete(job.captureId)).toBe(true);
      expect(await isPilotCaptureAllowed(db, scope, job.captureId)).toBe(true);
      await jobs.finish(job);
    }
    expect(await jobs.nextDueInMs()).toBeNull();
    expect(await jobs.claim('public', 5000)).toBeNull();
    for (const id of old) expect(await isPilotCaptureAllowed(db, scope, id)).toBe(false);
    const pending = await capture(participant);
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', 'false');
    configure();
    expect(await jobs.claim('pilot-again', 5000)).toBeNull();
    expect(await isPilotCaptureAllowed(db, scope, pending)).toBe(false);
  }));
});
