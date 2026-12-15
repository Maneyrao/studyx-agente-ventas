import { withDeliveredReconfirmationV1 } from '../helpers/contact-profile-reconfirmation';
import { applyContactProfileUpdatesV1, loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { recordModelPriceObjection, seedPriorModelNegotiation } from '../helpers/record-model-negotiation-facts';
import { offerDirectCourseBonusV1, acceptDirectCourseBonusV1 } from '@/features/promotions/application/direct-course-bonus-service';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import { reserveZellePayment } from '@/features/payments/application/reserve-zelle-payment';
import { openSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { replacePendingCheckoutV1 } from '@/features/payments/application/replace-pending-checkout';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { loadLatestPaymentVerificationV1 } from '@/features/payments/application/read-payment-verification';
import { confirmZellePayment, readZelleConfirmation } from '@/features/payments/application/confirm-zelle-payment';
import { markZelleReportedForContact, notifyZelleClaim, runPendingZelleNotifications } from '@/features/payments/application/zelle-claims';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });

const SECRET = 'unit-test-confirm-secret';
const ENV = {
  STUDYX_ZELLE_ENABLED: 'true', ZELLE_CONFIRM_SECRET: SECRET, RESEND_API_KEY: 're_test', ZELLE_NOTIFY_EMAIL: 'ops@example.test',
  ZELLE_NOTIFY_FROM: 'zelle@example.test', ZELLE_CONFIRM_BASE_URL: 'https://confirm.example.test',
} as const;

beforeEach(async () => {
  // The cron picks every pending claim of the (disposable) database: start each test clean.
  await db?.unsafe(`UPDATE zelle_payment_claims SET notified_at = now() WHERE notified_at IS NULL`);
  for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  vi.stubEnv('PAYMENT_LINK_ENVIRONMENT', 'test');
  vi.stubEnv('COURSE_BONUS_FLOW_MODE', 'direct');
  vi.stubEnv('COURSE_BONUS_MAX_COURSES', '3');
  vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

/** Intercepted network: nothing real is ever sent. */
function fakeFetch(status = 200) {
  const calls: Array<{ url: string; body: string }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ id: 'email-local-test' }), { status });
  }) as typeof fetch;
  return { calls, impl };
}
const tokenFrom = (calls: Array<{ body: string }>) => /\/api\/zelle\/confirm\?t=([A-Za-z0-9_-]+)/u.exec(calls[0]!.body)![1]!;

async function fixture(options: { gifts?: number; email?: boolean } = {}) {
  const gifts = options.gifts ?? 0;
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${randomUUID()},'Zelle') RETURNING id,slug`;
  const [c] = await db!`INSERT INTO contacts(phone,email,name,channel_origin,status) VALUES
    (${'+' + String(Math.floor(100000000000 + Math.random() * 800000000000))},${options.email === false ? null : 'alumno@example.com'},'Alumno Prueba','whatsapp','prospecto') RETURNING id,phone`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES (${w.id},${c.id},'whatsapp')`;
  const [v] = await db!`INSERT INTO conversations(contact_id,channel) VALUES (${c.id},'whatsapp') RETURNING id`;
  const courses = await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
    SELECT ${w.id},(ARRAY['introduccion_ecommerce','fotografia_celulares_tiendas_online','publicidad_redes_sociales','instagram_emprendedores','ingles_1'])[n+1],
      'Curso ' || n,'course','active','Curso de prueba','fixed',360,'USD','annual' FROM generate_series(0,4) n RETURNING id,code`;
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG', w.slug as string);
  if (options.email !== false) await seedWrittenCallIntakeV1({ phone: c.phone as string, nombre: 'Alumno', apellido: 'Prueba', correo: 'alumno@example.com' }, db!);
  const identity = { workspace_id: w.id as string, contact_id: c.id as string, conversation_id: v.id as string,
    paid_offering_code: courses[0].code as string };
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,contact_id,conversation_id,selected_offering_code,selected_payment_plan)
    VALUES (${w.id},${c.id},${v.id},${identity.paid_offering_code},'one_time')`;
  await seedPriorModelNegotiation(db!, identity);
  async function inbound(content = 'quiero pagar por zelle') {
    const [m] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${v.id},${c.id},'inbound',${content}) RETURNING id`;
    await recordModelPriceObjection(db!, m.id);
    return m.id as string;
  }
  async function delivered(id: string) {
    await db!`UPDATE outbound_deliveries SET state='leased' WHERE message_id=${id}::uuid`;
    await db!`UPDATE outbound_deliveries SET state='submitted',submitted_at=clock_timestamp() WHERE message_id=${id}::uuid`;
    await db!`UPDATE outbound_deliveries SET state='delivered',delivered_at=clock_timestamp() WHERE message_id=${id}::uuid`;
  }
  let promo: { promotion_code: string; promotion_cycle_id: string; offer_version: number } | undefined;
  let previous: { promotion_code: string; promotion_cycle_id: string; offer_version: number } | undefined;
  for (let index = 1; index <= gifts; index++) {
    const id = randomUUID();
    const result = await offerDirectCourseBonusV1(db!, { ...identity, source_turn_id: await inbound('me parece muy caro'),
      expected_offer_version: previous?.offer_version ?? 0,
      ...(previous ? { promotion_code: previous.promotion_code, promotion_cycle_id: previous.promotion_cycle_id } : {}),
      bonus_offering_codes: [courses[index].code as string],
      motive: { kind: 'price_objection' as const, quote: 'me parece muy caro' }, declared_moves: ['price_objection'],
      outbound: { id, content: `Te bonifico ${courses[index].code}.`, provider: 'test', integration_id: 'test', channel: 'whatsapp',
        destination: 'test', idempotency_key: id } });
    if (!result.ok) throw new Error(result.reason);
    previous = result;
    await delivered(result.outbound_message_id);
  }
  if (previous) {
    expect(await acceptDirectCourseBonusV1(db!, { ...identity, ...previous,
      source_turn_id: await inbound('me parece muy caro'), expected_offer_version: previous.offer_version })).toMatchObject({ ok: true });
    promo = previous;
  }
  const zelleInput = async () => ({ workspace_id: identity.workspace_id, contact_id: identity.contact_id,
    conversation_id: identity.conversation_id, offering_id: courses[0].id as string, source_turn_id: await inbound(),
    ...(promo ? { promotion_code: promo.promotion_code, promotion_cycle_id: promo.promotion_cycle_id,
      accepted_offer_version: promo.offer_version } : {}) });
  const stripeInput = () => ({ workspace_id: identity.workspace_id, contact_id: identity.contact_id,
    conversation_id: identity.conversation_id, offering_id: courses[0].id as string, plan_code: 'one_time' as const,
    payment_link_url: 'https://buy.stripe.com/test_zelle_switch', idempotency_key: randomUUID(),
    ...(promo ? { promotion_code: promo.promotion_code, promotion_cycle_id: promo.promotion_cycle_id,
      accepted_offer_version: promo.offer_version } : {}) });
  return { identity, courses, zelleInput, stripeInput, inbound, phone: c.phone as string };
}

const paymentRow = async (id: string) => (await db!`SELECT status,provider,environment,paid_at,amount::text,plan_code FROM payments WHERE id=${id}::uuid`)[0]!;
const jobs = async (id: string) => (await db!`SELECT id FROM fulfillment_jobs WHERE payment_id=${id}::uuid`).length;
const confirmInput = (token: string, extra: Record<string, unknown> = {}) => ({
  token, secret: SECRET, decision: 'confirm' as const, verified_in_bank: true, bank_reference: `BK${randomUUID().slice(0, 8)}`,
  confirmer: 'Gabriel', expected_secret: SECRET, ...extra });

run('Zelle: pago único validado a mano', () => {
  it.each(['fresh', 'reuse', 'switch'] as const)('an open student issue fences %s Zelle instructions without changing the ledger', async mode => {
    const f = await fixture();
    const input = await f.zelleInput();
    if (mode === 'reuse') await reserveZellePayment(db!, input);
    if (mode === 'switch') await reservePaymentLink(db!, f.stripeInput());
    const before = await db!`SELECT id,status,provider FROM payments WHERE contact_id=${f.identity.contact_id}::uuid ORDER BY id`;
    await openSupportHoldV1(db!, { ...f.identity, turn_id:input.source_turn_id, kind:'access',
      source_message_id:input.source_turn_id, source_quote:'fixture: student access issue' });
    await expect(reserveZellePayment(db!, await f.zelleInput())).rejects.toMatchObject({ code:'SUPPORT_HOLD_OPEN' });
    expect(await db!`SELECT id,status,provider FROM payments WHERE contact_id=${f.identity.contact_id}::uuid ORDER BY id`).toEqual(before);
  });

  it('a support hold never prevents manual bank verification or the already-paid enrollment job', async () => {
    const f = await fixture();
    const input = await f.zelleInput();
    const reserved = await reserveZellePayment(db!, input);
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId:f.identity.conversation_id,
      sourceMessageId:await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await notifyZelleClaim(db!, reserved.payment_id, { env:ENV, fetchImpl:net.impl });
    await openSupportHoldV1(db!, { ...f.identity, turn_id:input.source_turn_id, kind:'access',
      source_message_id:input.source_turn_id, source_quote:'fixture: student access issue' });
    expect(await confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)))).toMatchObject({ ok:true });
    expect((await paymentRow(reserved.payment_id)).status).toBe('paid');
    expect(await jobs(reserved.payment_id)).toBe(1);
  });

  it('revalidates disabled capability, written email proof and environment on reuse', async () => {
    const f = await fixture();
    const input = await f.zelleInput();
    vi.stubEnv('STUDYX_ZELLE_ENABLED','false');
    await expect(reserveZellePayment(db!,input)).rejects.toMatchObject({code:'ZELLE_UNAVAILABLE'});
    vi.stubEnv('STUDYX_ZELLE_ENABLED','true');
    const reserved = await reserveZellePayment(db!,input);
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT','live');
    await expect(reserveZellePayment(db!,await f.zelleInput())).rejects.toMatchObject({code:'ZELLE_ENVIRONMENT_MISMATCH'});
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT','test');
    const [proof] = await db!`SELECT contact_profile_v1 FROM contacts WHERE id=${f.identity.contact_id}::uuid`;
    const profile = proof.contact_profile_v1;
    await db!`UPDATE messages SET metadata=metadata-'provider_message_id' WHERE id=${profile.fields.correo.source_message_id}::uuid`;
    await expect(reserveZellePayment(db!,await f.zelleInput())).rejects.toMatchObject({code:'ZELLE_PAYMENT_CONTACT_REQUIRED'});
    expect((await paymentRow(reserved.payment_id)).status).toBe('reserved');
  });

  it('creates the replacement claim after a written, reconfirmed registration-email correction', async () => {
    const f = await fixture();
    const old = await reserveZellePayment(db!,await f.zelleInput());
    const profile = (await loadContactProfileV1(f.identity.contact_id,db!))!;
    const [source] = await db!<Array<{payload:InboundEnvelope}>>`SELECT e.payload FROM messages m JOIN channel_events e ON e.id=m.source_event_id
      WHERE m.id=${profile.fields.correo.source_message_id}::uuid`;
    const email = 'corrected@example.test';
    const incoming = await processInboundMessage({...source.payload,identity_owner:'agent_a_v1',external_message_id:randomUUID(),provider_message_id:randomUUID(),trace_id:randomUUID(),
      message:{...source.payload.message,text:email,occurred_at:new Date().toISOString()}});
    const token = randomUUID();
    await db!`UPDATE inbound_batches SET state='claimed',claim_token=${token}::uuid,claimed_by='email-revision',claimed_at=now(),lease_until=now()+interval '5 minutes'
      WHERE id=${incoming.batch.id}::uuid`;
    const request = {turn_id:incoming.turn_id,batch_id:incoming.batch.id,claim_token:token,expected_version:profile.version,
      updates:[{field:'correo' as const,value:email,operation:'correct' as const,source_message_id:incoming.turn_id,source_quote:email}]};
    expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,request))).rejections)
      .toEqual([{field:'correo',code:'RECONFIRMATION_REQUIRED'}]);
    const confirmed = await withDeliveredReconfirmationV1(db!,request);
    expect((await withSerializableTransactionOn(db!,tx=>applyContactProfileUpdatesV1(tx,confirmed))).accepted_fields).toEqual(['correo']);
    const revised = await reserveZellePayment(db!,await f.zelleInput());
    expect(revised.payment_id).not.toBe(old.payment_id);
    expect((await db!`SELECT status FROM zelle_payment_claims WHERE payment_id=${revised.payment_id}::uuid`)[0].status).toBe('awaiting_transfer');
    expect(await markZelleReportedForContact(db!,f.identity.contact_id,{conversationId:f.identity.conversation_id,sourceMessageId:await f.inbound('Ya envié por Zelle')}))
      .toEqual([revised.payment_id]);
    expect(await notifyZelleClaim(db!,revised.payment_id,{env:ENV,fetchImpl:fakeFetch().impl})).toBe('sent');
    expect((await db!`SELECT status FROM zelle_payment_claims WHERE payment_id=${old.payment_id}::uuid`)[0].status).toBe('awaiting_transfer');
  });

  it('does not reuse a payment placed in pilot quarantine', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!,await f.zelleInput());
    await db!`UPDATE payments SET pilot_quarantined_at=now(),pilot_quarantine_reason='LOCAL_FIXTURE' WHERE id=${reserved.payment_id}::uuid`;
    await expect(reserveZellePayment(db!,await f.zelleInput())).rejects.toMatchObject({code:'ZELLE_PILOT_SCOPE_DENIED'});
  });

  it('does not mark another conversation or an unreferenced contact report as transferred', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!,await f.zelleInput());
    expect(await markZelleReportedForContact(db!,f.identity.contact_id)).toEqual([]);
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT','live');
    expect(await markZelleReportedForContact(db!,f.identity.contact_id,{conversationId:f.identity.conversation_id,sourceMessageId:await f.inbound('Ya envié por Zelle')})).toEqual([]);
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT','test');
    const foreign = await fixture();
    expect(await markZelleReportedForContact(db!,f.identity.contact_id,{conversationId:foreign.identity.conversation_id,
      sourceMessageId:await foreign.inbound('Ya envié por Zelle')})).toEqual([]);
    expect((await db!`SELECT status FROM zelle_payment_claims WHERE payment_id=${reserved.payment_id}::uuid`)[0].status).toBe('awaiting_transfer');
  });

  it('circuito completo: instrucciones, aviso x3 con una sola notificación, GET no muta, POST sin secreto falla, POST ok paga con bonificados', async () => {
    const f = await fixture({ gifts: 1 });
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    expect(reserved.outcome).toBe('reserved');
    expect(await paymentRow(reserved.payment_id)).toMatchObject({ status: 'reserved', provider: 'zelle', amount: '360.00', plan_code: 'one_time' });
    const [{ n }] = await db!`SELECT count(*)::integer n FROM payment_bonus_offerings WHERE payment_id=${reserved.payment_id}::uuid`;
    expect(n).toBe(1);

    // Idempotent per sale, not per turn: a new turn gets the same payment.
    expect((await reserveZellePayment(db!, await f.zelleInput())).payment_id).toBe(reserved.payment_id);

    // "ya lo mandé" three times: one claim transition, one notification, status untouched.
    const net = fakeFetch();
    expect(await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') })).toEqual([reserved.payment_id]);
    expect(await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') })).toEqual([]);
    expect(await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') })).toEqual([]);
    for (let i = 0; i < 3; i += 1) await runPendingZelleNotifications(db!, { env: ENV, fetchImpl: net.impl });
    expect(net.calls.filter(call => call.url.startsWith('https://api.resend.com'))).toHaveLength(1);
    expect(net.calls[0]!.body).not.toContain('alumno@example.com');
    expect(net.calls[0]!.body).toContain('****' + f.phone.slice(-4));
    expect((await paymentRow(reserved.payment_id)).status).toBe('reserved');
    expect(await jobs(reserved.payment_id)).toBe(0);
    const token = tokenFrom(net.calls);

    // GET does not mutate.
    const before = JSON.stringify(await db!`SELECT t.used_at,t.failed_attempts,p.status,k.status AS k FROM zelle_confirmation_tokens t JOIN payments p ON p.id=t.payment_id JOIN zelle_payment_claims k ON k.payment_id=p.id`);
    const view = await readZelleConfirmation(db!, token);
    expect(view).toMatchObject({ ok: true, view: { amount: 'USD 360', course: 'Curso 0' } });
    expect(JSON.stringify(await db!`SELECT t.used_at,t.failed_attempts,p.status,k.status AS k FROM zelle_confirmation_tokens t JOIN payments p ON p.id=t.payment_id JOIN zelle_payment_claims k ON k.payment_id=p.id`)).toBe(before);

    // Wrong second factor: nothing changes.
    expect(await confirmZellePayment(db!, confirmInput(token, { secret: 'wrong' }))).toMatchObject({ ok: false, code: 'bad_secret' });
    expect((await paymentRow(reserved.payment_id)).status).toBe('reserved');
    // Missing bank check / reference: nothing changes.
    expect(await confirmZellePayment(db!, confirmInput(token, { verified_in_bank: false }))).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await confirmZellePayment(db!, confirmInput(token, { bank_reference: '' }))).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(await jobs(reserved.payment_id)).toBe(0);

    const ok = await confirmZellePayment(db!, confirmInput(token));
    expect(ok).toMatchObject({ ok: true, outcome: 'confirmed', verified_payment_id: reserved.payment_id });
    const paid = await paymentRow(reserved.payment_id);
    expect(paid.status).toBe('paid');
    expect(paid.paid_at).not.toBeNull();
    expect(await jobs(reserved.payment_id)).toBe(1);
    expect(await db!`SELECT 1 FROM post_sale_notifications WHERE payment_id=${reserved.payment_id}::uuid AND kind='payment_received'`).toHaveLength(1);
    const [claim] = await db!`SELECT status,confirmed_by,bank_reference FROM zelle_payment_claims WHERE payment_id=${reserved.payment_id}::uuid`;
    expect(claim).toMatchObject({ status: 'confirmed', confirmed_by: 'Gabriel' });

    // Reused token.
    expect(await confirmZellePayment(db!, confirmInput(token))).toMatchObject({ ok: false, code: 'token_used' });
    expect(await jobs(reserved.payment_id)).toBe(1);

    // The Central claim picks the Zelle payment (environment test, paid_at set).
    const claimed = await db!`SELECT payment_id FROM claim_central_enrollment_jobs('w','test','2026-01-01T00:00:00Z'::timestamptz,${reserved.payment_id}::uuid,120)`;
    expect(claimed).toHaveLength(1);
  });

  it('el comprobante del cliente nunca habilita el alta', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    expect((await paymentRow(reserved.payment_id)).status).toBe('reserved');
    expect(await jobs(reserved.payment_id)).toBe(0);
    const verification = await loadLatestPaymentVerificationV1({ workspace_slug: (await db!`SELECT slug FROM workspaces WHERE id=${f.identity.workspace_id}::uuid`)[0]!.slug,
      contact_id: f.identity.contact_id, offering_code: f.identity.paid_offering_code, plan_code: 'one_time' }, db!);
    expect(verification?.status).toBe('reserved');
  });

  it('rechazo: el pago queda failed y Emma lo ve por payment_verification; el token no se reusa', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await runPendingZelleNotifications(db!, { env: ENV, fetchImpl: net.impl });
    const token = tokenFrom(net.calls);
    const result = await confirmZellePayment(db!, confirmInput(token, { decision: 'reject', bank_reference: '', verified_in_bank: false }));
    expect(result).toMatchObject({ ok: true, outcome: 'rejected' });
    expect((await paymentRow(reserved.payment_id)).status).toBe('failed');
    expect(await jobs(reserved.payment_id)).toBe(0);
    const slug = (await db!`SELECT slug FROM workspaces WHERE id=${f.identity.workspace_id}::uuid`)[0]!.slug;
    expect((await loadLatestPaymentVerificationV1({ workspace_slug: slug, contact_id: f.identity.contact_id,
      offering_code: f.identity.paid_offering_code, plan_code: 'one_time' }, db!))?.status).toBe('failed');
    expect(await confirmZellePayment(db!, confirmInput(token))).toMatchObject({ ok: false, code: 'token_used' });
    // After a rejection a new attempt is allowed.
    const again = await reserveZellePayment(db!, await f.zelleInput());
    expect(again.outcome).toBe('reserved');
    expect(again.payment_id).not.toBe(reserved.payment_id);
  });

  it('token vencido, bloqueo por secretos incorrectos y referencia bancaria repetida', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await runPendingZelleNotifications(db!, { env: ENV, fetchImpl: net.impl });
    const token = tokenFrom(net.calls);
    for (let i = 0; i < 4; i += 1) expect(await confirmZellePayment(db!, confirmInput(token, { secret: 'x' }))).toMatchObject({ code: 'bad_secret' });
    expect(await confirmZellePayment(db!, confirmInput(token, { secret: 'x' }))).toMatchObject({ code: 'locked' });
    expect(await confirmZellePayment(db!, confirmInput(token))).toMatchObject({ code: 'token_used' });

    const net2 = fakeFetch();
    await db!`UPDATE zelle_payment_claims SET notified_at=NULL,notify_lease_until=NULL,notify_payload=NULL,notify_token_id=NULL,provider_email_id=NULL,first_notify_attempt_at=NULL WHERE payment_id=${reserved.payment_id}::uuid`;
    await notifyZelleClaim(db!, reserved.payment_id, { env: ENV, fetchImpl: net2.impl });
    const token2 = tokenFrom(net2.calls);
    await db!`UPDATE zelle_confirmation_tokens SET expires_at=now()-interval '1 minute' WHERE token_hash=encode(sha256(convert_to(${token2},'UTF8')),'hex')`;
    expect(await confirmZellePayment(db!, confirmInput(token2))).toMatchObject({ ok: false, code: 'token_expired' });
    expect((await paymentRow(reserved.payment_id)).status).toBe('reserved');
  });

  it('la misma referencia bancaria no confirma dos pagos', async () => {
    const a = await fixture(); const b = await fixture();
    const ref = `ABC${randomUUID().slice(0, 8).toUpperCase()}`;
    const pays = [] as Array<{ id: string; token: string }>;
    for (const f of [a, b]) {
      const r = await reserveZellePayment(db!, await f.zelleInput());
      await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
      const net = fakeFetch();
      await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: net.impl });
      pays.push({ id: r.payment_id, token: tokenFrom(net.calls) });
    }
    expect(await confirmZellePayment(db!, confirmInput(pays[0]!.token, { bank_reference: ref }))).toMatchObject({ ok: true });
    expect(await confirmZellePayment(db!, confirmInput(pays[1]!.token, { bank_reference: ref.toLowerCase() }))).toMatchObject({ ok: false, code: 'bank_reference_reused' });
    expect((await paymentRow(pays[1]!.id)).status).toBe('reserved');
  });

  it('serializa dos confirmaciones concurrentes con la misma referencia antes de acreditar', async () => {
    const pays: Array<{ id: string; token: string }> = [];
    for (let index = 0; index < 2; index++) {
      const f = await fixture();
      const r = await reserveZellePayment(db!, await f.zelleInput());
      await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
      const net = fakeFetch();
      await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: net.impl });
      pays.push({ id: r.payment_id, token: tokenFrom(net.calls) });
    }
    const bank_reference = `CONCURRENT-${randomUUID().slice(0, 8)}`;
    const results = await Promise.all(pays.map(p => confirmZellePayment(db!, confirmInput(p.token, { bank_reference }))));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok && result.code === 'bank_reference_reused')).toHaveLength(1);
    expect((await Promise.all(pays.map(p => jobs(p.id)))).reduce((a, b) => a + b, 0)).toBe(1);
    const loser = pays[results.findIndex(result => !result.ok)]!;
    expect((await paymentRow(loser.id)).status).toBe('reserved');
    expect((await db!`SELECT used_at FROM zelle_confirmation_tokens WHERE payment_id=${loser.id}::uuid`)[0]!.used_at).toBeNull();
  });

  it('confirmar y rechazar concurrentemente consumen el token y resuelven el pago una sola vez', async () => {
    const f = await fixture();
    const r = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: net.impl });
    const token = tokenFrom(net.calls);
    const results = await Promise.all([
      confirmZellePayment(db!, confirmInput(token)),
      confirmZellePayment(db!, confirmInput(token, { decision: 'reject', verified_in_bank: false, bank_reference: '' })),
    ]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok && result.code === 'token_used')).toHaveLength(1);
    const [claim] = await db!`SELECT status FROM zelle_payment_claims WHERE payment_id=${r.payment_id}::uuid`;
    expect((await paymentRow(r.payment_id)).status).toBe(claim!.status === 'confirmed' ? 'paid' : 'failed');
    expect(await jobs(r.payment_id)).toBe(claim!.status === 'confirmed' ? 1 : 0);
  });

  it('fallo de envío: queda pendiente con reintento y no duplica', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const bad = fakeFetch(500);
    expect(await notifyZelleClaim(db!, reserved.payment_id, { env: ENV, fetchImpl: bad.impl })).toBe('failed');
    const [pending] = await db!`SELECT notified_at,notify_attempts,last_notify_error FROM zelle_payment_claims WHERE payment_id=${reserved.payment_id}::uuid`;
    expect(pending).toMatchObject({ notified_at: null, notify_attempts: 1, last_notify_error: 'RESEND_HTTP_500' });
    // Backoff: not due yet.
    expect(await notifyZelleClaim(db!, reserved.payment_id, { env: ENV, fetchImpl: bad.impl })).toBe('not_due');
    expect(bad.calls).toHaveLength(1);
    await db!`UPDATE zelle_payment_claims SET notify_lease_until=now()-interval '1 second' WHERE payment_id=${reserved.payment_id}::uuid`;
    const good = fakeFetch();
    expect(await runPendingZelleNotifications(db!, { env: ENV, fetchImpl: good.impl })).toMatchObject({ sent: 1 });
    expect(await notifyZelleClaim(db!, reserved.payment_id, { env: ENV, fetchImpl: good.impl })).toBe('already_notified');
    expect(good.calls).toHaveLength(1);
  });

  it('reintenta exactamente el mismo correo, destinatario y token aunque cambien contacto o configuración', async () => {
    const f = await fixture();
    const r = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const first = fakeFetch(500);
    await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: first.impl });
    await db!`UPDATE contacts SET name='Nombre corregido' WHERE id=${f.identity.contact_id}::uuid`;
    await db!`UPDATE zelle_payment_claims SET notify_lease_until=NULL WHERE payment_id=${r.payment_id}::uuid`;
    const next = fakeFetch();
    expect(await notifyZelleClaim(db!, r.payment_id, { env: { ...ENV, ZELLE_NOTIFY_FROM: 'other@example.test',
      ZELLE_NOTIFY_EMAIL: 'other-recipient@example.test', ZELLE_CONFIRM_BASE_URL: 'https://new.example.test' }, fetchImpl: next.impl })).toBe('sent');
    expect(next.calls[0]!.body).toBe(first.calls[0]!.body);
    const [claim] = await db!`SELECT notify_payload,provider_email_id FROM zelle_payment_claims WHERE payment_id=${r.payment_id}::uuid`;
    expect(claim!.provider_email_id).toBe('email-local-test');
    expect(JSON.stringify(claim!.notify_payload)).not.toContain(tokenFrom(first.calls));
    expect(await db!`SELECT id FROM zelle_confirmation_tokens WHERE payment_id=${r.payment_id}::uuid`).toHaveLength(1);
  });

  it('un envío incierto no se reintenta fuera de la ventana de idempotencia del proveedor', async () => {
    const f = await fixture();
    const r = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: fakeFetch(500).impl });
    await db!`UPDATE zelle_payment_claims SET notify_lease_until=NULL,
      first_notify_attempt_at=now()-interval '23 hours' WHERE payment_id=${r.payment_id}::uuid`;
    const net = fakeFetch();
    expect(await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: net.impl })).toBe('needs_review');
    expect(net.calls).toHaveLength(0);
    expect((await db!`SELECT notified_at FROM zelle_payment_claims WHERE payment_id=${r.payment_id}::uuid`)[0]!.notified_at).toBeNull();
  });

  it('una copia Telegram interrumpida queda incierta y nunca se interpreta como enviada', async () => {
    const f = await fixture();
    const r = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    await db!`UPDATE zelle_payment_claims SET telegram_state='submitting',telegram_started_at=now()-interval '3 minutes'
      WHERE payment_id=${r.payment_id}::uuid`;
    const net = fakeFetch();
    expect(await notifyZelleClaim(db!, r.payment_id, { env: { ...ENV, OPS_ALERT_TELEGRAM_BOT_TOKEN: 'test',
      OPS_ALERT_TELEGRAM_CHAT_ID: '1' }, fetchImpl: net.impl })).toBe('sent');
    expect(net.calls).toHaveLength(1);
    expect((await db!`SELECT telegram_state FROM zelle_payment_claims WHERE payment_id=${r.payment_id}::uuid`)[0]!.telegram_state).toBe('uncertain');
  });

  it('un fallo después del evento paid revierte evento, alta, referencia y consumo del token', async () => {
    const f = await fixture();
    const r = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await notifyZelleClaim(db!, r.payment_id, { env: ENV, fetchImpl: net.impl });
    const initialEvents = await db!`SELECT id FROM payment_events WHERE payment_id=${r.payment_id}::uuid ORDER BY id`;
    await db!.unsafe(`CREATE FUNCTION public.zelle_test_fail_finish() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.payment_id='${r.payment_id}'::uuid AND NEW.status='confirmed' THEN
        RAISE EXCEPTION 'simulated process failure'; END IF; RETURN NEW; END $$`);
    await db!.unsafe('CREATE TRIGGER zelle_test_fail_finish BEFORE UPDATE ON zelle_payment_claims FOR EACH ROW EXECUTE FUNCTION public.zelle_test_fail_finish()');
    try {
      await expect(confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)))).rejects.toThrow('simulated process failure');
      expect((await paymentRow(r.payment_id)).status).toBe('reserved');
      expect(await jobs(r.payment_id)).toBe(0);
      expect(await db!`SELECT id FROM payment_events WHERE payment_id=${r.payment_id}::uuid ORDER BY id`).toEqual(initialEvents);
      const [claim] = await db!`SELECT bank_reference FROM zelle_payment_claims WHERE payment_id=${r.payment_id}::uuid`;
      expect(claim!.bank_reference).toBeNull();
      expect((await db!`SELECT used_at FROM zelle_confirmation_tokens WHERE payment_id=${r.payment_id}::uuid`)[0]!.used_at).toBeNull();
    } finally {
      await db!.unsafe('DROP TRIGGER zelle_test_fail_finish ON zelle_payment_claims');
      await db!.unsafe('DROP FUNCTION public.zelle_test_fail_finish()');
    }
    expect(await confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)))).toMatchObject({ ok: true });
    expect(await jobs(r.payment_id)).toBe(1);
  });

  it('Telegram solo no habilita pagos ni reemplaza el correo idempotente obligatorio', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    const env = { OPS_ALERT_TELEGRAM_BOT_TOKEN: 'tg', OPS_ALERT_TELEGRAM_CHAT_ID: '1' };
    expect(await notifyZelleClaim(db!, reserved.payment_id, { env, fetchImpl: net.impl })).toBe('unconfigured');
    expect(net.calls).toHaveLength(0);
  });

  it('sin canal configurado no se notifica', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    expect(await notifyZelleClaim(db!, reserved.payment_id, { env: {}, fetchImpl: net.impl })).toBe('unconfigured');
    expect(net.calls).toHaveLength(0);
  });

  it('exige correo y nombre antes de reservar', async () => {
    const f = await fixture({ email: false });
    await expect(reserveZellePayment(db!, await f.zelleInput())).rejects.toMatchObject({ code: 'ZELLE_INTAKE_INCOMPLETE' });
  });

  it('Stripe abierto + Zelle: se reemplaza, se mueven los bonificados, nunca dos pagos pagables', async () => {
    const f = await fixture({ gifts: 1 });
    const stripe = await reservePaymentLink(db!, f.stripeInput());
    // Reserving Zelle directly without the switch is refused by the ledger itself.
    await expect(reservePaymentLink(db!, { ...f.stripeInput(), payment_link_url: undefined, provider: 'zelle' as const }))
      .rejects.toMatchObject({ code: 'CHECKOUT_PROVIDER_SWITCH_REQUIRED' });
    const zelle = await reserveZellePayment(db!, await f.zelleInput());
    expect(zelle.outcome).toBe('switched');
    expect(await db!`SELECT reason FROM payment_intent_supersessions WHERE payment_id=${stripe.payment_id}::uuid AND replacement_payment_id=${zelle.payment_id}::uuid`)
      .toEqual([{ reason: 'PLAN_CHANGED' }]);
    const [{ n }] = await db!`SELECT count(*)::integer n FROM payment_bonus_offerings WHERE payment_id=${zelle.payment_id}::uuid`;
    expect(n).toBe(1);

    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await notifyZelleClaim(db!, zelle.payment_id, { env: ENV, fetchImpl: net.impl });
    expect(await confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)))).toMatchObject({ ok: true, reconciliation_required: false });
    expect(await jobs(zelle.payment_id)).toBe(1);

    // A late Stripe payment on the retired link opens a case instead of a second enrollment.
    for (const type of ['checkout_creation_started', 'checkout_created'] as const) {
      await recordPaymentEvent(db!, { payment_id: stripe.payment_id, provider: 'internal', provider_event_id: randomUUID(), event: { type }, payload: {} });
    }
    const late = await recordPaymentEvent(db!, { payment_id: stripe.payment_id, provider: 'stripe', provider_event_id: randomUUID(),
      event: { type: 'checkout_completed_paid' }, payload: {} });
    expect(late.reconciliation_required).toBe(true);
    expect(await jobs(stripe.payment_id)).toBe(0);
  });

  it('Zelle abierto + enlace Stripe: Zelle queda reemplazado y su confirmación abre caso, sin alta', async () => {
    const f = await fixture({ gifts: 1 });
    const zelle = await reserveZellePayment(db!, await f.zelleInput());
    const input = f.stripeInput();
    await expect(reservePaymentLink(db!, input)).rejects.toMatchObject({ code: 'CHECKOUT_PROVIDER_SWITCH_REQUIRED' });
    const replaced = await replacePendingCheckoutV1(db!, { workspace_id: input.workspace_id, contact_id: input.contact_id,
      conversation_id: input.conversation_id, offering_id: input.offering_id, previous_payment_id: zelle.payment_id,
      plan_code: 'one_time', payment_link_url: input.payment_link_url, idempotency_key: randomUUID(), source_turn_id: await f.inbound() });
    expect(replaced.outcome).toBe('replaced');
    const [{ n }] = await db!`SELECT count(*)::integer n FROM payment_bonus_offerings WHERE payment_id=${replaced.payment_id}::uuid`;
    expect(n).toBe(1);

    await db!`UPDATE zelle_payment_claims SET status='customer_reported',reported_at=now() WHERE payment_id=${zelle.payment_id}::uuid`;
    const net = fakeFetch();
    await notifyZelleClaim(db!, zelle.payment_id, { env: ENV, fetchImpl: net.impl });
    const result = await confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)));
    expect(result).toMatchObject({ ok: true, outcome: 'confirmed', reconciliation_required: true });
    expect(result.ok && result.verified_payment_id).toBeFalsy();
    expect(await jobs(zelle.payment_id)).toBe(0);
    expect(await db!`SELECT 1 FROM payment_reconciliation_cases WHERE payment_id=${zelle.payment_id}::uuid`).toHaveLength(1);
  });

  it('confirmar un pago que ya no está abierto abre conciliación en lugar de ignorarlo', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await markZelleReportedForContact(db!, f.identity.contact_id, { conversationId: f.identity.conversation_id, sourceMessageId: await f.inbound('Ya envié por Zelle') });
    const net = fakeFetch();
    await notifyZelleClaim(db!, reserved.payment_id, { env: ENV, fetchImpl: net.impl });
    for (const type of ['checkout_creation_started', 'checkout_created', 'checkout_expired'] as const) {
      await recordPaymentEvent(db!, { payment_id: reserved.payment_id, provider: 'internal', provider_event_id: randomUUID(), event: { type }, payload: {} });
    }
    expect(await confirmZellePayment(db!, confirmInput(tokenFrom(net.calls)), { env: ENV, fetchImpl: fakeFetch().impl }))
      .toMatchObject({ ok: false, code: 'reconciliation_required' });
    const [claim] = await db!`SELECT reconciliation_required_at,reconciliation_reason FROM zelle_payment_claims WHERE payment_id=${reserved.payment_id}::uuid`;
    expect(claim!.reconciliation_required_at).not.toBeNull();
    expect(claim!.reconciliation_reason).toBe('PAYMENT_NOT_OPEN:expired');
    expect(await jobs(reserved.payment_id)).toBe(0);
  });

  it('la base rechaza un pago Zelle que no sea pago único de USD 360', async () => {
    const f = await fixture();
    const reserved = await reserveZellePayment(db!, await f.zelleInput());
    await expect(db!`UPDATE payments SET amount=300 WHERE id=${reserved.payment_id}::uuid`).rejects.toBeTruthy();
    await expect(db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,plan_code)
      VALUES (${f.identity.workspace_id}::uuid,${f.identity.contact_id}::uuid,${f.courses[0].id}::uuid,30,'USD','reserved','zelle','test','subscription',${randomUUID()},'monthly_12')`)
      .rejects.toBeTruthy();
  });
});
