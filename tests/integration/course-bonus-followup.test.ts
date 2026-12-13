import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import {
  cancelOpenCourseBonusOffersForCourseChangeV1,
  claimCommercialFollowupV1,
  commitCommercialActionV1,
  deliverCommercialFollowupV1,
  dispatchDueCommercialFollowupsV1,
  releaseCommercialFollowupV1,
} from '@/features/promotions/application/commercial-followup-service';
import { CommercialFollowupClaimSchema } from '../../botpress-agent/src/utils/commercial-followup-instructions';
import {
  applyPromotionContextRepairPlanV1,
  derivePromotionContextRepairPlanV1,
  readCourseBonusCapabilityV1,
  recordPromotionConversationContextV1,
} from '@/features/promotions/application/read-course-bonus-capability';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const priorBonusFlag = process.env.CENTRAL_CARGA_BONUS_ENABLED;
const priorCanaryContacts = process.env.CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS;
const scenarioConversations:string[]=[];
beforeEach(() => {
  scenarioConversations.length=0;
  process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
  delete process.env.CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS;
});
afterEach(async () => {
  // The dispatcher is global. Finish only this test's own outstanding jobs so
  // the next scenario cannot reschedule a previous scenario's synthetic event.
  if(db && scenarioConversations.length) await db`UPDATE course_bonus_followups
    SET status='cancelled',claim_token=NULL,claimed_by=NULL,lease_until=NULL,terminal_reason='TEST_SCENARIO_COMPLETE'
    WHERE offer_id IN (SELECT id FROM promotion_offers WHERE conversation_id=ANY(${db.array(scenarioConversations)}::uuid[]))
      AND status IN ('pending','processing')`;
  if (priorBonusFlag === undefined) delete process.env.CENTRAL_CARGA_BONUS_ENABLED;
  else process.env.CENTRAL_CARGA_BONUS_ENABLED = priorBonusFlag;
  if (priorCanaryContacts === undefined) delete process.env.CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS;
  else process.env.CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS = priorCanaryContacts;
});
afterAll(async () => db?.end());

async function fixture() {
  const suffix = randomUUID();
  const botpressId = `bp-${suffix}`;
  const [workspace] = await db!`INSERT INTO workspaces(slug,display_name)
    VALUES (${`bonus-followup-${suffix}`},'Studyx') RETURNING id,slug`;
  const [contact] = await db!`INSERT INTO contacts(phone,status,channel_origin,name)
    VALUES (${`+54911${Math.floor(10000000 + Math.random()*89999999)}`},'prospecto','whatsapp','Ana Pérez') RETURNING id`;
  await db!`INSERT INTO contact_channel_permissions(contact_id,channel,consent_status)
    VALUES (${contact.id},'whatsapp','unknown')`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel)
    VALUES (${workspace.id},${contact.id},'whatsapp')`;
  const [thread] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${contact.id},'botpress','whatsapp','whatsapp',${botpressId},${db!.json({botpress_conversation_id:botpressId})}) RETURNING id`;
  const [conversation] = await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id)
    VALUES (${contact.id},'whatsapp',${thread.id}) RETURNING id`;
  scenarioConversations.push(conversation.id as string);
  const offerings = await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
    VALUES (${workspace.id},${`ingles_1_${suffix.slice(0,8)}`},'Inglés 1','course','active','Base','fixed',360,'USD','annual'),
      (${workspace.id},${`ingles_2_${suffix.slice(0,8)}`},'Inglés 2','course','active','Continuación','free',NULL,NULL,NULL)
    RETURNING id,code`;
  const [paid, bonus] = offerings;
  const [promotion] = await db!`INSERT INTO promotions(workspace_id,promotion_code,paid_offering_id,channels,active)
    VALUES (${workspace.id},${`ingles-bonus-${suffix.slice(0,8)}`},${paid.id},ARRAY['text']::text[],true) RETURNING id,promotion_code`;
  await db!`INSERT INTO promotion_bonus_offerings(promotion_id,workspace_id,offering_id,position)
    VALUES (${promotion.id},${workspace.id},${bonus.id},1)`;
  const [inbound] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
    VALUES (${conversation.id},${contact.id},'inbound','Me sigue pareciendo caro') RETURNING id,conversation_seq`;
  const [outbound] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content,in_reply_to)
    VALUES (${conversation.id},${contact.id},'outbound','Dame un momento y reviso qué alternativa puedo habilitarte.',${inbound.id})
    RETURNING id,conversation_seq`;
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,source_turn_id)
    VALUES (${workspace.id},${conversation.id},${contact.id},${paid.code},${inbound.id})`;
  return { workspace, contact, conversation, paid, bonus, promotion, inbound, outbound, botpressId };
}

run('durable commercial course-bonus follow-up', () => {
  it('applies a scoped reconstruction idempotently without changing the course', async () => {
    const f = await fixture();
    await recordPromotionConversationContextV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      source_turn_id: f.inbound.id as string,
      discussed_offering_code: f.paid.code as string,
      records_price_objection: true,
    });
    const [priorInbound] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${f.conversation.id},${f.contact.id},'inbound','Antes también objetó el precio') RETURNING id`;
    const plan = derivePromotionContextRepairPlanV1({
      workspace_id: f.workspace.id as string,
      conversation_id: f.conversation.id as string,
      contact_id: f.contact.id as string,
      interest_offering_code: f.paid.code as string,
      existing: {
        interest_offering_code: f.paid.code as string,
        price_objection_count: 1,
        source_turn_id: f.inbound.id as string,
      },
      accepted_price_objection_turn_ids: [priorInbound.id as string, f.inbound.id as string],
      active_offer_status: null,
    });

    await expect(applyPromotionContextRepairPlanV1(db!, plan)).resolves.toMatchObject({
      interest_offering_code: f.paid.code,
      price_objection_count: 2,
    });
    await expect(applyPromotionContextRepairPlanV1(db!, plan)).resolves.toMatchObject({
      interest_offering_code: f.paid.code,
      price_objection_count: 2,
    });
    await expect(db!`SELECT interest_offering_code,price_objection_count
      FROM conversation_promotion_context_v1
      WHERE workspace_id=${f.workspace.id} AND conversation_id=${f.conversation.id}`)
      .resolves.toEqual([{ interest_offering_code: f.paid.code, price_objection_count: 2 }]);
  });

  it.each([
    { type: 'schedule_price_objection_checkin', reason: 'price_objection' },
    { type: 'request_promotion_review', reason: 'persistent_price_objection' },
    { type: 'accept_promotion' },
  ])('persists the authorized v4 action $type through the decision-table boundary', async (action) => {
    const f = await fixture();
    const [decision] = await db!`INSERT INTO agent_decisions(
        turn_id,trace_id,schema_version,intent,decision_kind,response,response_type,
        business_action,memory_candidates,missing_information,next_state,reason_code,
        confidence,model_provider,model_name,prompt_version,payload_hash,outbound_message_id)
      VALUES (${f.inbound.id},${randomUUID()},4,'commercial','reply',
        'Voy a revisar la alternativa autorizada para este caso.','commercial_reply',
        ${db!.json(action)},'[]'::jsonb,ARRAY[]::text[],'waiting_user','PROMOTION_ACTION_TEST',
        1,'test','test-model','promotion-action-test',decode(repeat('00',32),'hex'),${f.outbound.id})
      RETURNING business_action`;
    expect(decision.business_action).toEqual(action);
  });

  it('keeps promotional actions unavailable to v3 and unknown v4 action types', async () => {
    const legacy = await fixture();
    await expect(db!`INSERT INTO agent_decisions(
        turn_id,trace_id,schema_version,intent,decision_kind,response,response_type,
        business_action,memory_candidates,missing_information,next_state,reason_code,
        confidence,model_provider,model_name,prompt_version,payload_hash,outbound_message_id)
      VALUES (${legacy.inbound.id},${randomUUID()},3,'commercial','reply','Respuesta','commercial_reply',
        ${db!.json({type:'request_promotion_review',reason:'persistent_price_objection'})},
        '[]'::jsonb,ARRAY[]::text[],'waiting_user','PROMOTION_ACTION_V3_REFUSED',
        1,'test','test-model','promotion-action-test',decode(repeat('01',32),'hex'),${legacy.outbound.id})`)
      .rejects.toMatchObject({code:'23514'});

    const unknown = await fixture();
    await expect(db!`INSERT INTO agent_decisions(
        turn_id,trace_id,schema_version,intent,decision_kind,response,response_type,
        business_action,memory_candidates,missing_information,next_state,reason_code,
        confidence,model_provider,model_name,prompt_version,payload_hash,outbound_message_id)
      VALUES (${unknown.inbound.id},${randomUUID()},4,'commercial','reply','Respuesta','commercial_reply',
        ${db!.json({type:'invent_promotion'})},'[]'::jsonb,ARRAY[]::text[],
        'waiting_user','UNKNOWN_PROMOTION_ACTION_REFUSED',1,'test','test-model',
        'promotion-action-test',decode(repeat('02',32),'hex'),${unknown.outbound.id})`)
      .rejects.toMatchObject({code:'23514'});
  });

  it('persists discussion interest separately, counts objections and resets them when the course changes', async () => {
    const f = await fixture();
    await db!`UPDATE conversation_sales_context_states_v1 SET selected_offering_code=NULL
      WHERE conversation_id=${f.conversation.id}`;

    const context = {
      workspace_id:f.workspace.id as string,
      contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,
      source_turn_id:f.inbound.id as string,
    };
    await expect(recordPromotionConversationContextV1(db!, {
      ...context, discussed_offering_code:f.paid.code as string, records_price_objection:true,
    })).resolves.toEqual({interest_offering_code:f.paid.code, price_objection_count:1});
    await expect(recordPromotionConversationContextV1(db!, {
      ...context, discussed_offering_code:null, records_price_objection:true,
    })).resolves.toEqual({interest_offering_code:f.paid.code, price_objection_count:1});

    const [secondObjection] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${f.conversation.id},${f.contact.id},'inbound','El monto todavía me frena') RETURNING id`;
    await expect(recordPromotionConversationContextV1(db!, {
      ...context, source_turn_id:secondObjection.id as string,
      discussed_offering_code:null, records_price_objection:true,
    })).resolves.toEqual({interest_offering_code:f.paid.code, price_objection_count:2});
    await expect(recordPromotionConversationContextV1(db!, {
      ...context, source_turn_id:secondObjection.id as string,
      discussed_offering_code:null, records_price_objection:true,
    })).resolves.toEqual({interest_offering_code:f.paid.code, price_objection_count:2});
    await expect(readCourseBonusCapabilityV1({
      workspace_slug:f.workspace.slug as string,
      contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,
      channel:'text',
      selected_offering_code:null,
    }, {db:db!})).resolves.toMatchObject({
      status:'review_available',
      may_request_review:true,
      interest_offering_code:f.paid.code,
    });

    await expect(recordPromotionConversationContextV1(db!, {
      ...context, discussed_offering_code:f.bonus.code as string, records_price_objection:false,
    })).resolves.toEqual({interest_offering_code:f.bonus.code, price_objection_count:0});
  });

  it.each(['attached', 'inactive'] as const)(
    'does not let an %s old offer hide the promotion for the current course',
    async oldOfferState => {
      const f = await fixture();
      const [oldOffer] = await db!`INSERT INTO promotion_offers(
          workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,
          status,offered_at,accepted_at)
        VALUES (${f.workspace.id},${f.contact.id},${f.conversation.id},${f.promotion.id},${f.paid.id},
          'accepted',now(),now()) RETURNING id`;
      await db!`INSERT INTO promotion_offer_bonus_offerings(
          offer_id,promotion_id,offering_id,promotion_code_snapshot,offering_code_snapshot,
          offering_display_name_snapshot,position)
        VALUES (${oldOffer.id},${f.promotion.id},${f.bonus.id},${f.promotion.promotion_code},
          ${f.bonus.code},'Inglés 2',1)`;
      await db!`UPDATE promotion_offers SET bonus_snapshot_sealed_at=now() WHERE id=${oldOffer.id}`;

      if (oldOfferState === 'attached') {
        const [payment] = await db!`INSERT INTO payments(
            workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,
            checkout_mode,idempotency_key,plan_code,source_conversation_id)
          VALUES (${f.workspace.id},${f.contact.id},${f.paid.id},360,'USD','reserved','stripe','test',
            'payment',${`old-attached-${randomUUID()}`},'one_time',${f.conversation.id}) RETURNING id`;
        await db!`UPDATE promotion_offers SET status='attached',payment_id=${payment.id}
          WHERE id=${oldOffer.id}`;
      } else {
        await db!`UPDATE promotions SET active=false WHERE id=${f.promotion.id}`;
      }

      const suffix = randomUUID().slice(0, 8);
      const newOfferings = await db!`INSERT INTO offerings(
          workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,
          currency,billing_interval)
        VALUES (${f.workspace.id},${`marketing_${suffix}`},'Marketing Digital','course','active',
            'Estrategia','fixed',360,'USD','annual'),
          (${f.workspace.id},${`ventas_${suffix}`},'Ventas','course','active',
            'Conversión','free',NULL,NULL,NULL)
        RETURNING id,code`;
      const [currentPaid, currentBonus] = newOfferings;
      const [currentPromotion] = await db!`INSERT INTO promotions(
          workspace_id,promotion_code,paid_offering_id,channels,active)
        VALUES (${f.workspace.id},${`marketing-bonus-${suffix}`},${currentPaid.id},
          ARRAY['text']::text[],true) RETURNING id`;
      await db!`INSERT INTO promotion_bonus_offerings(
          promotion_id,workspace_id,offering_id,position)
        VALUES (${currentPromotion.id},${f.workspace.id},${currentBonus.id},1)`;

      await recordPromotionConversationContextV1(db!, {
        workspace_id:f.workspace.id as string,
        contact_id:f.contact.id as string,
        conversation_id:f.conversation.id as string,
        source_turn_id:f.inbound.id as string,
        discussed_offering_code:currentPaid.code as string,
        records_price_objection:false,
      });

      await expect(readCourseBonusCapabilityV1({
        workspace_slug:f.workspace.slug as string,
        contact_id:f.contact.id as string,
        conversation_id:f.conversation.id as string,
        channel:'text',
        selected_offering_code:currentPaid.code as string,
      }, {db:db!})).resolves.toMatchObject({
        status:'checkin_available',
        interest_offering_code:currentPaid.code,
        may_schedule_checkin:true,
      });
    },
  );

  it('prefers a current promotion over an inactive accepted offer for the same paid course', async () => {
    const f = await fixture();
    const [oldOffer] = await db!`INSERT INTO promotion_offers(
        workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,
        status,offered_at,accepted_at)
      VALUES (${f.workspace.id},${f.contact.id},${f.conversation.id},${f.promotion.id},${f.paid.id},
        'accepted',now(),now()) RETURNING id`;
    await db!`INSERT INTO promotion_offer_bonus_offerings(
        offer_id,promotion_id,offering_id,promotion_code_snapshot,offering_code_snapshot,
        offering_display_name_snapshot,position)
      VALUES (${oldOffer.id},${f.promotion.id},${f.bonus.id},${f.promotion.promotion_code},
        ${f.bonus.code},'Inglés 2',1)`;
    await db!`UPDATE promotion_offers SET bonus_snapshot_sealed_at=now() WHERE id=${oldOffer.id}`;
    await db!`UPDATE promotions SET active=false WHERE id=${f.promotion.id}`;

    const [currentPromotion] = await db!`INSERT INTO promotions(
        workspace_id,promotion_code,paid_offering_id,channels,active)
      VALUES (${f.workspace.id},${`current-${randomUUID().slice(0,8)}`},${f.paid.id},
        ARRAY['text']::text[],true) RETURNING id`;
    await db!`INSERT INTO promotion_bonus_offerings(
        promotion_id,workspace_id,offering_id,position)
      VALUES (${currentPromotion.id},${f.workspace.id},${f.bonus.id},1)`;
    await recordPromotionConversationContextV1(db!, {
      workspace_id:f.workspace.id as string,
      contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,
      source_turn_id:f.inbound.id as string,
      discussed_offering_code:f.paid.code as string,
      records_price_objection:false,
    });

    await expect(readCourseBonusCapabilityV1({
      workspace_slug:f.workspace.slug as string,
      contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,
      channel:'text',
      selected_offering_code:f.paid.code as string,
    }, {db:db!})).resolves.toMatchObject({
      status:'checkin_available',
      interest_offering_code:f.paid.code,
      may_schedule_checkin:true,
    });
  });

  it('cancels an open package when the model explicitly selects another paid course', async () => {
    const f = await fixture();
    const [offer] = await db!`INSERT INTO promotion_offers(
        workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,status,
        offered_outbound_message_id,offered_at)
      VALUES (${f.workspace.id},${f.contact.id},${f.conversation.id},${f.promotion.id},${f.paid.id},
        'offered',${f.outbound.id},now()) RETURNING id`;

    await expect(cancelOpenCourseBonusOffersForCourseChangeV1(db!, {
      workspace_id:f.workspace.id as string,
      contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,
      selected_offering_code:f.bonus.code as string,
    })).resolves.toBe(1);
    await expect(db!`SELECT status,cancel_reason FROM promotion_offers WHERE id=${offer.id}`)
      .resolves.toEqual([{status:'cancelled',cancel_reason:'CUSTOMER_CHANGED_COURSE'}]);
  });

  it('does not create reviews or offers while the feature flag is disabled', async () => {
    const f = await fixture();
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'false';
    expect(await commitCommercialActionV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      paid_offering_code: f.paid.code as string,
      source_turn_id: f.inbound.id as string,
      source_outbound_message_id: f.outbound.id as string,
      action: { type: 'request_promotion_review', reason: 'persistent_price_objection' },
    })).toEqual({ offer_id: null, followup: null });
  });

  it('creates a review only for the exact canary contact while the global flag is disabled', async () => {
    const f = await fixture();
    process.env.CENTRAL_CARGA_BONUS_ENABLED = 'false';
    process.env.CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS = f.contact.id as string;

    const result = await commitCommercialActionV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      paid_offering_code: f.paid.code as string,
      source_turn_id: f.inbound.id as string,
      source_outbound_message_id: f.outbound.id as string,
      action: { type: 'request_promotion_review', reason: 'persistent_price_objection' },
    });

    expect(result.followup).toMatchObject({ kind: 'promotion_review' });
  });

  it('carries the complementary active course selected by Agent A through offer, acceptance and payment', async () => {
    const f = await fixture();
    const suffix = randomUUID().slice(0, 8);
    const [photography] = await db!`INSERT INTO offerings(
        workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,
        currency,billing_interval)
      VALUES (${f.workspace.id},${`fotografia_${suffix}`},'Fotografía con Celulares',
        'course','active','Fotografía para tiendas','fixed',360,'USD','annual')
      RETURNING id,code,display_name`;

    const result = await commitCommercialActionV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      paid_offering_code: f.paid.code as string,
      source_turn_id: f.inbound.id as string,
      source_outbound_message_id: f.outbound.id as string,
      action: {
        type: 'request_promotion_review',
        reason: 'persistent_price_objection',
        bonus_offering_code: photography.code as string,
      },
    });

    expect(result.followup).toMatchObject({ kind: 'promotion_review' });
    expect(await db!`SELECT paid.code AS paid_code, bonus.code AS bonus_code
      FROM promotion_offers offer
      JOIN offerings paid ON paid.id=offer.paid_offering_id
      JOIN promotion_offer_bonus_offerings snapshot ON snapshot.offer_id=offer.id
      JOIN offerings bonus ON bonus.id=snapshot.offering_id
      WHERE offer.id=${result.offer_id}`)
      .toEqual([{ paid_code: f.paid.code, bonus_code: photography.code }]);
    expect(await db!`SELECT promotion.channels
      FROM promotion_offers offer
      JOIN promotions promotion ON promotion.id=offer.promotion_id
      WHERE offer.id=${result.offer_id}`)
      .toEqual([{ channels: ['text'] }]);
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${result.followup!.id}`;
    const claim = await claimCommercialFollowupV1(
      result.followup!.id,
      f.botpressId,
      `event-dynamic-${randomUUID()}`,
      {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    );
    if (!claim.claimed) throw new Error('claim expected');
    await expect(deliverCommercialFollowupV1(result.followup!.id, {
      claim_token: claim.claim_token,
      botpress_conversation_id: f.botpressId,
      narrative: { kind: 'promotion_review', value_angle: 'goal_alignment', cta: 'advance', treatment: 'tu' },
    }, { db: db!, sender: async () => ({
      outcome: 'sent' as const,
      channel: 'whatsapp' as const,
      providerMessageId: 'wamid.dynamic',
      deliveryId: null,
      reason: null,
    }) })).resolves.toEqual({ outcome: 'sent' });
    await expect(commitCommercialActionV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      paid_offering_code: f.paid.code as string,
      source_turn_id: f.inbound.id as string,
      source_outbound_message_id: f.outbound.id as string,
      action: { type: 'accept_promotion' },
    })).resolves.toEqual({ offer_id: result.offer_id, followup: null });
    const [promotion] = await db!`SELECT promotion.promotion_code
      FROM promotion_offers offer
      JOIN promotions promotion ON promotion.id=offer.promotion_id
      WHERE offer.id=${result.offer_id}`;
    const payment = await reservePaymentLink(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      offering_id: f.paid.id as string,
      conversation_id: f.conversation.id as string,
      plan_code: 'one_time',
      idempotency_key: `dynamic-payment-${randomUUID()}`,
      payment_link_url: 'https://buy.stripe.com/test_dynamic_bonus',
      promotion_code: promotion.promotion_code as string,
    });
    await expect(db!`SELECT offering_code_snapshot
      FROM payment_bonus_offerings WHERE payment_id=${payment.payment_id}`)
      .resolves.toEqual([{ offering_code_snapshot: photography.code }]);
  });

  it('keeps an accepted live package instead of replacing it with a later dynamic review', async () => {
    const f = await fixture();
    const [accepted] = await db!`INSERT INTO promotion_offers(
        workspace_id,contact_id,conversation_id,promotion_id,paid_offering_id,status,
        offered_at,accepted_at,expires_at)
      VALUES (${f.workspace.id},${f.contact.id},${f.conversation.id},${f.promotion.id},${f.paid.id},
        'accepted',now(),now(),now()+interval '48 hours') RETURNING id`;
    await db!`INSERT INTO promotion_offer_bonus_offerings(
        offer_id,promotion_id,offering_id,promotion_code_snapshot,offering_code_snapshot,
        offering_display_name_snapshot,position)
      VALUES (${accepted.id},${f.promotion.id},${f.bonus.id},${f.promotion.promotion_code},
        ${f.bonus.code},'Inglés 2',1)`;
    await db!`UPDATE promotion_offers SET bonus_snapshot_sealed_at=now() WHERE id=${accepted.id}`;
    const suffix = randomUUID().slice(0, 8);
    const [photography] = await db!`INSERT INTO offerings(
        workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,
        currency,billing_interval)
      VALUES (${f.workspace.id},${`foto_accepted_${suffix}`},'Fotografía','course','active',
        'Fotografía','fixed',360,'USD','annual') RETURNING code`;

    await expect(commitCommercialActionV1(db!, {
      workspace_id: f.workspace.id as string,
      contact_id: f.contact.id as string,
      conversation_id: f.conversation.id as string,
      paid_offering_code: f.paid.code as string,
      source_turn_id: f.inbound.id as string,
      source_outbound_message_id: f.outbound.id as string,
      action: {
        type: 'request_promotion_review',
        reason: 'persistent_price_objection',
        bonus_offering_code: photography.code as string,
      },
    })).resolves.toEqual({ offer_id: accepted.id, followup: null });
    await expect(db!`SELECT status,cancel_reason FROM promotion_offers WHERE id=${accepted.id}`)
      .resolves.toEqual([{ status: 'accepted', cancel_reason: null }]);
  });

  describe('quiet hours', () => {
    const at0323 = () => new Date('2026-12-13T06:23:00Z'); // 03:23 in Buenos Aires
    async function dueReview() {
      const f = await fixture();
      const committed = await commitCommercialActionV1(db!, { workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
        conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
        source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
        action:{type:'request_promotion_review' as const,reason:'persistent_price_objection' as const}, now:new Date() });
      await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second' WHERE id=${committed.followup!.id}`;
      return { f, id: committed.followup!.id };
    }
    it('pushes due_at to the next 09:00 local for an Argentine contact at 03:23', async () => {
      const { f, id } = await dueReview();
      await db!`UPDATE contact_channel_permissions SET reply_window_expires_at='2026-12-14T20:00:00Z' WHERE contact_id=${f.contact.id}`;
      expect(await claimCommercialFollowupV1(id, f.botpressId, `event-${randomUUID()}`, { db: db!, now: at0323 })).toEqual({ claimed: false });
      const [row] = await db!`SELECT status,attempt_count,due_at FROM course_bonus_followups WHERE id=${id}`;
      expect(row).toMatchObject({ status: 'pending', attempt_count: 0 });
      expect(new Date(row.due_at).toISOString()).toBe('2026-12-13T12:00:00.000Z');
    });
    it('cancels with QUIET_HOURS_WINDOW_CLOSED when the reply window ends before the next 09:00', async () => {
      const { f, id } = await dueReview();
      await db!`UPDATE contact_channel_permissions SET reply_window_expires_at='2026-12-13T10:00:00Z' WHERE contact_id=${f.contact.id}`;
      expect(await claimCommercialFollowupV1(id, f.botpressId, `event-${randomUUID()}`, { db: db!, now: at0323 })).toEqual({ claimed: false });
      expect(await db!`SELECT status,terminal_reason FROM course_bonus_followups WHERE id=${id}`)
        .toEqual([{ status: 'cancelled', terminal_reason: 'QUIET_HOURS_WINDOW_CLOSED' }]);
    });
  });

  it('commits one review, claims once and marks the authorized offer delivered once', async () => {
    const f = await fixture();
    const input = { workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review' as const,reason:'persistent_price_objection' as const},
      now:new Date() };
    const first = await commitCommercialActionV1(db!, input);
    const replay = await commitCommercialActionV1(db!, input);
    expect(first.followup).toMatchObject({ kind:'promotion_review' });
    expect(replay.followup?.id).toBe(first.followup?.id);
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second' WHERE id=${first.followup!.id}`;

    const [a,b] = await Promise.all([
      claimCommercialFollowupV1(first.followup!.id,f.botpressId,`event-${randomUUID()}`,{db:db!,now:()=>new Date('2026-12-13T20:00:00Z')}),
      claimCommercialFollowupV1(first.followup!.id,f.botpressId,`event-${randomUUID()}`,{db:db!,now:()=>new Date('2026-12-13T20:00:00Z')}),
    ]);
    expect([a,b].filter(result=>result.claimed)).toHaveLength(1);
    const claim = [a,b].find(result=>result.claimed)!;
    if(!claim.claimed) throw new Error('claim expected');
    let sends=0;
    let sentText='';
    const result = await deliverCommercialFollowupV1(first.followup!.id,{
      claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{kind:'promotion_review',value_angle:'progression',cta:'advance',treatment:'tu'},
    },{db:db!,sender:async(request)=>{sends++; sentText=request.text; return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'wamid.1',deliveryId:null,reason:null};}});
    expect(result).toEqual({outcome:'sent'});
    expect(sends).toBe(1);
    expect(sentText).toBe('Pude habilitarte Inglés 2 sin costo adicional junto con Inglés 1; el precio de Inglés 1 no cambia. Así puedes empezar por la base y seguir avanzando con una formación complementaria. Si te sirve, avanzamos.');
    expect(await deliverCommercialFollowupV1(first.followup!.id,{
      claim_token:claim.claim_token,botpress_conversation_id:f.botpressId,
      narrative:{kind:'promotion_review',value_angle:'goal_alignment',cta:'advance',treatment:'tu'},
    },{db:db!,sender:async()=>{sends++; return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'wamid.2',deliveryId:null,reason:null};}}))
      .toEqual({outcome:'claim_lost'});
    expect(sends).toBe(1);
    expect(await db!`SELECT status FROM promotion_offers WHERE id=${first.offer_id}`).toEqual([{status:'offered'}]);
  });

  it('commits the review for a legacy Botpress conversation bound by commercial state', async () => {
    const f = await fixture();
    expect(await db!`SELECT to_jsonb(conversation)->>'workspace_id' AS workspace_id
      FROM conversations AS conversation WHERE id=${f.conversation.id}`)
      .toEqual([{workspace_id:null}]);
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    expect(committed).toMatchObject({
      offer_id:expect.any(String),
      followup:{kind:'promotion_review'},
    });
  });

  it('uses the final bubble of the same agent turn as the follow-up activity boundary', async () => {
    const f = await fixture();
    const [lastBubble] = await db!`INSERT INTO messages(
        conversation_id,contact_id,direction,content,in_reply_to,part_index)
      VALUES (${f.conversation.id},${f.contact.id},'outbound',
        'Mientras tanto, te explico por qué puede servirte.',${f.inbound.id},1)
      RETURNING id,conversation_seq`;
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    expect(await db!`SELECT source_outbound_message_id,expected_conversation_seq
      FROM course_bonus_followups WHERE id=${committed.followup!.id}`).toEqual([{
        source_outbound_message_id:lastBubble.id,
        expected_conversation_seq:lastBubble.conversation_seq,
      }]);
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    expect(await claimCommercialFollowupV1(
      committed.followup!.id, f.botpressId, `event-multibubble-${randomUUID()}`, {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    )).toMatchObject({claimed:true});
  });

  it('cancels on newer customer input, course change, opt-out, purchase or inactive rule', async () => {
    for (const mutation of ['newer','course','optout','purchase','inactive'] as const) {
      const f = await fixture();
      const committed = await commitCommercialActionV1(db!, { workspace_id:f.workspace.id as string,
        contact_id:f.contact.id as string,conversation_id:f.conversation.id as string,
        paid_offering_code:f.paid.code as string,source_turn_id:f.inbound.id as string,
        source_outbound_message_id:f.outbound.id as string,
        action:{type:'request_promotion_review',reason:'persistent_price_objection'},now:new Date() });
      await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second' WHERE id=${committed.followup!.id}`;
      if(mutation==='newer') await db!`INSERT INTO messages(conversation_id,contact_id,direction,content) VALUES (${f.conversation.id},${f.contact.id},'inbound','Ahora quiero otra cosa')`;
      if(mutation==='course') await db!`UPDATE conversation_sales_context_states_v1 SET selected_offering_code=NULL,version=version+1 WHERE conversation_id=${f.conversation.id}`;
      if(mutation==='optout') await db!`UPDATE contact_channel_permissions SET consent_status='revoked'
        WHERE contact_id=${f.contact.id} AND channel='whatsapp'`;
      if(mutation==='purchase') {
        const key=`paid-${randomUUID()}`;
        await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,plan_code,source_conversation_id)
          VALUES (${f.workspace.id},${f.contact.id},${f.paid.id},360,'USD','reserved','stripe','test','payment',${key},'one_time',${f.conversation.id})`;
        await db!`UPDATE payments SET status='creating_checkout' WHERE idempotency_key=${key}`;
        await db!`UPDATE payments SET status='pending',provider_session_id=${`cs_${randomUUID()}`} WHERE idempotency_key=${key}`;
        await db!`UPDATE payments SET status='paid',paid_at=now() WHERE idempotency_key=${key}`;
      }
      if(mutation==='inactive') await db!`UPDATE promotions SET active=false WHERE id=${f.promotion.id}`;
      expect(await claimCommercialFollowupV1(committed.followup!.id,f.botpressId,`event-${mutation}-${randomUUID()}`,{db:db!,now:()=>new Date('2026-12-13T20:00:00Z')}))
        .toEqual({claimed:false});
    }
  });

  it('revalidates the feature flag and commercial facts after claim, immediately before delivery', async () => {
    for (const mutation of ['flag','newer','course','purchase','inactive'] as const) {
      process.env.CENTRAL_CARGA_BONUS_ENABLED = 'true';
      const f = await fixture();
      const committed = await commitCommercialActionV1(db!, {
        workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
        conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
        source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
        action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
      });
      await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
        WHERE id=${committed.followup!.id}`;
      const claim = await claimCommercialFollowupV1(
        committed.followup!.id,
        f.botpressId,
        `event-pre-send-${mutation}-${randomUUID()}`,
        {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
      );
      if (!claim.claimed) throw new Error('claim expected');

      if (mutation === 'flag') process.env.CENTRAL_CARGA_BONUS_ENABLED = 'false';
      if (mutation === 'newer') await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
        VALUES (${f.conversation.id},${f.contact.id},'inbound','Cambié de idea')`;
      if (mutation === 'course') await db!`UPDATE conversation_sales_context_states_v1
        SET selected_offering_code=NULL,version=version+1 WHERE conversation_id=${f.conversation.id}`;
      if (mutation === 'purchase') {
        const key=`paid-after-claim-${randomUUID()}`;
        await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,
          environment,checkout_mode,idempotency_key,plan_code,source_conversation_id)
          VALUES (${f.workspace.id},${f.contact.id},${f.paid.id},360,'USD','reserved','stripe','test','payment',
            ${key},'one_time',${f.conversation.id})`;
        await db!`UPDATE payments SET status='creating_checkout' WHERE idempotency_key=${key}`;
        await db!`UPDATE payments SET status='pending',provider_session_id=${`cs_${randomUUID()}`}
          WHERE idempotency_key=${key}`;
        await db!`UPDATE payments SET status='paid',paid_at=now() WHERE idempotency_key=${key}`;
      }
      if (mutation === 'inactive') await db!`UPDATE promotions SET active=false WHERE id=${f.promotion.id}`;

      let sends = 0;
      await expect(deliverCommercialFollowupV1(committed.followup!.id, {
        claim_token:claim.claim_token, botpress_conversation_id:f.botpressId,
        narrative:{kind:'promotion_review',value_angle:'goal_alignment',cta:'advance',treatment:'tu'},
      }, {db:db!,sender:async()=>{
        sends += 1;
        return {outcome:'sent' as const,channel:'whatsapp' as const,providerMessageId:'wamid.race',
          deliveryId:null,reason:null};
      }})).resolves.toEqual({outcome:'cancelled'});
      expect(sends).toBe(0);
      expect(await db!`SELECT status FROM promotion_offers WHERE id=${committed.offer_id}`)
        .toEqual([{status:'cancelled'}]);
    }
  });

  it('does not expose a selected memory that originated in another workspace', async () => {
    const f = await fixture();
    const [otherWorkspace] = await db!`INSERT INTO workspaces(slug,display_name)
      VALUES (${`other-memory-${randomUUID()}`},'Otra academia') RETURNING id`;
    await db!`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel)
      VALUES (${otherWorkspace.id},${f.contact.id},'whatsapp')`;
    const otherBotpressId = `other-memory-${randomUUID()}`;
    const [otherThread] = await db!`INSERT INTO channel_threads(
        contact_id,provider,integration_id,channel,external_conversation_id,metadata)
      VALUES (${f.contact.id},'botpress','telegram','telegram',${otherBotpressId},
        ${db!.json({botpress_conversation_id:otherBotpressId})}) RETURNING id`;
    const [otherConversation] = await db!`INSERT INTO conversations(
        contact_id,channel,channel_thread_id)
      VALUES (${f.contact.id},'telegram',${otherThread.id}) RETURNING id`;
    const [otherInbound] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${otherConversation.id},${f.contact.id},'inbound','Quiero cambiar de trabajo') RETURNING id`;
    await db!`INSERT INTO conversation_sales_context_states_v1(
        workspace_id,conversation_id,contact_id,source_turn_id)
      VALUES (${otherWorkspace.id},${otherConversation.id},${f.contact.id},${otherInbound.id})`;
    await db!`INSERT INTO selected_memories(
        contact_id,conversation_id,source_message_id,status,memory_type,memory_key,
        value_normalized,source_quote,confidence,dedupe_hash)
      VALUES (${f.contact.id},${otherConversation.id},${otherInbound.id},'active','study_goal',
        'other_academy_goal','dato privado de otra academia','Quiero cambiar de trabajo',0.9,
        ${'a'.repeat(64)})`;

    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const claim = await claimCommercialFollowupV1(
      committed.followup!.id,
      f.botpressId,
      `event-memory-${randomUUID()}`,
      {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    );
    expect(claim).toMatchObject({claimed:true,customer_goal:null});
  });

  it('recovers a committed follow-up when the original Botpress scheduling step never ran', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const providerEventId = `event-recovered-${randomUUID()}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async(id)=>({scheduled:id===committed.followup!.id,
        provider_event_id:providerEventId})},
    )).toEqual({reserved:1,scheduled:1,failed:0,ambiguous:0});
    expect(await db!`SELECT status,provider_event_id,schedule_attempt_count,terminal_reason
      FROM course_bonus_followups WHERE id=${committed.followup!.id}`).toEqual([{
        status:'pending',provider_event_id:providerEventId,schedule_attempt_count:1,terminal_reason:null,
      }]);
  });

  it('recovers an expired processing lease when Botpress dies after claiming the event', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const claim = await claimCommercialFollowupV1(
      committed.followup!.id, f.botpressId, `event-crashed-${randomUUID()}`, {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    );
    if (!claim.claimed) throw new Error('claim expected');
    await db!`UPDATE course_bonus_followups SET lease_until=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const recoveredEvent = `event-reclaimed-${randomUUID()}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async()=>({scheduled:true,provider_event_id:recoveredEvent})},
    )).toEqual({reserved:1,scheduled:1,failed:0,ambiguous:0});
    expect(await db!`SELECT status,provider_event_id,claim_token,lease_until
      FROM course_bonus_followups WHERE id=${committed.followup!.id}`).toEqual([{
        status:'pending',provider_event_id:recoveredEvent,claim_token:null,lease_until:null,
      }]);
  });

  it('leaves repeated unconfirmed scheduling terminal and observable instead of silently orphaned', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second',max_schedule_attempts=1
      WHERE id=${committed.followup!.id}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async()=>({scheduled:false,provider_event_id:null})},
    )).toEqual({reserved:1,scheduled:0,failed:1,ambiguous:1});
    expect(await db!`SELECT status,schedule_attempt_count,terminal_reason
      FROM course_bonus_followups WHERE id=${committed.followup!.id}`).toEqual([{
        status:'ambiguous',schedule_attempt_count:1,terminal_reason:'EVENT_SCHEDULE_UNCONFIRMED',
      }]);
  });

  it('terminalizes a scheduling reservation whose process died after spending the last attempt', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second',
      schedule_attempt_count=max_schedule_attempts,provider_event_id=NULL
      WHERE id=${committed.followup!.id}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async()=>({scheduled:true,provider_event_id:`event-${randomUUID()}`})},
    )).toEqual({reserved:0,scheduled:0,failed:0,ambiguous:1});
    expect(await db!`SELECT status,terminal_reason FROM course_bonus_followups
      WHERE id=${committed.followup!.id}`).toEqual([{
        status:'ambiguous',terminal_reason:'EVENT_SCHEDULE_UNCONFIRMED',
      }]);
  });

  it('terminalizes an expired processing lease when the scheduling budget is exhausted', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const claim = await claimCommercialFollowupV1(
      committed.followup!.id, f.botpressId, `event-budget-${randomUUID()}`, {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    );
    if (!claim.claimed) throw new Error('claim expected');
    await db!`UPDATE course_bonus_followups
      SET lease_until=now()-interval '1 second',schedule_attempt_count=max_schedule_attempts
      WHERE id=${committed.followup!.id}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async()=>({scheduled:true,provider_event_id:`event-${randomUUID()}`})},
    )).toEqual({reserved:0,scheduled:0,failed:0,ambiguous:1});
    expect(await db!`SELECT status,provider_event_id,claim_token,lease_until,terminal_reason
      FROM course_bonus_followups WHERE id=${committed.followup!.id}`).toEqual([{
        status:'ambiguous',provider_event_id:null,claim_token:null,lease_until:null,
        terminal_reason:'EVENT_SCHEDULE_UNCONFIRMED',
      }]);
  });

  it('matches the backend check-in claim to the Botpress contract without exposing gifts', async () => {
    const f = await fixture();
    const committed = await commitCommercialActionV1(db!, {
      workspace_id:f.workspace.id as string, contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string, paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string, source_outbound_message_id:f.outbound.id as string,
      action:{type:'schedule_price_objection_checkin',reason:'price_objection'}, now:new Date(),
    });
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    const claim = await claimCommercialFollowupV1(
      committed.followup!.id, f.botpressId, `event-checkin-${randomUUID()}`, {db:db!,now:()=>new Date('2026-12-13T20:00:00Z')},
    );
    expect(CommercialFollowupClaimSchema.safeParse(claim).success).toBe(true);
    expect(claim).toMatchObject({claimed:true,kind:'price_objection_checkin',bonus_offerings:[]});
  });

  it('releases generation failures for a fenced retry', async () => {
    const f=await fixture();
    const committed=await commitCommercialActionV1(db!,{workspace_id:f.workspace.id as string,contact_id:f.contact.id as string,
      conversation_id:f.conversation.id as string,paid_offering_code:f.paid.code as string,
      source_turn_id:f.inbound.id as string,source_outbound_message_id:f.outbound.id as string,
      action:{type:'request_promotion_review',reason:'persistent_price_objection'},now:new Date()});
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second' WHERE id=${committed.followup!.id}`;
    const claim=await claimCommercialFollowupV1(committed.followup!.id,f.botpressId,`event-release-${randomUUID()}`,{db:db!,now:()=>new Date('2026-12-13T20:00:00Z')});
    if(!claim.claimed) throw new Error('claim expected');
    expect(await releaseCommercialFollowupV1(committed.followup!.id,claim.claim_token,{db:db!}))
      .toEqual({outcome:'released'});
    expect(await db!`SELECT status,provider_event_id,terminal_reason FROM course_bonus_followups
      WHERE id=${committed.followup!.id}`).toEqual([{
        status:'pending',provider_event_id:null,terminal_reason:'NARRATIVE_GENERATION_FAILED',
      }]);
    const retryEvent = `event-release-retry-${randomUUID()}`;
    await db!`UPDATE course_bonus_followups SET due_at=now()-interval '1 second'
      WHERE id=${committed.followup!.id}`;
    expect(await dispatchDueCommercialFollowupsV1(
      {limit:10,lookahead_seconds:0,retry_after_seconds:0},
      {db:db!,schedule:async()=>({scheduled:true,provider_event_id:retryEvent})},
    )).toEqual({reserved:1,scheduled:1,failed:0,ambiguous:0});
  });
});
