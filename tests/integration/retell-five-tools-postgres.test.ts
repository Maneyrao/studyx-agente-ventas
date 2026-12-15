import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import type { DbClient } from '@/lib/db/types';
import { reserveVoicePromotionCheckoutV4 } from '@/features/calls/application/reserve-voice-promotion-checkout-v4';
import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';
import { auditRetellTool, writeRetellReceipt } from '@/features/calls/adapters/retell-tool-audit';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PostgresRetellOrchestrationStore } from '@/features/calls/adapters/postgres-retell-orchestration-store';
import { hasRetellStripePayment } from '@/features/calls/adapters/retell-action-receipts';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { runEnrollmentWorker } from '@/features/fulfillment/central-carga/worker';
import type { CentralCargaConfig } from '@/features/fulfillment/central-carga/config';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import { retirePaymentForNegotiationV1 } from '@/features/payments/application/negotiation-payment-state';
import { replacePendingCheckoutV1 } from '@/features/payments/application/replace-pending-checkout';
import { recordPaymentEvent } from '@/features/payments/application/record-payment-event';
import { openLocalTestDatabase, openIndependentLocalTestDatabases } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => db?.end());

async function fixture(input: {
  readonly planMode?: 'payment' | 'subscription';
  readonly omitOneTime?: boolean;
  readonly omitIdentity?: 'name' | 'email' | 'both';
} = {}) {
  const workspaceSlug = `retell-five-${randomUUID()}`;
  const paymentOptions = [
    {
      code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12,
      installment_amount: '30.00', payment_link: 'https://buy.stripe.com/14A5kC31I3Nwfbq67Fdwc0f',
    },
    {
      code: 'monthly_6', currency: 'USD', total_amount: '360.00', installments: 6,
      installment_amount: '60.00', payment_link: 'https://buy.stripe.com/4gMdR8cCi97Q7IYdA7dwc0a',
    },
    {
      code: 'one_time', currency: 'USD', total_amount: '360.00', installments: 1,
      installment_amount: '360.00', payment_link: 'https://buy.stripe.com/9B64gy7hYesaaVa1Rpdwc0j',
    },
  ];
  const workspaces = await db!<Array<{ id: string }>>`
    INSERT INTO workspaces (slug, display_name, metadata)
    VALUES (${workspaceSlug}, 'Retell five tools', ${db!.json({
      human_available: false,
      payment_options: input.omitOneTime ? paymentOptions.slice(0, 2) : paymentOptions,
    })})
    RETURNING id
  `;
  const workspaceId = workspaces[0].id;
  const contacts = await db!<Array<{ id: string; phone: string }>>`
    INSERT INTO contacts (phone, channel_origin, name, email)
    VALUES (
      ${`+54911${randomUUID().replace(/\D/gu, '').padEnd(8, '1').slice(0, 8)}`},
      'whatsapp',
      ${['name', 'both'].includes(input.omitIdentity ?? '') ? null : 'Lead Example'},
      ${['email', 'both'].includes(input.omitIdentity ?? '') ? null : 'lead@example.test'}
    )
    RETURNING id,phone
  `;
  const contactId = contacts[0].id;
  if (!input.omitIdentity) await seedWrittenCallIntakeV1({ close_evidence_conversation: true, phone: (contacts[0] as { id: string; phone: string }).phone, nombre: 'Lead', apellido: 'Example', correo: 'lead@example.test' }, db!);
  await db!`INSERT INTO workspace_contacts (workspace_id, contact_id) VALUES (${workspaceId}::uuid, ${contactId}::uuid)`;
  const offerings = await db!<Array<{ id: string }>>`
    INSERT INTO offerings (
      workspace_id, code, display_name, offering_type, status, description,
      price_type, price_amount, currency, billing_interval
    ) VALUES (
      ${workspaceId}::uuid, 'retell_course', 'Retell Course', 'course', 'active', 'Canonical course',
      'fixed', 360, 'USD', 'custom'
    ) RETURNING id
  `;
  await db!`
    INSERT INTO offering_payment_configs (offering_id, provider, checkout_mode, environment, status)
    VALUES (${offerings[0].id}::uuid, 'fake', ${input.planMode ?? 'payment'}, 'test', 'active')
  `;
  return { workspaceId, workspaceSlug, contactId, offeringId: offerings[0].id };
}

function sender() {
  const calls: Array<Record<string, unknown>> = [];
  const settledKeys = new Map<string, string>();
  return {
    calls,
    send: async (input: Record<string, unknown>) => {
      const key = String(input.idempotencyKey);
      const settledDeliveryId = settledKeys.get(key);
      if (settledDeliveryId) {
        return { outcome: 'sent' as const, channel: 'whatsapp' as const, providerMessageId: 'wamid.test', deliveryId: settledDeliveryId, reason: null };
      }
      calls.push(input);
      const deliveryId = randomUUID();
      settledKeys.set(key, deliveryId);
      return { outcome: 'sent' as const, channel: 'whatsapp' as const, providerMessageId: 'wamid.test', deliveryId, reason: null };
    },
  };
}

async function callFixture(input: {
  readonly planMode?: 'payment' | 'subscription';
  readonly omitOneTime?: boolean;
  readonly selectedPaymentPlan?: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  readonly courseInCallSnapshot?: string;
  readonly selectedOfferingCode?: string | null;
  readonly omitIdentity?: 'name' | 'email' | 'both';
} = {}) {
  const ids = await fixture(input);
  const conversations = await db!<Array<{ id: string }>>`
    INSERT INTO conversations (contact_id, channel) VALUES (${ids.contactId}::uuid, 'whatsapp') RETURNING id
  `;
  const conversationId = conversations[0].id;
  const messages = await db!<Array<{ id: string }>>`
    INSERT INTO messages (conversation_id, contact_id, direction, content, conversation_seq)
    VALUES (${conversationId}::uuid, ${ids.contactId}::uuid, 'inbound', 'Llamame', 1) RETURNING id
  `;
  await db!`
    INSERT INTO conversation_sales_context_states_v1 (
      workspace_id, conversation_id, contact_id, selected_offering_code, selected_payment_plan
    )
    VALUES (
      ${ids.workspaceId}::uuid, ${conversationId}::uuid, ${ids.contactId}::uuid,
      ${input.selectedOfferingCode === undefined ? 'retell_course' : input.selectedOfferingCode}, ${input.selectedPaymentPlan ?? null}
    )
  `;
  const callId = randomUUID();
  const context = {
    call_id: callId, nombre_lead: '', curso_interes: input.courseInCallSnapshot ?? 'retell_course', pais: '', email_lead: '',
    resumen_whatsapp: '', prompt_version: 'test',
  };
  await db!`
    INSERT INTO call_sessions (
      id, source_turn_id, contact_id, conversation_id, provider, provider_call_id,
      request_idempotency_key, status, consent_source_message_id, context_snapshot,
      context_hash, prompt_version
    ) VALUES (
      ${callId}::uuid, ${messages[0].id}::uuid, ${ids.contactId}::uuid, ${conversationId}::uuid,
      'retell', ${`retell:${callId}`}, ${`retell-test:${callId}`}, 'provider_accepted',
      ${messages[0].id}::uuid, ${db!.json(context)}, decode(${hashCallContext(context)}, 'hex'), 'test'
    )
  `;
  return { ...ids, callId, conversationId };
}

run('Retell five tools PostgreSQL adapter', () => {
  it.each(['identity', 'support', 'quarantine', 'pilot'] as const)('revalidates a reserved voice package before reuse after %s changes', async change => {
    const ids = await callFixture({ selectedPaymentPlan: 'one_time' });
    const request = { call_id: ids.callId, workspace_id: ids.workspaceId, contact_id: ids.contactId,
      conversation_id: ids.conversationId, paid_offering_id: ids.offeringId, paid_offering_code: 'retell_course',
      plan_code: 'one_time' as const, payment_link_url: 'https://buy.stripe.com/voice-reuse-gates', promotional_course_codes: [] };
    const first = await reserveVoicePromotionCheckoutV4(db!, request);
    const [before] = await db!`SELECT registration_name,registration_email FROM payments WHERE id=${first.payment_id}::uuid`;
    try {
      if (change === 'identity') {
        const [contact] = await db!`SELECT phone FROM contacts WHERE id=${ids.contactId}::uuid`;
        vi.stubEnv('BUSINESS_WORKSPACE_SLUG', ids.workspaceSlug);
        await seedWrittenCallIntakeV1({ phone: contact.phone, keep_existing_conversation: true,
          nombre: 'Lead', apellido: 'Example', correo: 'changed@example.test' }, db!);
      } else if (change === 'support') {
        await db!`INSERT INTO contact_support_holds(workspace_id,contact_id,conversation_id,kind)
          VALUES(${ids.workspaceId}::uuid,${ids.contactId}::uuid,${ids.conversationId}::uuid,'access')`;
      } else if (change === 'quarantine') {
        await db!`UPDATE payments SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
          WHERE id=${first.payment_id}::uuid`;
      } else {
        const [contact] = await db!`SELECT phone FROM contacts WHERE id=${ids.contactId}::uuid`;
        const scope = { workspaceId: ids.workspaceId, wabaId: String(randomInt(1_000_000, 9_999_999)), phoneNumberId: String(randomInt(1_000_000, 9_999_999)) };
        const [thread] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
          VALUES(${ids.contactId}::uuid,'whatsapp_cloud',${scope.wabaId + ':' + scope.phoneNumberId},'whatsapp',${contact.phone.slice(1)},
            ${db!.json({ workspace_id: ids.workspaceId, business_account_id: scope.wabaId, bot_phone_number_id: scope.phoneNumberId })}) RETURNING id`;
        await db!`UPDATE conversations SET channel_thread_id=${thread.id}::uuid WHERE id=${ids.conversationId}::uuid`;
        await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
        await db!`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
          VALUES(${ids.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${contact.phone.slice(1)},${ids.contactId}::uuid,${thread.id}::uuid)`;
        vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
        stubWhatsAppPilotFixture(scope, contact.phone, ['turn', 'message']); // payment permission withdrawn
      }
      await expect(reserveVoicePromotionCheckoutV4(db!, request)).rejects.toMatchObject({
        code: change === 'identity' ? 'PAYMENT_CONTACT_CHANGED' : change === 'support' ? 'SUPPORT_HOLD_OPEN' : 'PILOT_SCOPE_DENIED',
      });
      expect(await db!`SELECT registration_name,registration_email FROM payments WHERE id=${first.payment_id}::uuid`).toEqual([before]);
      expect(await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([['Drift Name', 'drift@example.test'], [null, null]])('uses the written canonical identity when raw cache drifts (%s)', async (name, email) => {
    const ids = await callFixture({ selectedPaymentPlan: 'one_time' });
    await db!`UPDATE contacts SET name=${name},email=${email} WHERE id=${ids.contactId}::uuid`;
    const store = new PostgresRetellOrchestrationStore(db!, { paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/canonical-voice' }, sendOutbound: sender().send });
    expect(await store.requestAgentAPaymentLink({ callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug, course: 'retell_course', paymentPlan: 'one_time' })).toMatchObject({ sent: true });
    expect(await db!`SELECT registration_name,registration_email FROM payments WHERE contact_id=${ids.contactId}::uuid`)
      .toEqual([{ registration_name: 'Lead Example', registration_email: 'lead@example.test' }]);
    // Reservation does not repair a stale cache as a side effect.
    expect(await db!`SELECT name,email FROM contacts WHERE id=${ids.contactId}::uuid`).toEqual([{ name, email }]);
  });

  it('never fills a retracted canonical email from the raw cache in a voice payment request', async () => {
    const ids = await callFixture({ selectedPaymentPlan: 'one_time' });
    await db!`UPDATE contacts SET contact_profile_v1=jsonb_set(jsonb_set(contact_profile_v1,
      '{fields,correo,value}','null'::jsonb),'{fields,correo,status}','"retracted"'::jsonb),email='raw@example.test'
      WHERE id=${ids.contactId}::uuid`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, { paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/canonical-voice' }, sendOutbound: outbound.send });
    expect(await store.requestAgentAPaymentLink({ callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug, course: 'retell_course', paymentPlan: 'one_time' }))
      .toMatchObject({ sent: false, reason: 'CONTACT_EMAIL_REQUIRED' });
    expect(outbound.calls).toHaveLength(0);
    expect(await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`).toHaveLength(0);
  });

  it.each([['normal', false], ['voice_package', false], ['normal', true], ['voice_package', true]] as const)(
    'locks the contact before sales context and sale in the %s voice path (retract=%s)', async (mode, retract) => {
    const ids = await callFixture({ selectedPaymentPlan: 'one_time' });
    const [holder, requester] = openIndependentLocalTestDatabases(2);
    const [{ pid }] = await requester<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    let release!: () => void;
    let acquired!: () => void;
    let held!: DbClient;
    const released = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const holding = holder.begin(async tx => {
      held = tx;
      await tx`SELECT id FROM contacts WHERE id=${ids.contactId}::uuid FOR UPDATE`;
      acquired();
      await released;
    });
    let pending: Promise<unknown> | null = null;
    try {
      await locked;
      const store = new PostgresRetellOrchestrationStore(requester, { paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/lock-voice' }, sendOutbound: sender().send });
      pending = (mode === 'normal' ? store.requestAgentAPaymentLink({ callId: ids.callId, contactId: ids.contactId,
        conversationId: ids.conversationId, workspaceSlug: ids.workspaceSlug, course: 'retell_course', paymentPlan: 'one_time' })
        : reserveVoicePromotionCheckoutV4(requester, { call_id: ids.callId, workspace_id: ids.workspaceId,
          contact_id: ids.contactId, conversation_id: ids.conversationId, paid_offering_id: ids.offeringId,
          paid_offering_code: 'retell_course', plan_code: 'one_time', payment_link_url: 'https://buy.stripe.com/lock-voice',
          promotional_course_codes: [] })).then(result => result, error => error);
      let waiting = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [activity] = await db!`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`;
        if (activity?.wait_event_type === 'Lock') { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      // While it waits on the contact, the requester must not own either later lock.
      await held`SELECT conversation_id FROM conversation_sales_context_states_v1
        WHERE workspace_id=${ids.workspaceId}::uuid AND conversation_id=${ids.conversationId}::uuid FOR UPDATE NOWAIT`;
      const [sale] = await held<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(
        ${`payment-sale:${ids.workspaceId}:${ids.contactId}:${ids.offeringId}`}::text,0)) AS acquired`;
      expect(sale.acquired).toBe(true);
      if (retract) await held`UPDATE contacts SET contact_profile_v1=jsonb_set(jsonb_set(contact_profile_v1,
        '{fields,correo,value}','null'::jsonb),'{fields,correo,status}','"retracted"'::jsonb)
        WHERE id=${ids.contactId}::uuid`;
      release();
      await holding;
      const result = await pending;
      if (retract) {
        expect(result).toMatchObject(mode === 'normal'
          ? { sent: false, reason: 'CONTACT_EMAIL_REQUIRED' } : { code: 'PAYMENT_CONTACT_REQUIRED' });
        expect(await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`).toHaveLength(0);
      } else {
        expect(result).not.toBeInstanceOf(Error);
        expect(result).toMatchObject(mode === 'normal' ? { sent: true } : { payment_id: expect.any(String) });
      }
    } finally {
      release();
      await holding;
      await pending;
      await Promise.all([holder.end(), requester.end()]);
    }
  });

  it('requires a Stripe paid event for the exact voice package and call', async () => {
    const ids = await callFixture();
    const [bonus] = await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId},'voice_bonus_one','Voice Bonus One','course','active','Bonus','free') RETURNING code`;
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-pack-v4' },
      sendOutbound: sender().send,
    });
    await expect(store.requestAgentAPaymentLink({callId: ids.callId, contactId: ids.contactId,
      conversationId: ids.conversationId, workspaceSlug: ids.workspaceSlug, course: 'retell_course',
      paymentPlan: 'monthly_12', promotionalCourses: [bonus.code]})).resolves.toMatchObject({sent:true});
    const [payment] = await db!`INSERT INTO payments (workspace_id,contact_id,offering_id,amount,currency,status,
      provider,environment,checkout_mode,idempotency_key,paid_at,source_conversation_id,voice_checkout_package_id)
      SELECT workspace_id,contact_id,offering_id,amount,currency,'paid','stripe','test',checkout_mode,
        ${randomUUID()},now(),source_conversation_id,voice_checkout_package_id FROM payments
      WHERE workspace_id=${ids.workspaceId} AND voice_checkout_package_id IS NOT NULL RETURNING id`;
    expect(await hasRetellStripePayment(db!, ids.callId)).toBe(false);
    await db!`INSERT INTO payment_events(payment_id,provider,provider_event_id,event_type)
      VALUES (${payment.id},'stripe',${randomUUID()},'checkout_completed_paid')`;
    expect(await hasRetellStripePayment(db!, ids.callId)).toBe(true);
    expect(await hasRetellStripePayment(db!, ids.callId, {workspaceId:ids.workspaceId, contactId:randomUUID()})).toBe(false);
  });

  it('seals an Agent B v4 pack while charging only one course and preserves it on resend', async () => {
    const ids = await callFixture();
    const bonuses = await db!<Array<{ id: string; code: string }>>`
      INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES
        (${ids.workspaceId}::uuid,'voice_bonus_one','Voice Bonus One','course','active','Bonus','free'),
        (${ids.workspaceId}::uuid,'voice_bonus_two','Voice Bonus Two','course','active','Bonus','free'),
        (${ids.workspaceId}::uuid,'voice_bonus_three','Voice Bonus Three','course','active','Bonus','free')
      RETURNING id,code`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-pack-v4' },
      sendOutbound: outbound.send,
    });
    const request = { callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12' as const,
      promotionalCourses:bonuses.map((bonus)=>bonus.code) };

    await expect(store.requestAgentAPaymentLink(request)).resolves.toMatchObject({sent:true});
    await expect(store.requestAgentAPaymentLink({...request,promotionalCourses:undefined}))
      .resolves.toMatchObject({sent:true});
    expect(outbound.calls).toHaveLength(1);
    const [payment]=await db!`SELECT id,amount::text AS amount,plan_code,voice_checkout_package_id
      FROM payments WHERE contact_id=${ids.contactId}::uuid`;
    expect(payment).toMatchObject({amount:'30.00',plan_code:'monthly_12'});
    expect(payment.voice_checkout_package_id).toBeTruthy();
    await expect(db!`SELECT promotion.active FROM voice_checkout_packages_v4 package
      JOIN promotions promotion ON promotion.id=package.promotion_id
      WHERE package.id=${payment.voice_checkout_package_id}::uuid`).resolves.toEqual([{active:false}]);
    await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
      WHERE payment_id=${payment.id}::uuid ORDER BY position`).resolves.toEqual([
        {offering_code_snapshot:'voice_bonus_one'},
        {offering_code_snapshot:'voice_bonus_two'},
        {offering_code_snapshot:'voice_bonus_three'},
      ]);
    await expect(store.readCourseBonusPromotion({callId:ids.callId,contactId:ids.contactId,
      conversationId:ids.conversationId,workspaceSlug:ids.workspaceSlug,course:'retell_course'}))
      .resolves.toMatchObject({bonusOfferings:[
        {code:'voice_bonus_one',displayName:'Voice Bonus One'},
        {code:'voice_bonus_two',displayName:'Voice Bonus Two'},
        {code:'voice_bonus_three',displayName:'Voice Bonus Three'},
      ]});

    await db!`UPDATE payments SET status='creating_checkout' WHERE id=${payment.id}::uuid`;
    await db!`UPDATE payments SET status='pending',provider_session_id=${`cs_voice_${randomUUID()}`}
      WHERE id=${payment.id}::uuid`;
    await db!`UPDATE payments SET status='paid',paid_at=clock_timestamp() WHERE id=${payment.id}::uuid`;
    await db!`INSERT INTO fulfillment_jobs(payment_id,workspace_id)
      VALUES (${payment.id}::uuid,${ids.workspaceId}::uuid)`;
    const centralCalls: Array<Record<string,unknown>>=[];
    const centralFetch=(async (url:string,init:RequestInit)=>{
      const requestBody=JSON.parse(String(init.body)) as Record<string,unknown>;
      centralCalls.push(requestBody);
      return new Response(JSON.stringify({
        payment_id:payment.id,enrollment_id:'voice-enrollment',student_id:'voice-student',
        enrollment_status:'active',student_was_created:true,supports_partial_recovery:true,
        access:{login_email:'lead@example.test',welcome_sent:true},created_at:new Date().toISOString(),
        bonus_enrollments:bonuses.map((bonus)=>({offering_code:bonus.code,enrollment_status:'active'})),
      }),{status:201});
    }) as unknown as typeof fetch;
    const centralConfig:CentralCargaConfig={enabled:true,baseUrl:'https://central.test/central-carga',
      signingSecret:'voice-contract-v4-test-secret',environment:'live',paidAfter:new Date('2020-01-01T00:00:00Z')};
    await expect(runEnrollmentWorker({scoped:true,payment_id:payment.id},{sql:db!,config:centralConfig,
      fetchImpl:centralFetch,bonusConfig:{enabled:true,fulfillmentPaused:false}}))
      .resolves.toMatchObject({completed:1,dead_lettered:0});
    expect(centralCalls).toHaveLength(1);
    expect((centralCalls[0].bonus_offerings as Array<{code:string}>).map((entry)=>entry.code))
      .toEqual(bonuses.map((bonus)=>bonus.code));
    await expect(db!`SELECT offering_code FROM central_bonus_enrollment_items
      WHERE payment_id=${payment.id}::uuid ORDER BY position`).resolves.toEqual(
      bonuses.map((bonus)=>({offering_code:bonus.code})),
    );
    await expect(db!`SELECT kind FROM post_sale_notifications WHERE payment_id=${payment.id}::uuid
      ORDER BY kind`).resolves.toEqual([{kind:'access_ready'},{kind:'payment_received'}]);
  });

  it('rejects an invalid v4 pack atomically with the contract reason', async () => {
    const ids = await callFixture();
    const [foreignWorkspace] = await db!<Array<{id:string}>>`
      INSERT INTO workspaces(slug,display_name) VALUES (${`voice-foreign-${randomUUID()}`},'Foreign') RETURNING id`;
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES
        (${ids.workspaceId}::uuid,'voice_valid_bonus','Voice Valid','course','active','Bonus','free'),
        (${ids.workspaceId}::uuid,'voice_inactive_bonus','Voice Inactive','course','inactive','Bonus','free'),
        (${foreignWorkspace.id}::uuid,'voice_foreign_bonus','Voice Foreign','course','active','Bonus','free')`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-pack-invalid' },
      sendOutbound: outbound.send,
    });
    const request = { callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'one_time' as const };

    await expect(store.requestAgentAPaymentLink({...request,promotionalCourses:['missing']}))
      .resolves.toMatchObject({sent:false,reason:'PROMOTIONAL_COURSE_INVALID'});
    await expect(store.requestAgentAPaymentLink({...request,promotionalCourses:['retell_course']}))
      .resolves.toMatchObject({sent:false,reason:'PROMOTIONAL_COURSE_INVALID'});
    await expect(store.requestAgentAPaymentLink({...request,promotionalCourses:['voice_inactive_bonus']}))
      .resolves.toMatchObject({sent:false,reason:'PROMOTIONAL_COURSE_INVALID'});
    await expect(store.requestAgentAPaymentLink({...request,promotionalCourses:['voice_foreign_bonus']}))
      .resolves.toMatchObject({sent:false,reason:'PROMOTIONAL_COURSE_INVALID'});
    await expect(store.requestAgentAPaymentLink({...request,
      promotionalCourses:['voice_valid_bonus','voice_valid_bonus']}))
      .resolves.toMatchObject({sent:false,reason:'PROMOTIONAL_COURSE_INVALID'});
    expect(outbound.calls).toHaveLength(0);
    await expect(db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`).resolves.toEqual([]);
    await expect(db!`SELECT id FROM voice_checkout_packages_v4 WHERE contact_id=${ids.contactId}::uuid`)
      .resolves.toEqual([]);
  });

  it('treats an explicit empty voice package as the latest accepted package', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_removed_bonus','Voice Removed Bonus','course','active','Bonus','free')`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-empty-revision' },
      sendOutbound: outbound.send,
    });
    const common={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12' as const};
    await expect(store.requestAgentAPaymentLink({...common,promotionalCourses:['voice_removed_bonus']}))
      .resolves.toMatchObject({sent:true});
    await expect(store.requestAgentAPaymentLink({...common,promotionalCourses:[]}))
      .resolves.toMatchObject({sent:true});
    const payments=await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid ORDER BY created_at`;
    expect(payments).toHaveLength(2);
    await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
      WHERE payment_id=${payments[1].id}::uuid`).resolves.toEqual([]);
    await expect(store.readCourseBonusPromotion({callId:ids.callId,contactId:ids.contactId,
      conversationId:ids.conversationId,workspaceSlug:ids.workspaceSlug,course:'retell_course'}))
      .resolves.toBeNull();
  });

  it('reserves one voice package and one payment under concurrent duplicate requests', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_concurrent_bonus','Voice Concurrent','course','active','Bonus','free')`;
    const outbound=sender();
    const store=new PostgresRetellOrchestrationStore(db!,{
      paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-concurrent'},sendOutbound:outbound.send,
    });
    const request={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12' as const,
      promotionalCourses:['voice_concurrent_bonus']};
    const results=await Promise.all([store.requestAgentAPaymentLink(request),store.requestAgentAPaymentLink(request)]);
    expect(results.every((result)=>result.sent)).toBe(true);
    expect(outbound.calls).toHaveLength(1);
    await expect(db!`SELECT count(*)::integer AS count FROM payments WHERE contact_id=${ids.contactId}::uuid`)
      .resolves.toEqual([{count:1}]);
    await expect(db!`SELECT count(*)::integer AS count FROM voice_checkout_packages_v4
      WHERE contact_id=${ids.contactId}::uuid`).resolves.toEqual([{count:1}]);
  });

  it('inherits the committed voice package when an explicit request races an omitted-field retry', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_omit_race_bonus','Voice Omit Race Bonus',
        'course','active','Bonus','free')`;
    const outbound=sender();
    const store=new PostgresRetellOrchestrationStore(db!,{
      paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-omit-race'},sendOutbound:outbound.send,
    });
    const common={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12' as const};
    const explicit=store.requestAgentAPaymentLink({...common,promotionalCourses:['voice_omit_race_bonus']});
    const omitted=store.requestAgentAPaymentLink(common);
    const results=await Promise.all([explicit,omitted]);

    expect(results.every((result)=>result.sent)).toBe(true);
    expect(outbound.calls).toHaveLength(1);
    const payments=await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`;
    expect(payments).toHaveLength(1);
    await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
      WHERE payment_id=${payments[0].id}::uuid`).resolves.toEqual([
        {offering_code_snapshot:'voice_omit_race_bonus'},
      ]);
  });

  it('reuses the current package from a prior call and keeps it on an omitted-field resend', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_later_call_bonus','Voice Later Call Bonus',
        'course','active','Bonus','free')`;
    const outbound=sender();
    const store=new PostgresRetellOrchestrationStore(db!,{
      paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-later-call'},sendOutbound:outbound.send,
    });
    const first={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12' as const,
      promotionalCourses:['voice_later_call_bonus']};
    await expect(store.requestAgentAPaymentLink(first)).resolves.toMatchObject({sent:true});

    await db!`UPDATE call_sessions SET status='completed' WHERE id=${ids.callId}::uuid`;
    const [source]=await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${ids.conversationId}::uuid,${ids.contactId}::uuid,'inbound','Volveme a llamar')
      RETURNING id AS source_turn_id`;
    const laterCallId=randomUUID();
    const context={call_id:laterCallId,nombre_lead:'',curso_interes:'retell_course',pais:'',email_lead:'',
      resumen_whatsapp:'',prompt_version:'test'};
    await db!`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,provider,provider_call_id,
        request_idempotency_key,status,consent_source_message_id,context_snapshot,context_hash,prompt_version)
      VALUES (${laterCallId}::uuid,${source.source_turn_id}::uuid,${ids.contactId}::uuid,
        ${ids.conversationId}::uuid,'retell',${`retell:${laterCallId}`},${`retell-test:${laterCallId}`},
        'provider_accepted',${source.source_turn_id}::uuid,${db!.json(context)},
        decode(${hashCallContext(context)},'hex'),'test')`;
    const later={...first,callId:laterCallId};
    await expect(store.requestAgentAPaymentLink(later)).resolves.toMatchObject({sent:true});
    await expect(store.requestAgentAPaymentLink({...later,promotionalCourses:undefined}))
      .resolves.toMatchObject({sent:true});
    await expect(store.readCourseBonusPromotion({callId:laterCallId,contactId:ids.contactId,
      conversationId:ids.conversationId,workspaceSlug:ids.workspaceSlug,course:'retell_course'}))
      .resolves.toMatchObject({bonusOfferings:[{code:'voice_later_call_bonus'}]});
    expect(outbound.calls).toHaveLength(1);
    const payments=await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`;
    expect(payments).toHaveLength(1);
    await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
      WHERE payment_id=${payments[0].id}::uuid`).resolves.toEqual([
        {offering_code_snapshot:'voice_later_call_bonus'},
      ]);
  });

  it('serializes a voice revision against a concurrent payment webhook without deadlock', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_webhook_race_bonus','Voice Webhook Race Bonus',
        'course','active','Bonus','free')`;
    const outbound=sender();
    const store=new PostgresRetellOrchestrationStore(db!,{
      paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-webhook-race'},sendOutbound:outbound.send,
    });
    const common={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',promotionalCourses:['voice_webhook_race_bonus']};
    await expect(store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_12'}))
      .resolves.toMatchObject({sent:true});
    const [payment]=await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`;

    const [revision,event]=await Promise.all([
      store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_6'}),
      recordPaymentEvent(db!,{payment_id:payment.id,provider:'internal',provider_event_id:randomUUID(),
        event:{type:'checkout_creation_started'},payload:{}}),
    ]);

    expect(event.outcome).toBe('applied');
    expect(revision.sent || revision.reason==='PAYMENT_RECONCILIATION_REQUIRED').toBe(true);
    const payments=await db!`SELECT id,status FROM payments WHERE contact_id=${ids.contactId}::uuid ORDER BY created_at`;
    if (revision.sent) {
      expect(payments).toHaveLength(2);
      await expect(db!`SELECT replacement_payment_id FROM payment_intent_supersessions
        WHERE payment_id=${payment.id}::uuid`).resolves.toHaveLength(1);
    } else {
      expect(payments).toHaveLength(1);
    }
  });

  it('revises the plan inside one call and carries the exact same v4 package forward', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_plan_bonus','Voice Plan Bonus','course','active','Bonus','free')`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-plan-revision' },
      sendOutbound: outbound.send,
    });
    const common = {callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',promotionalCourses:['voice_plan_bonus']};

    await expect(store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_12'}))
      .resolves.toMatchObject({sent:true});
    await expect(store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_6'}))
      .resolves.toMatchObject({sent:true});
    expect(outbound.calls).toHaveLength(2);
    const payments=await db!`SELECT id,plan_code,voice_checkout_package_id FROM payments
      WHERE contact_id=${ids.contactId}::uuid ORDER BY created_at`;
    expect(payments).toHaveLength(2);
    expect(payments[0].voice_checkout_package_id).toBe(payments[1].voice_checkout_package_id);
    await expect(db!`SELECT reason,replacement_payment_id FROM payment_intent_supersessions
      WHERE payment_id=${payments[0].id}::uuid`).resolves.toEqual([
        {reason:'VOICE_CHECKOUT_REVISED',replacement_payment_id:payments[1].id},
      ]);
    for (const payment of payments) {
      await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
        WHERE payment_id=${payment.id}::uuid`).resolves.toEqual([
          {offering_code_snapshot:'voice_plan_bonus'},
        ]);
    }
  });

  it('carries the exact voice package into a later WhatsApp plan revision', async () => {
    const ids = await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_whatsapp_revision_bonus','Voice WhatsApp Revision Bonus',
        'course','active','Bonus','free')`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/voice-whatsapp-revision' },
      sendOutbound: outbound.send,
    });
    await expect(store.requestAgentAPaymentLink({
      callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'monthly_12',
      promotionalCourses:['voice_whatsapp_revision_bonus'],
    })).resolves.toMatchObject({sent:true});
    const [previous]=await db!`SELECT id,voice_checkout_package_id FROM payments
      WHERE contact_id=${ids.contactId}::uuid`;
    const [source]=await db!`SELECT source_turn_id FROM call_sessions WHERE id=${ids.callId}::uuid`;

    const revised=await replacePendingCheckoutV1(db!,{
      workspace_id:ids.workspaceId,contact_id:ids.contactId,conversation_id:ids.conversationId,
      offering_id:ids.offeringId,previous_payment_id:previous.id,plan_code:'monthly_6',
      payment_link_url:'https://buy.stripe.com/voice-whatsapp-revision',
      idempotency_key:`voice-whatsapp-revision:${randomUUID()}`,source_turn_id:source.source_turn_id,
    });

    expect(revised).toMatchObject({outcome:'replaced',reason:'PLAN_CHANGED',replaced_payment_id:previous.id});
    await expect(db!`SELECT voice_checkout_package_id FROM payments WHERE id=${revised.payment_id}::uuid`)
      .resolves.toEqual([{voice_checkout_package_id:previous.voice_checkout_package_id}]);
    await expect(db!`SELECT offering_code_snapshot FROM payment_bonus_offerings
      WHERE payment_id=${revised.payment_id}::uuid`).resolves.toEqual([
        {offering_code_snapshot:'voice_whatsapp_revision_bonus'},
      ]);
  });

  it('never rewrites a paid voice package', async () => {
    const ids=await callFixture();
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
      VALUES (${ids.workspaceId}::uuid,'voice_paid_bonus','Voice Paid Bonus','course','active','Bonus','free')`;
    const outbound=sender();
    const store=new PostgresRetellOrchestrationStore(db!,{
      paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-paid'},sendOutbound:outbound.send,
    });
    const common={callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
      workspaceSlug:ids.workspaceSlug,course:'retell_course',promotionalCourses:['voice_paid_bonus']};
    await expect(store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_12'}))
      .resolves.toMatchObject({sent:true});
    const [payment]=await db!`SELECT id FROM payments WHERE contact_id=${ids.contactId}::uuid`;
    await db!`UPDATE payments SET status='creating_checkout' WHERE id=${payment.id}::uuid`;
    await db!`UPDATE payments SET status='pending',provider_session_id=${`cs_paid_${randomUUID()}`}
      WHERE id=${payment.id}::uuid`;
    await db!`UPDATE payments SET status='paid',paid_at=clock_timestamp() WHERE id=${payment.id}::uuid`;
    await expect(store.requestAgentAPaymentLink({...common,paymentPlan:'monthly_6'}))
      .resolves.toEqual({sent:false,reference:null,reason:'PAYMENT_RECONCILIATION_REQUIRED'});
    await expect(db!`SELECT count(*)::integer AS count FROM payments WHERE contact_id=${ids.contactId}::uuid`)
      .resolves.toEqual([{count:1}]);
  });

  it('routes one fixed payment option through Agent A in the exact originating conversation', async () => {
    const ids = await callFixture();
    const outbound = sender();
    const paymentLinkResolver = { resolve: () => 'https://buy.stripe.com/test-fixed-link' };
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver,
      sendOutbound: outbound.send,
    });
    const callId = ids.callId;
    const request = {
      callId,
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug,
      course: 'retell_course',
      paymentPlan: 'one_time' as const,
    };
    const first = await store.requestAgentAPaymentLink(request);
    const replay = await store.requestAgentAPaymentLink(request);
    expect(first).toMatchObject({ sent: true, channel: 'whatsapp' });
    expect(replay).toEqual(first);
    expect(outbound.calls).toHaveLength(1);
    expect(outbound.calls[0]).toMatchObject({
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      purpose: 'transactional',
    });
    expect(outbound.calls[0]).not.toHaveProperty('preferredChannel');
    expect(String(outbound.calls[0]?.text)).toMatch(
      /https:\/\/buy\.stripe\.com\/test-fixed-link\?client_reference_id=[0-9a-f-]{36}/u,
    );
    await expect(db!<Array<{ count: string; plan_code: string }>>`
      SELECT count(*)::text AS count, max(plan_code) AS plan_code
      FROM payments WHERE workspace_id = ${ids.workspaceId}::uuid
    `).resolves.toEqual([{ count: '1', plan_code: 'one_time' }]);

    await expect(store.requestAgentAPaymentLink({ ...request, conversationId: randomUUID() }))
      .resolves.toMatchObject({ sent: false, reason: 'CONVERSATION_MISMATCH' });
    await expect(store.requestAgentAPaymentLink({ ...request, course: 'otro_curso' }))
      .resolves.toMatchObject({ sent: false, reason: 'COURSE_UNAVAILABLE' });
  });

  it('discovers an active voice promotion and freezes only that accepted promotion into the WhatsApp payment', async () => {
    const prior = process.env.CENTRAL_CARGA_BONUS_ENABLED;
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
    try {
      const ids = await callFixture();
      const [bonus] = await db!<Array<{ id: string; code: string }>>`
        INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
        VALUES (${ids.workspaceId}::uuid,${`retell_bonus_${randomUUID().slice(0,8)}`},'Retell Bonus','course','active','Bonus','free')
        RETURNING id,code`;
      const [promotion] = await db!<Array<{ id: string; promotion_code: string }>>`
        INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
        VALUES (${ids.workspaceId}::uuid,${`retell_promo_${randomUUID().slice(0,8)}`},${ids.offeringId}::uuid,
          ARRAY['voice']::text[],true) RETURNING id,promotion_code`;
      await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
        VALUES (${promotion.id}::uuid,${ids.workspaceId}::uuid,${bonus.id}::uuid,1)`;
      const outbound = sender();
      const store = new PostgresRetellOrchestrationStore(db!, {
        paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/promoted-voice-link' },
        sendOutbound: outbound.send,
      });
      await expect(store.readCourseBonusPromotion({
        callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
        workspaceSlug: ids.workspaceSlug, course: 'retell_course',
      })).resolves.toEqual({
        promotionCode: promotion.promotion_code,
        bonusOfferings: [{ code: bonus.code, displayName: 'Retell Bonus' }],
      });
      const [lateBonus] = await db!<Array<{ id: string; code: string }>>`
        INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
        VALUES (${ids.workspaceId}::uuid,${`retell_late_${randomUUID().slice(0,8)}`},'Late Bonus',
          'course','active','Late','free') RETURNING id,code`;
      await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
        VALUES (${promotion.id}::uuid,${ids.workspaceId}::uuid,${lateBonus.id}::uuid,2)`;
      await expect(store.readCourseBonusPromotion({
        callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
        workspaceSlug: ids.workspaceSlug, course: 'retell_course',
      })).resolves.toEqual({
        promotionCode: promotion.promotion_code,
        bonusOfferings: [{ code: bonus.code, displayName: 'Retell Bonus' }],
      });
      const request = { callId:ids.callId,contactId:ids.contactId,conversationId:ids.conversationId,
        workspaceSlug:ids.workspaceSlug,course:'retell_course',paymentPlan:'one_time' as const,
        promotionCode:promotion.promotion_code };
      await expect(store.requestAgentAPaymentLink(request)).resolves.toMatchObject({ sent:true });
      await expect(store.requestAgentAPaymentLink(request)).resolves.toMatchObject({ sent:true });
      expect(outbound.calls).toHaveLength(1);
      await expect(db!`
        SELECT snapshot.offering_code_snapshot, snapshot.promotion_code_snapshot
        FROM payment_bonus_offerings snapshot
        JOIN payments payment ON payment.id=snapshot.payment_id
        WHERE payment.contact_id=${ids.contactId}::uuid
      `).resolves.toEqual([{
        offering_code_snapshot: bonus.code,
        promotion_code_snapshot: promotion.promotion_code,
      }]);
      await expect(db!`SELECT status,count(*)::int AS count FROM promotion_offers
        WHERE conversation_id=${ids.conversationId}::uuid GROUP BY status`).resolves.toEqual([{status:'attached',count:1}]);

      const other = await callFixture();
      const blockedOutbound = sender();
      const blocked = new PostgresRetellOrchestrationStore(db!, {
        paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/promoted-invalid-link' },
        sendOutbound: blockedOutbound.send,
      });
      await expect(blocked.requestAgentAPaymentLink({
        callId:other.callId,contactId:other.contactId,conversationId:other.conversationId,
        workspaceSlug:other.workspaceSlug,course:'retell_course',paymentPlan:'one_time',
        promotionCode:'invented_bonus',
      })).resolves.toMatchObject({sent:false,reason:'PROMOTION_NOT_AUTHORIZED'});
      expect(blockedOutbound.calls).toHaveLength(0);
    } finally {
      if (prior === undefined) delete process.env.CENTRAL_CARGA_BONUS_ENABLED;
      else process.env.CENTRAL_CARGA_BONUS_ENABLED = prior;
    }
  });

  it('keeps the WhatsApp package until the call explicitly replaces it, then voice wins', async () => {
    const prior = process.env.CENTRAL_CARGA_BONUS_ENABLED;
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
    try {
      const ids = await callFixture();
      const bonuses = await db!<Array<{ id:string; code:string; display_name:string }>>`
        INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
        VALUES
          (${ids.workspaceId}::uuid,${`photo_${randomUUID().slice(0,8)}`},'Fotografía',
            'course','active','Foto','free'),
          (${ids.workspaceId}::uuid,${`english_${randomUUID().slice(0,8)}`},'Inglés 2',
            'course','active','English','free')
        RETURNING id,code,display_name`;
      const [photo, english] = bonuses;
      const priorPayment=await reservePaymentLink(db!,{
        workspace_id:ids.workspaceId,contact_id:ids.contactId,offering_id:ids.offeringId,
        conversation_id:ids.conversationId,plan_code:'monthly_12',
        idempotency_key:`voice-replaces-reopened-whatsapp:${randomUUID()}`,
        payment_link_url:'https://buy.stripe.com/voice-replaces-whatsapp',
      });
      const [source]=await db!`SELECT source_turn_id FROM call_sessions WHERE id=${ids.callId}::uuid`;
      await retirePaymentForNegotiationV1(db!,{
        workspace_id:ids.workspaceId,contact_id:ids.contactId,
        conversation_id:ids.conversationId,offering_id:ids.offeringId,
      },priorPayment.payment_id,source.source_turn_id);
      const promotions = await db!<Array<{ id:string; promotion_code:string; channels:string[] }>>`
        INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
        VALUES
          (${ids.workspaceId}::uuid,${`dynamic_${randomUUID().slice(0,8)}`},${ids.offeringId}::uuid,
            ARRAY['text']::text[],true),
          (${ids.workspaceId}::uuid,${`voice_${randomUUID().slice(0,8)}`},${ids.offeringId}::uuid,
            ARRAY['voice']::text[],true)
        RETURNING id,promotion_code,channels`;
      const [dynamicPromotion, voicePromotion] = promotions;
      await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
        VALUES
          (${dynamicPromotion.id}::uuid,${ids.workspaceId}::uuid,${photo.id}::uuid,1),
          (${voicePromotion.id}::uuid,${ids.workspaceId}::uuid,${english.id}::uuid,1)`;
      const [offer] = await db!<Array<{ id:string }>>`
        INSERT INTO promotion_offers(
          workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,status,offered_at,
          accepted_at,expires_at)
        VALUES (${ids.workspaceId}::uuid,${ids.contactId}::uuid,${ids.conversationId}::uuid,
          ${dynamicPromotion.id}::uuid,${ids.offeringId}::uuid,'accepted',now(),now(),
          now()+interval '48 hours')
        RETURNING id`;
      await db!`INSERT INTO promotion_offer_bonus_offerings(
          offer_id,promotion_id,offering_id,promotion_code_snapshot,offering_code_snapshot,
          offering_display_name_snapshot,position)
        VALUES (${offer.id}::uuid,${dynamicPromotion.id}::uuid,${photo.id}::uuid,
          ${dynamicPromotion.promotion_code},${photo.code},${photo.display_name},1)`;
      await db!`UPDATE promotion_offers SET bonus_snapshot_sealed_at=now() WHERE id=${offer.id}::uuid`;

      const outbound=sender();
      const store = new PostgresRetellOrchestrationStore(db!,{
        paymentLinkResolver:{resolve:()=> 'https://buy.stripe.com/voice-replaces-whatsapp'},
        sendOutbound:outbound.send,
      });
      await expect(store.readCourseBonusPromotion({
        callId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
        workspaceSlug: ids.workspaceSlug,
        course: 'retell_course',
      })).resolves.toEqual({
        promotionCode: dynamicPromotion.promotion_code,
        bonusOfferings: [{ code: photo.code, displayName: photo.display_name }],
      });
      await expect(db!`SELECT promotion_id,status,voice_exposed_at IS NOT NULL AS voice_exposed
        FROM promotion_offers WHERE conversation_id=${ids.conversationId}::uuid`)
        .resolves.toEqual([{
          promotion_id: dynamicPromotion.id,
          status: 'accepted',
          voice_exposed: true,
        }]);
      await expect(store.requestAgentAPaymentLink({callId:ids.callId,contactId:ids.contactId,
        conversationId:ids.conversationId,workspaceSlug:ids.workspaceSlug,course:'retell_course',
        paymentPlan:'monthly_12',promotionalCourses:[english.code]})).resolves.toMatchObject({sent:true});
      await expect(store.readCourseBonusPromotion({callId:ids.callId,contactId:ids.contactId,
        conversationId:ids.conversationId,workspaceSlug:ids.workspaceSlug,course:'retell_course'}))
        .resolves.toMatchObject({bonusOfferings:[{code:english.code,displayName:english.display_name}]});
      await expect(db!`SELECT snapshot.offering_code_snapshot FROM payment_bonus_offerings snapshot
        JOIN payments payment ON payment.id=snapshot.payment_id
        WHERE payment.contact_id=${ids.contactId}::uuid`).resolves.toEqual([
        {offering_code_snapshot:english.code},
      ]);
    } finally {
      if (prior === undefined) delete process.env.CENTRAL_CARGA_BONUS_ENABLED;
      else process.env.CENTRAL_CARGA_BONUS_ENABLED = prior;
    }
  });

  it('retires an expired live package before creating the valid voice package', async () => {
    const prior = process.env.CENTRAL_CARGA_BONUS_ENABLED;
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
    try {
      const ids = await callFixture();
      const [bonus] = await db!<Array<{ id:string; code:string; display_name:string }>>`
        INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
        VALUES (${ids.workspaceId}::uuid,${`voice_expiry_bonus_${randomUUID().slice(0,8)}`},
          'Fotografía','course','active','Foto','free')
        RETURNING id,code,display_name`;
      const promotions = await db!<Array<{ id:string; promotion_code:string }>>`
        INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
        VALUES
          (${ids.workspaceId}::uuid,${`expired_offer_${randomUUID().slice(0,8)}`},
            ${ids.offeringId}::uuid,ARRAY['text']::text[],true),
          (${ids.workspaceId}::uuid,${`valid_voice_${randomUUID().slice(0,8)}`},
            ${ids.offeringId}::uuid,ARRAY['voice']::text[],true)
        RETURNING id,promotion_code`;
      const [expiredPromotion, voicePromotion] = promotions;
      await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
        VALUES (${voicePromotion.id}::uuid,${ids.workspaceId}::uuid,${bonus.id}::uuid,1)`;
      await db!`INSERT INTO promotion_offers(
          workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,status,
          created_at,expires_at)
        VALUES (${ids.workspaceId}::uuid,${ids.contactId}::uuid,${ids.conversationId}::uuid,
          ${expiredPromotion.id}::uuid,${ids.offeringId}::uuid,'pending_review',
          now()-interval '2 minutes',now()-interval '1 minute')`;

      const store = new PostgresRetellOrchestrationStore(db!);
      await expect(store.readCourseBonusPromotion({
        callId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
        workspaceSlug: ids.workspaceSlug,
        course: 'retell_course',
      })).resolves.toEqual({
        promotionCode: voicePromotion.promotion_code,
        bonusOfferings: [{ code: bonus.code, displayName: bonus.display_name }],
      });
      await expect(db!`SELECT promotion_id,status FROM promotion_offers
        WHERE conversation_id=${ids.conversationId}::uuid ORDER BY created_at`)
        .resolves.toEqual([
          { promotion_id: expiredPromotion.id, status: 'expired' },
          { promotion_id: voicePromotion.id, status: 'pending_review' },
        ]);
    } finally {
      if (prior === undefined) delete process.env.CENTRAL_CARGA_BONUS_ENABLED;
      else process.env.CENTRAL_CARGA_BONUS_ENABLED = prior;
    }
  });

  it('does not reuse a live package whose promotion validity has ended', async () => {
    const prior = process.env.CENTRAL_CARGA_BONUS_ENABLED;
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
    try {
      const ids = await callFixture();
      const bonuses = await db!<Array<{ id:string; code:string; display_name:string }>>`
        INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type)
        VALUES
          (${ids.workspaceId}::uuid,${`old_bonus_${randomUUID().slice(0,8)}`},'Curso vencido',
            'course','active','Old','free'),
          (${ids.workspaceId}::uuid,${`new_bonus_${randomUUID().slice(0,8)}`},'Marketing Digital',
            'course','active','New','free')
        RETURNING id,code,display_name`;
      const [oldBonus, newBonus] = bonuses;
      const promotions = await db!<Array<{ id:string; promotion_code:string }>>`
        INSERT INTO promotions(
          workspace_id,promotion_code,paid_offering_id,channels,active,valid_until)
        VALUES
          (${ids.workspaceId}::uuid,${`ended_promo_${randomUUID().slice(0,8)}`},
            ${ids.offeringId}::uuid,ARRAY['text']::text[],true,now()-interval '1 minute'),
          (${ids.workspaceId}::uuid,${`current_voice_${randomUUID().slice(0,8)}`},
            ${ids.offeringId}::uuid,ARRAY['voice']::text[],true,NULL)
        RETURNING id,promotion_code`;
      const [endedPromotion, voicePromotion] = promotions;
      await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
        VALUES
          (${endedPromotion.id}::uuid,${ids.workspaceId}::uuid,${oldBonus.id}::uuid,1),
          (${voicePromotion.id}::uuid,${ids.workspaceId}::uuid,${newBonus.id}::uuid,1)`;
      const [offer] = await db!<Array<{ id:string }>>`
        INSERT INTO promotion_offers(
          workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,status,
          offered_at,accepted_at,expires_at)
        VALUES (${ids.workspaceId}::uuid,${ids.contactId}::uuid,${ids.conversationId}::uuid,
          ${endedPromotion.id}::uuid,${ids.offeringId}::uuid,'accepted',now(),now(),
          now()+interval '48 hours') RETURNING id`;
      await db!`INSERT INTO promotion_offer_bonus_offerings(
          offer_id,promotion_id,offering_id,promotion_code_snapshot,offering_code_snapshot,
          offering_display_name_snapshot,position)
        VALUES (${offer.id}::uuid,${endedPromotion.id}::uuid,${oldBonus.id}::uuid,
          ${endedPromotion.promotion_code},${oldBonus.code},${oldBonus.display_name},1)`;
      await db!`UPDATE promotion_offers SET bonus_snapshot_sealed_at=now() WHERE id=${offer.id}::uuid`;

      const store = new PostgresRetellOrchestrationStore(db!);
      await expect(store.readCourseBonusPromotion({
        callId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
        workspaceSlug: ids.workspaceSlug,
        course: 'retell_course',
      })).resolves.toEqual({
        promotionCode: voicePromotion.promotion_code,
        bonusOfferings: [{ code: newBonus.code, displayName: newBonus.display_name }],
      });
      await expect(db!`SELECT promotion_id,status FROM promotion_offers
        WHERE conversation_id=${ids.conversationId}::uuid ORDER BY created_at`)
        .resolves.toEqual([
          { promotion_id: endedPromotion.id, status: 'cancelled' },
          { promotion_id: voicePromotion.id, status: 'pending_review' },
        ]);
    } finally {
      if (prior === undefined) delete process.env.CENTRAL_CARGA_BONUS_ENABLED;
      else process.env.CENTRAL_CARGA_BONUS_ENABLED = prior;
    }
  });

  it('lets Agent B select a canonical course during an early call and persists the sale before sending the link', async () => {
    const ids = await callFixture({ courseInCallSnapshot: '', selectedOfferingCode: null });
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/early-call-link' },
      sendOutbound: outbound.send,
    });

    await expect(store.requestAgentAPaymentLink({
      callId: ids.callId,
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug,
      course: 'retell_course',
      paymentPlan: 'monthly_12',
    })).resolves.toMatchObject({ sent: true });

    const states = await db!<Array<{
      selected_offering_code: string | null;
      selected_payment_plan: string | null;
      stage: string;
      awaiting_reply: string;
    }>>`
      SELECT selected_offering_code, selected_payment_plan, stage, awaiting_reply
      FROM conversation_sales_context_states_v1
      WHERE workspace_id = ${ids.workspaceId}::uuid
        AND conversation_id = ${ids.conversationId}::uuid
    `;
    expect(states[0]).toEqual({
      selected_offering_code: 'retell_course',
      selected_payment_plan: 'monthly_12',
      stage: 'payment_link_sent',
      awaiting_reply: 'payment_confirmation',
    });
    expect(outbound.calls).toHaveLength(1);
  });

  it('refuses to send a payment link until Agent B has saved the enrollment identity', async () => {
    const ids = await callFixture({ omitIdentity: 'name' });
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/identity-gated-link' },
      sendOutbound: outbound.send,
    });

    await expect(store.requestAgentAPaymentLink({
      callId: ids.callId,
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug,
      course: 'retell_course',
      paymentPlan: 'one_time',
    })).resolves.toEqual({
      sent: false,
      reference: null,
      reason: 'CONTACT_NAME_REQUIRED',
    });
    expect(outbound.calls).toHaveLength(0);
    await expect(db!<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM payments WHERE contact_id=${ids.contactId}::uuid
    `).resolves.toEqual([{ count: '0' }]);
  });

  it('refuses to send a payment link until Agent B has saved the enrollment email', async () => {
    const ids = await callFixture({ omitIdentity: 'email' });
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/email-gated-link' },
      sendOutbound: outbound.send,
    });

    await expect(store.requestAgentAPaymentLink({
      callId: ids.callId,
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug,
      course: 'retell_course',
      paymentPlan: 'one_time',
    })).resolves.toEqual({
      sent: false,
      reference: null,
      reason: 'CONTACT_EMAIL_REQUIRED',
    });
    expect(outbound.calls).toHaveLength(0);
  });

  it('reports a failed payment-link send without advancing commercial state or leaking content', async () => {
    const ids = await callFixture();
    const deliveryId = randomUUID();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const store = new PostgresRetellOrchestrationStore(db!, {
        paymentLinkResolver: { resolve: () => 'https://buy.stripe.com/private-test-link' },
        sendOutbound: async () => ({
          outcome: 'retryable',
          channel: 'telegram',
          providerMessageId: null,
          deliveryId,
          reason: 'BOTPRESS_HTTP_503',
        }),
      });

      await expect(store.requestAgentAPaymentLink({
        callId: ids.callId,
        contactId: ids.contactId,
        conversationId: ids.conversationId,
        workspaceSlug: ids.workspaceSlug,
        course: 'retell_course',
        paymentPlan: 'one_time',
      })).resolves.toEqual({
        sent: false,
        reference: deliveryId,
        channel: 'telegram',
        reason: 'BOTPRESS_HTTP_503',
      });

      await expect(db!`
        SELECT stage, awaiting_reply
        FROM conversation_sales_context_states_v1
        WHERE workspace_id = ${ids.workspaceId}::uuid
          AND conversation_id = ${ids.conversationId}::uuid
      `).resolves.not.toEqual([
        expect.objectContaining({ stage: 'payment_link_sent' }),
      ]);

      const records = log.mock.calls
        .map(([line]) => typeof line === 'string' ? JSON.parse(line) as Record<string, unknown> : null)
        .filter(Boolean);
      expect(records).toContainEqual(expect.objectContaining({
        event: 'retell.payment_link.outcome',
        call_id: ids.callId,
        lead_id: ids.contactId,
        conversation_id: ids.conversationId,
        channel: 'telegram',
        delivery_id: deliveryId,
        provider_message_id: null,
        outcome: 'retryable',
        error_code: 'BOTPRESS_HTTP_503',
      }));
      expect(JSON.stringify(records)).not.toContain('private-test-link');
      expect(JSON.stringify(records)).not.toContain('lead@example.test');
    } finally {
      log.mockRestore();
    }
  });

  it('requires a durable installment selection and never infers six or twelve cuotas', async () => {
    const unresolved = await callFixture();
    const unresolvedOutbound = sender();
    const resolver = { resolve: (plan: string) => `https://buy.stripe.com/${plan}` };
    const unresolvedStore = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: resolver,
      sendOutbound: unresolvedOutbound.send,
    });
    const common = {
      callId: unresolved.callId,
      contactId: unresolved.contactId,
      conversationId: unresolved.conversationId,
      workspaceSlug: unresolved.workspaceSlug,
      course: 'retell_course',
    };
    await expect(unresolvedStore.requestAgentAPaymentLink({ ...common, paymentPlan: 'cuotas' }))
      .resolves.toEqual({ sent: false, reference: null, reason: 'PLAN_SELECTION_REQUIRED' });
    expect(unresolvedOutbound.calls).toHaveLength(0);

    const selected = await callFixture({ selectedPaymentPlan: 'monthly_12' });
    const selectedOutbound = sender();
    const selectedStore = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: resolver,
      sendOutbound: selectedOutbound.send,
    });
    await expect(selectedStore.requestAgentAPaymentLink({
      callId: selected.callId,
      contactId: selected.contactId,
      conversationId: selected.conversationId,
      workspaceSlug: selected.workspaceSlug,
      course: 'retell_course',
      paymentPlan: 'cuotas',
    })).resolves.toMatchObject({ sent: true });
    expect(String(selectedOutbound.calls[0]?.text)).toContain('/monthly_12');
  });

  it('uses one call-level idempotency key even if a replay changes the requested plan', async () => {
    const ids = await callFixture();
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, {
      paymentLinkResolver: { resolve: (plan) => `https://buy.stripe.com/${plan}` },
      sendOutbound: outbound.send,
    });
    const common = {
      callId: ids.callId,
      contactId: ids.contactId,
      conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug,
      course: 'retell_course',
    };
    await Promise.all([
      store.requestAgentAPaymentLink({ ...common, paymentPlan: 'one_time' }),
      store.requestAgentAPaymentLink({ ...common, paymentPlan: 'monthly_12' }),
    ]);

    expect(outbound.calls).toHaveLength(1);
    expect(outbound.calls[0]).toMatchObject({
      idempotencyKey: `agent-a:retell-payment-link:${ids.callId}`,
    });
  });

  it('scopes payment references to the correlated workspace/contact and returns missing proof as failure', async () => {
    const one = await callFixture();
    const two = await callFixture();
    const payment = await db!<Array<{ id: string }>>`
      INSERT INTO payments (workspace_id, contact_id, offering_id, amount, currency, status, provider, environment, checkout_mode, idempotency_key, paid_at)
      VALUES (${two.workspaceId}::uuid, ${two.contactId}::uuid, ${two.offeringId}::uuid, 360, 'USD', 'paid', 'fake', 'test', 'payment', ${`test:${randomUUID()}`}, now())
      RETURNING id
    `;
    const store = new PostgresRetellOrchestrationStore(db!);
    await expect(store.verifyPayment({ callId: one.callId, contactId: one.contactId, workspaceSlug: one.workspaceSlug, reference: payment[0].id }))
      .resolves.toEqual({ found: false, reason: 'PAYMENT_NOT_FOUND' });
    await expect(store.verifyPayment({ callId: one.callId, contactId: one.contactId, workspaceSlug: one.workspaceSlug }))
      .resolves.toEqual({ found: false, reason: 'PAYMENT_NOT_FOUND' });

    const ownPayment = await db!<Array<{ id: string }>>`
      INSERT INTO payments (
        workspace_id, contact_id, offering_id, amount, currency, status,
        provider, environment, checkout_mode, idempotency_key, paid_at
      ) VALUES (
        ${one.workspaceId}::uuid, ${one.contactId}::uuid, ${one.offeringId}::uuid,
        360, 'USD', 'paid', 'fake', 'test', 'payment', ${`fixed-link:${randomUUID()}`}, now()
      ) RETURNING id
    `;
    await expect(store.verifyPayment({
      callId: one.callId,
      contactId: one.contactId,
      workspaceSlug: one.workspaceSlug,
      reference: ownPayment[0].id,
    })).resolves.toEqual({ found: true, state: 'paid' });
  });

  it('sends the active workspace catalog once per call and refuses an empty catalog', async () => {
    const ids = await callFixture();
    const other = await callFixture();
    await db!`UPDATE offerings SET display_name='Fotografía con Celulares para Tiendas Online' WHERE id=${ids.offeringId}::uuid`;
    await db!`UPDATE offerings SET display_name='Foreign' WHERE workspace_id=${other.workspaceId}::uuid`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, { sendOutbound: outbound.send });
    const request = { callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug, type: 'catalogo' as const };
    for (let i = 0; i < 2; i++) await expect(store.sendMaterial(request)).resolves.toMatchObject({ sent: true });
    expect(outbound.calls).toHaveLength(1);
    expect(outbound.calls[0]).toMatchObject({ conversationId: ids.conversationId, purpose: 'support',
      text: 'Diplomados disponibles en Studyx\n\n• Fotografía con Celulares para Tiendas Online' });
    await db!`UPDATE offerings SET status='archived' WHERE workspace_id=${ids.workspaceId}::uuid`;
    await expect(store.sendMaterial(request)).resolves.toMatchObject({ sent: false, reason: 'MATERIAL_UNAVAILABLE' });
  });

  it('records receipt, verified call and HTTP 200 rejection with only write access for the runtime', async () => {
    const ids = await callFixture();
    const requestId = randomUUID();
    await db!.begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      const [priv] = await tx`SELECT has_table_privilege(current_user,'studyx_private.retell_tool_requests','SELECT') AS readable`;
      expect(priv.readable).toBe(false);
      const result = await auditRetellTool('enviar_link_pago', async trace => {
        await trace.start();
        await trace.correlated(ids.callId);
        return Response.json({ ok: false, error: { code: 'PLAN_SELECTION_REQUIRED' } });
      }, async receipt => { await writeRetellReceipt(tx, { ...receipt, requestId }); });
      expect(result.status).toBe(200);
    });
    const [receipt] = await db!`SELECT * FROM studyx_private.retell_tool_requests WHERE request_id=${requestId}::uuid`;
    expect(receipt).toMatchObject({ call_id: ids.callId, workspace_id: ids.workspaceId, accepted: false,
      phase: 'execution', error_code: 'PLAN_SELECTION_REQUIRED', http_status: 200, send_state: 'rejected' });
    expect(receipt.completed_at).not.toBeNull();
  });

  it('deduplicates by approved story within one call and keeps different stories distinct', async () => {
    const ids = await callFixture();
    for (const code of ['introduccion_catering', 'diseno_photoshop']) {
      await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${ids.workspaceId}::uuid,${code},${code},'course','active','Curso de prueba','fixed',360,'USD','one_time')`;
    }
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, { sendOutbound: outbound.send });
    for (const course of ['introduccion_catering', 'diseno_photoshop', 'introduccion_catering', 'diseno_photoshop']) {
      expect((await store.sendMaterial({ callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId,
        workspaceSlug: ids.workspaceSlug, type: 'testimonios', course })).sent).toBe(true);
    }
    expect(outbound.calls).toHaveLength(2);
    expect(outbound.calls[0].text).toContain('Cristian y Ana María');
    expect(outbound.calls[1].text).toContain('Amparo y Edson');
  });

  it('uses the active course and official PDF and real testimonials when material tags are missing', async () => {
    const ids = await callFixture({ selectedOfferingCode: null, courseInCallSnapshot: 'masoterapia' });
    await db!`UPDATE offerings SET code='masoterapia' WHERE id=${ids.offeringId}::uuid`;
    const outbound = sender();
    const store = new PostgresRetellOrchestrationStore(db!, { sendOutbound: outbound.send });
    const request = { callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId,
      workspaceSlug: ids.workspaceSlug, type: 'temario' as const };
    vi.stubEnv('STUDYX_PUBLIC_ASSET_BASE_URL', 'https://assets.example.test');
    try {
      for (const course of [undefined, 'masoterapia']) {
        expect((await store.sendMaterial({ ...request, course })).sent).toBe(true);
        expect((await store.sendMaterial({ ...request, course, type: 'testimonios' })).sent).toBe(true);
      }
      expect(outbound.calls).toHaveLength(2);
      expect(outbound.calls[0]).toMatchObject({ text: expect.stringContaining('https://assets.example.test/programas/masoterapia.pdf'),
        authorizedEgress: { authorized_urls: ['https://assets.example.test/programas/masoterapia.pdf'] } });
      expect(outbound.calls[1].text).toContain('Felipe Serrano');
      expect(outbound.calls[1].text).toContain('Oficios');
      expect(outbound.calls[1].text).not.toContain('Masoterapia');
      expect((await store.sendMaterial({ ...request, course: 'foreign' })).sent).toBe(false);
      vi.stubEnv('STUDYX_PUBLIC_ASSET_BASE_URL', '');
      expect((await store.sendMaterial(request)).sent).toBe(false);
      await db!`UPDATE offerings SET status='archived' WHERE id=${ids.offeringId}::uuid`;
      expect((await store.sendMaterial({ ...request, type: 'testimonios' })).sent).toBe(false);
      expect(outbound.calls).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it('sends approved material only when exact canonical URL/fact authorization passes', async () => {
    const ids = await callFixture();
    const outbound = sender();
    const content = 'Temario oficial. Modalidad online. https://studyx.example/temario';
    const sources = await db!<Array<{ id: string }>>`
      INSERT INTO knowledge_sources (workspace_id, source_type, title, content, metadata)
      VALUES (${ids.workspaceId}::uuid, 'offering', 'retell material', ${content}, ${db!.json({ material_type: 'temario', course_code: 'retell_course', authorized_urls: ['https://studyx.example/temario'], protected_facts: [{ kind: 'modality', value: 'online' }] })})
      RETURNING id
    `;
    const store = new PostgresRetellOrchestrationStore(db!, { sendOutbound: outbound.send });
    await expect(store.sendMaterial({ callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId, workspaceSlug: ids.workspaceSlug, type: 'temario', course: 'retell_course' })).resolves.toMatchObject({ sent: true });
    expect(outbound.calls).toHaveLength(1);
    expect(outbound.calls[0]).toMatchObject({
      conversationId: ids.conversationId,
      purpose: 'support',
    });
    expect(outbound.calls[0]).not.toHaveProperty('preferredChannel');
    await db!`UPDATE knowledge_sources SET content = 'Temario https://foreign.example/nope' WHERE id = ${sources[0].id}::uuid`;
    await expect(store.sendMaterial({ callId: ids.callId, contactId: ids.contactId, conversationId: ids.conversationId, workspaceSlug: ids.workspaceSlug, type: 'temario', course: 'retell_course' })).resolves.toMatchObject({ sent: false, reason: 'MATERIAL_UNAVAILABLE' });
  });

  it('keeps follow-up/handoff replay stable and rejects cross-tenant request inserts', async () => {
    const ids = await callFixture();
    const store = new PostgresRetellOrchestrationStore(db!);
    const first = await store.scheduleFollowup({ callId: ids.callId, contactId: ids.contactId, workspaceSlug: ids.workspaceSlug, whenText: 'mañana a las 6', channel: 'llamada', reason: 'cobra el viernes' });
    const replay = await store.scheduleFollowup({ callId: ids.callId, contactId: ids.contactId, workspaceSlug: ids.workspaceSlug, whenText: 'el lunes', channel: 'whatsapp', reason: 'otro motivo' });
    expect(replay).toEqual(first);
    const handoff = await store.requestHumanHandoff({ callId: ids.callId, contactId: ids.contactId, workspaceSlug: ids.workspaceSlug, reason: 'pedido_explicito', detail: 'Necesita una persona.', urgency: 'normal' });
    const handoffReplay = await store.requestHumanHandoff({ callId: ids.callId, contactId: ids.contactId, workspaceSlug: ids.workspaceSlug, reason: 'reclamo', detail: 'Texto nuevo.', urgency: 'alta' });
    expect(handoffReplay).toEqual(handoff);
    const other = await fixture();
    await expect(db!`
      INSERT INTO retell_followup_requests (workspace_id, contact_id, call_id, when_text, channel, reason)
      VALUES (${other.workspaceId}::uuid, ${ids.contactId}::uuid, ${ids.callId}::uuid, 'x', 'llamada', 'cross tenant')
    `).rejects.toThrow();
  });
});
