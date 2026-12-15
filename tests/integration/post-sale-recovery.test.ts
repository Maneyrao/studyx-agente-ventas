import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { postSaleAccessTestConfig } from '../helpers/post-sale-config';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { deliverNotification, reconcileAmbiguousNotifications } from '@/features/fulfillment/post-sale/service';
import { logger } from '@/lib/observability/structured-log';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(async () => db?.end());
const config = { accessTemplate: postSaleAccessTestConfig, enabled: true, environment: 'test' as const, paidAfter: new Date('2026-10-09T00:00:00Z') };

async function fixture() {
  const suffix = randomUUID();
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${suffix}, 'StudyX') RETURNING id`;
  const [c] = await db!`INSERT INTO contacts(phone,status,channel_origin,name,email)
    VALUES (${`+54911${Math.floor(10000000 + Math.random() * 89999999)}`},'prospecto','whatsapp','Ana Prueba','ana@example.com') RETURNING id,phone`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES (${w.id},${c.id})`;
  const [o] = await db!`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval)
    VALUES (${w.id},'TEST','Curso Prueba','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
  const [t] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${c.id},'botpress','whatsapp','whatsapp',${suffix},${db!.json({ botpress_conversation_id: suffix })}) RETURNING id`;
  const [v] = await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES (${c.id},'whatsapp',${t.id}) RETURNING id`;
  const [p] = await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
    idempotency_key,provider_session_id,plan_code,registration_email,registration_name,source_conversation_id)
    VALUES (${w.id},${c.id},${o.id},'360.00','USD','pending','stripe','test','payment',${suffix},${`cs_test_${suffix}`},
      'one_time','ana@example.com','Ana Prueba',${v.id}) RETURNING id`;
  await db!`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}`;
  await db!`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES (${p.id},${w.id})`;
  const [n] = await db!`SELECT id FROM post_sale_notifications WHERE payment_id=${p.id} AND kind='payment_received'`;
  return { workspaceId: w.id as string, contactId: c.id as string, phone: c.phone as string, threadId: t.id as string,
    paymentId: p.id as string, notificationId: n.id as string, key: `post-sale:${p.id}:payment_received` };
}
type F = Awaited<ReturnType<typeof fixture>>;
async function makeAmbiguous(f: F, ageMinutes = 11) {
  const token = randomUUID();
  await db!`UPDATE post_sale_notifications SET status='ambiguous', claim_token=${token}::uuid, dispatch_attempts=1, lease_until=NULL,
    last_error_code='SEND_IN_PROGRESS' WHERE id=${f.notificationId}`;
  await db!`UPDATE post_sale_notifications SET ambiguous_at=now()-make_interval(mins=>${ageMinutes}) WHERE id=${f.notificationId}`;
  return token;
}
const dispatchRow = (f: F, requestCount: number, result: object | null) => db!`
  INSERT INTO studyx_private.whatsapp_async_dispatches(workspace_id,contact_id,idempotency_key,route_token,request_count,result)
  VALUES (${f.workspaceId}::uuid,${f.contactId}::uuid,${f.key},${randomUUID()}::uuid,${requestCount},${result ? db!.json(result as never) : null})`;
const row = async (f: F) => (await db!`SELECT status,claim_token,dispatch_attempts,provider_message_id,last_error_code,ambiguous_at FROM post_sale_notifications WHERE id=${f.notificationId}`)[0];

run('post-sale ambiguous reconciler (C-07)', () => {
  it('stamps ambiguous_at whenever a row enters ambiguous', async () => {
    const f = await fixture();
    await db!`UPDATE post_sale_notifications SET status='ambiguous' WHERE id=${f.notificationId}`;
    expect((await row(f)).ambiguous_at).toBeInstanceOf(Date);
  });
  it('moves an ambiguous row with a recorded successful send to sent', async () => {
    const f = await fixture(); await makeAmbiguous(f);
    await dispatchRow(f, 1, { outcome: 'sent', channel: 'whatsapp', providerMessageId: 'wamid.ok', deliveryId: null, reason: null });
    const out = await reconcileAmbiguousNotifications({ db: db! });
    expect(out.find(r => r.notification_id === f.notificationId)?.outcome).toBe('sent');
    expect(await row(f)).toMatchObject({ status: 'sent', provider_message_id: 'wamid.ok' });
  });
  it('treats a provider message id on the outbound delivery as evidence of a send', async () => {
    const f = await fixture(); await makeAmbiguous(f); const wamid = `wamid.receipt-${randomUUID()}`;
    await dispatchRow(f, 1, null);
    const [m] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content,metadata)
      SELECT id,contact_id,'outbound','x','{}'::jsonb FROM conversations WHERE contact_id=${f.contactId} RETURNING id,conversation_id`;
    await db!`INSERT INTO outbound_deliveries(message_id,conversation_id,contact_id,integration_id,destination,channel,provider,idempotency_key,provider_message_id,state,delivered_at)
      VALUES (${m.id},${m.conversation_id},${f.contactId},'whatsapp',${f.phone},'whatsapp','whatsapp_cloud',${f.key},${wamid},'delivered',now())`;
    await reconcileAmbiguousNotifications({ db: db! });
    expect(await row(f)).toMatchObject({ status: 'sent', provider_message_id: wamid });
  });
  it('returns a never-sent row to pending (no dispatch row) and the send can still happen exactly once', async () => {
    const f = await fixture(); await makeAmbiguous(f);
    await reconcileAmbiguousNotifications({ db: db! });
    expect(await row(f)).toMatchObject({ status: 'pending', claim_token: null, dispatch_attempts: 0, last_error_code: 'RECONCILED_NEVER_SENT' });
  });
  it('also treats request_count=0 without result as never sent', async () => {
    const f = await fixture(); await makeAmbiguous(f); await dispatchRow(f, 0, null);
    await reconcileAmbiguousNotifications({ db: db! });
    expect((await row(f)).status).toBe('pending');
  });
  it('returns to queued while its lane job is still alive', async () => {
    const f = await fixture(); const token = await makeAmbiguous(f);
    const scope = { workspaceId: f.workspaceId, wabaId: '101', phoneNumberId: '202' };
    await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
    await db!`INSERT INTO studyx_private.whatsapp_system_jobs(workspace_id,waba_id,phone_number_id,chat_key,contact_id,kind,ledger_id,idempotency_key,
      payload,expected_route,composed_after,quiet_policy,state)
      VALUES (${f.workspaceId}::uuid,'101','202','chat',${f.contactId}::uuid,'post_sale',${f.notificationId}::uuid,${`${f.key}:${token}`},
        ${db!.json({ notification_id: f.notificationId, claim_token: token })},${db!.json({ owner: 'meta', revision: 1 })},now(),'none','pending')`;
    await reconcileAmbiguousNotifications({ db: db! });
    expect(await row(f)).toMatchObject({ status: 'queued', claim_token: token });
  });
  it('sends to needs_review with an error log when there is no evidence either way', async () => {
    const f = await fixture(); await makeAmbiguous(f); await dispatchRow(f, 1, null);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await reconcileAmbiguousNotifications({ db: db! });
    expect(await row(f)).toMatchObject({ status: 'needs_review', last_error_code: 'SEND_OUTCOME_UNKNOWN' });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_sale.needs_review', notification_id: f.notificationId }));
  });
  it('never touches a send that may still be running (young ambiguity or live lease) and is idempotent', async () => {
    const young = await fixture(); await makeAmbiguous(young, 2);
    const leased = await fixture(); await makeAmbiguous(leased);
    await db!`UPDATE post_sale_notifications SET lease_until=now()+interval '60 seconds' WHERE id=${leased.notificationId}`;
    const done = await fixture(); await makeAmbiguous(done);
    await reconcileAmbiguousNotifications({ db: db! });
    expect((await row(young)).status).toBe('ambiguous');
    expect((await row(leased)).status).toBe('ambiguous');
    const settled = await row(done);
    await reconcileAmbiguousNotifications({ db: db! });
    expect(await row(done)).toEqual(settled);
  });
});

run('post-sale access notice with the 24 h window closed (C-06)', () => {
  const heldSender = async () => ({ outcome: 'rejected_by_policy' as const, channel: 'whatsapp' as const, providerMessageId: null, deliveryId: null,
    reason: 'WHATSAPP_SCOPED_SEND_NOT_ALLOWED' });
  async function claimed(f: F, ageHours: number) {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    const scope = { workspaceId: f.workspaceId, wabaId: '101', phoneNumberId: '202' };
    stubWhatsAppPilotFixture(scope, f.phone, ['turn', 'message', 'enrollment', 'post_sale']);
    await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
    await db!`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
      VALUES(${scope.workspaceId},${scope.wabaId},${scope.phoneNumberId},${f.phone.slice(1)},${f.contactId},${f.threadId})`;
    const token = randomUUID();
    await db!`UPDATE post_sale_notifications SET status='processing', claim_token=${token}::uuid, lease_until=now()+interval '120 seconds',
      dispatch_attempts=1, claimed_owner='meta', claimed_route_revision=1, created_at=now()-make_interval(hours=>${ageHours}),
      prepared_narrative=${db!.json({ intro: 'Recibimos tu pago. Estoy preparando tu acceso.', suggestion: '' })}
      WHERE id=${f.notificationId}`;
    return token;
  }
  it('retries with a longer backoff while inside 24 h', async () => {
    const f = await fixture(); const token = await claimed(f, 1);
    const out = await deliverNotification(f.notificationId, { claim_token: token, narrative: { intro: 'Recibimos tu pago. Estoy preparando tu acceso.', suggestion: '' } }, { db: db!, config, sender: heldSender as never });
    expect(out).toEqual({ outcome: 'pending' });
    const [r] = await db!`SELECT status, available_at > now()+interval '5 minutes' AS backed_off FROM post_sale_notifications WHERE id=${f.notificationId}`;
    expect(r).toMatchObject({ status: 'pending', backed_off: true });
  });
  it('after 24 h becomes needs_template, stops consuming attempts and logs an error', async () => {
    const f = await fixture(); const token = await claimed(f, 25);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const out = await deliverNotification(f.notificationId, { claim_token: token, narrative: { intro: 'Recibimos tu pago. Estoy preparando tu acceso.', suggestion: '' } }, { db: db!, config, sender: heldSender as never });
    expect(out).toEqual({ outcome: 'needs_template' });
    expect(await row(f)).toMatchObject({ status: 'needs_template', dispatch_attempts: 1 });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_sale.needs_template', notification_id: f.notificationId }));
  });
});
