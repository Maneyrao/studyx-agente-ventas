import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { offerBonusWithMotive } from '../helpers/offer-bonus';
import { seedPriorModelNegotiation } from '../helpers/record-model-negotiation-facts';
import { seedConversationForAgentTurn } from '../helpers/agent-turn-fixtures';
import { withDeliveredReconfirmationV1 } from '../helpers/contact-profile-reconfirmation';
import { acceptDirectCourseBonusV1 } from '@/features/promotions/application/direct-course-bonus-service';
import { reserveZellePayment } from '@/features/payments/application/reserve-zelle-payment';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { processInboundMessage } from '@/lib/services/ingestion.service';
import { applyContactProfileUpdatesV1, loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import { sql } from '@/lib/db/orchestrator';

/**
 * Production incident 2026-12-16: a customer with saved data confirmed it
 * ("Sii, están bien") and asked for the one-time link. The model echoed the
 * already-stored WhatsApp phone as `confirmed_phone`; the no-op confirmation
 * still listed `telefono` in `accepted_fields`, and the payment gate read any
 * accepted field as a profile change (PAYMENT_CONTACT_CONFIRMATION_REQUIRED).
 * `changed_fields` records only effective changes; legacy receipts without it
 * keep the old criterion.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
beforeEach(() => {
  vi.stubEnv('COURSE_BONUS_FLOW_MODE', 'direct');
  vi.stubEnv('COURSE_BONUS_MAX_COURSES', '3');
  vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true');
  vi.stubEnv('PAYMENT_LINK_CONTADO', 'https://buy.stripe.com/test_contado');
  vi.stubEnv('PAYMENT_LINK_12M', 'https://buy.stripe.com/test_doce');
});
afterEach(() => vi.unstubAllEnvs());

type Fixture = Awaited<ReturnType<typeof seedConversationForAgentTurn>>;
type ApplyInput = Parameters<typeof applyContactProfileUpdatesV1>[1];

async function setup(withBonus = false) {
  const f: Fixture = await seedConversationForAgentTurn({ selected_offering_code: 'entrenamiento_funcional', intake_complete: true });
  await seedPriorModelNegotiation(db!, f);
  await db!`UPDATE conversation_sales_context_states_v1 SET selected_payment_plan='one_time',awaiting_reply='payment_confirmation'
    WHERE workspace_id=${f.workspace_id} AND conversation_id=${f.conversation_id}`;
  const [contact] = await db!<Array<{ phone: string }>>`SELECT phone FROM contacts WHERE id=${f.contact_id}`;
  let promotion_code: string | undefined;
  if (withBonus) {
    const identity = { workspace_id: f.workspace_id, contact_id: f.contact_id, conversation_id: f.conversation_id,
      paid_offering_code: 'entrenamiento_funcional' };
    const outboundId = randomUUID();
    const offer = await offerBonusWithMotive(db!, { ...identity, source_turn_id: f.turn_id, expected_offer_version: 0,
      bonus_offering_codes: ['nutricion_alimentacion'], outbound: { id: outboundId, content: 'Bonus', provider: 'test',
        integration_id: 'test', channel: 'whatsapp', destination: 'test', idempotency_key: outboundId } });
    if (!offer.ok) throw new Error(offer.reason);
    await db!`UPDATE outbound_deliveries SET state='leased' WHERE message_id=${outboundId}`;
    await db!`UPDATE outbound_deliveries SET state='submitted',submitted_at=now() WHERE message_id=${outboundId}`;
    await db!`UPDATE outbound_deliveries SET state='delivered',delivered_at=now() WHERE message_id=${outboundId}`;
    await db!`UPDATE messages SET created_at=clock_timestamp(),metadata=metadata-'occurred_at_trusted' WHERE id=${f.second_turn_id}`;
    expect(await acceptDirectCourseBonusV1(db!, { ...identity, ...offer, source_turn_id: f.second_turn_id,
      expected_offer_version: 1 })).toMatchObject({ ok: true });
    promotion_code = offer.promotion_code;
  }
  const next = (text: string) => processInboundMessage({ schema_version: 1, source: 'botpress', channel: 'whatsapp',
    integration_id: 'vitest-agent-turn-fixture', external_message_id: randomUUID(), provider_message_id: randomUUID(),
    external_conversation_id: `agent-turn-fixture-${f.trace_id}`, external_user_id: `agent-turn-fixture-user-${f.trace_id}`,
    phone_e164: contact.phone, trace_id: randomUUID(), identity_owner: 'agent_a_v1',
    message: { type: 'text', text, occurred_at: new Date().toISOString(), reply_to_external_message_id: null } });
  /** A fresh claimed turn plus the profile request the model would send for it. */
  async function turn(text: string, extra: Partial<Pick<ApplyInput, 'updates' | 'confirmed_phone'>> = {}) {
    const inbound = await next(text);
    const token = randomUUID();
    await db!`UPDATE inbound_batches SET state='claimed',claim_token=${token}::uuid,claimed_by='changed-fields',
      claimed_at=now(),lease_until=now()+interval '5 minutes',representative_turn_id=${inbound.turn_id}::uuid
      WHERE id=${inbound.batch.id}::uuid`;
    const profile = (await loadContactProfileV1(f.contact_id, db!))!;
    const request: ApplyInput = { turn_id: inbound.turn_id, batch_id: inbound.batch.id, claim_token: token,
      expected_version: profile.version, updates: [], ...extra };
    request.updates = request.updates.map(update => ({ ...update, source_message_id: inbound.turn_id, source_quote: text }));
    return request;
  }
  const apply = (request: ApplyInput) => withSerializableTransactionOn(db!, tx => applyContactProfileUpdatesV1(tx, request));
  const checkout = (turnId: string) => commitAgentDecision({ turn_id: turnId, trace_id: randomUUID(), supports_multi_outbound: true,
    authorized_offering_code: 'entrenamiento_funcional', authorized_payment_plan: 'one_time',
    agent_turn_v2: { schema_version: 2, proposal: { ...f.proposalWithCallOfferAndFalsePrice,
      move: { schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [], confidence: 1,
        course_reference: null, payment_plan: 'one_time' },
      proposed_action: { type: 'send_payment_link', offering_code: 'entrenamiento_funcional', payment_plan: 'one_time',
        ...(promotion_code ? { promotion_code } : {}) },
      response: { messages: ['Te comparto el enlace para pagar.'], call_offer: null } } as never },
    decision: f.placeholderDecision as never, model: f.model as never });
  const payments = async () => db!`SELECT id,idempotency_key FROM payments WHERE source_conversation_id=${f.conversation_id}`;
  return { f, phone: contact.phone, turn, apply, checkout, payments, next };
}

const CONFIRMATION = 'PAYMENT_CONTACT_CONFIRMATION_REQUIRED';

run('payment gate reads effective profile changes, not accepted fields', () => {
  it('1. saved data + identical WhatsApp phone + confirmation generates the link (incident)', async () => {
    const s = await setup();
    const request = await s.turn('Sii, están bien. Pasame el link de pago', { confirmed_phone: s.phone });
    const receipt = await s.apply(request);
    expect(receipt.accepted_fields).toEqual(['telefono']);
    expect(receipt.changed_fields).toEqual([]);
    expect((await s.checkout(request.turn_id)).status).toBe('committed');
    expect(await s.payments()).toHaveLength(1);
  });

  it('2. an equivalent phone in another format is not a change', async () => {
    const s = await setup();
    const spaced = `${s.phone.slice(0, 3)} ${s.phone.slice(3, 5)} ${s.phone.slice(5, 9)}-${s.phone.slice(9)}`;
    const request = await s.turn(`Mi teléfono es ${spaced}, pasame el link`, {
      confirmed_phone: s.phone, updates: [{ field: 'telefono', value: spaced, operation: 'set', source_message_id: '', source_quote: '' }] });
    const receipt = await s.apply(request);
    expect(receipt.changed_fields).toEqual([]);
    expect((await s.checkout(request.turn_id)).status).toBe('committed');
  });

  it('3. a real phone change in the turn still requires its own confirmation', async () => {
    const s = await setup();
    const other = '+5491144449999';
    const request = await s.turn(`Mi teléfono es ${other}, pasame el link`, {
      updates: [{ field: 'telefono', value: other, operation: 'set', source_message_id: '', source_quote: '' }] });
    const receipt = await s.apply(request);
    expect(receipt.accepted_fields).toEqual(['telefono']);
    expect(receipt.changed_fields).toEqual(['telefono']);
    await expect(s.checkout(request.turn_id)).rejects.toMatchObject({ reason: CONFIRMATION });
    expect(await s.payments()).toHaveLength(0);
  });

  it('4. a real e-mail change keeps its protections until a later turn', async () => {
    const s = await setup();
    const correctedEmail = `student.${randomUUID()}@example.com`;
    const correction = await s.turn(`Mi correo correcto es ${correctedEmail}`, {
      updates: [{ field: 'correo', value: correctedEmail, operation: 'correct', source_message_id: '', source_quote: '' }] });
    expect((await s.apply(correction)).rejections).toEqual([{ field: 'correo', code: 'RECONFIRMATION_REQUIRED' }]);
    // The pending reconfirmation is refused already by the turn-v2 action authorization.
    await expect(s.checkout(correction.turn_id)).rejects.toMatchObject({ reason: 'AGENT_TURN_V2_REJECTED:ACTION_NOT_AUTHORIZED' });
    const reconfirmed = await withDeliveredReconfirmationV1(db!, correction);
    const receipt = await s.apply(reconfirmed);
    expect(receipt).toMatchObject({ accepted_fields: ['correo'], changed_fields: ['correo'] });
    await expect(s.checkout(reconfirmed.turn_id)).rejects.toMatchObject({ reason: CONFIRMATION });
    expect(await s.payments()).toHaveLength(0);
    const later = await s.turn('Dale, mandame el link', { confirmed_phone: s.phone });
    await s.apply(later);
    expect((await s.checkout(later.turn_id)).status).toBe('committed');
    expect((await s.payments())).toHaveLength(1);
    expect((await db!`SELECT registration_email FROM payments WHERE source_conversation_id=${s.f.conversation_id}`)[0].registration_email)
      .toBe(correctedEmail);
  });

  it('5. an e-mail without valid written evidence stays blocked even with a no-op confirmation', async () => {
    const s = await setup();
    await db!`UPDATE contacts SET contact_profile_v1 = jsonb_set(jsonb_set(contact_profile_v1,'{fields,correo,source_message_id}','null'::jsonb),
      '{fields,correo,source}','"legacy"'::jsonb) WHERE id=${s.f.contact_id}::uuid`;
    const request = await s.turn('Sii, están bien. Pasame el link', { confirmed_phone: s.phone });
    expect((await s.apply(request)).changed_fields).toEqual([]);
    // Turn-v2 authorization refuses it first; the backend gate (legacy v4 test link) says PAYMENT_CONTACT_REQUIRED.
    await expect(s.checkout(request.turn_id)).rejects.toMatchObject({ reason: 'AGENT_TURN_V2_REJECTED:ACTION_NOT_AUTHORIZED' });
    vi.stubEnv('PAYMENT_LINK_STRIPE_VERIFICATION', 'https://buy.stripe.com/test_verification_gate');
    await expect(commitAgentDecision({ turn_id: request.turn_id, trace_id: randomUUID(), supports_multi_outbound: true,
      authorized_offering_code: 'entrenamiento_funcional', authorized_payment_plan: null,
      decision: { ...s.f.placeholderDecision, response: 'Te envío el enlace de prueba.',
        business_action: { type: 'send_test_payment_link', offering_sku: 'entrenamiento_funcional' } } as never,
      model: s.f.model as never })).rejects.toMatchObject({ reason: 'PAYMENT_CONTACT_REQUIRED' });
    expect(await s.payments()).toHaveLength(0);
  });

  it('6. a harmless receipt from another turn does not authorize a turn that changed data; legacy receipts still block', async () => {
    const s = await setup();
    const benign = await s.turn('Sii, están bien', { confirmed_phone: s.phone });
    expect((await s.apply(benign)).changed_fields).toEqual([]);
    const other = '+5491144449999';
    const changed = await s.turn(`Mi teléfono es ${other}, el link`, {
      updates: [{ field: 'telefono', value: other, operation: 'set', source_message_id: '', source_quote: '' }] });
    await s.apply(changed);
    await expect(s.checkout(changed.turn_id)).rejects.toMatchObject({ reason: CONFIRMATION });
    // A receipt written before `changed_fields` existed keeps the accepted_fields criterion.
    const legacy = await s.turn('Pasame el link');
    await db!`UPDATE messages SET metadata=COALESCE(metadata,'{}'::jsonb) ||
      '{"contact_profile_receipts_v1":{"old":{"receipt":{"accepted_fields":["telefono"]}}}}'::jsonb WHERE id=${legacy.turn_id}::uuid`;
    await expect(s.checkout(legacy.turn_id)).rejects.toMatchObject({ reason: CONFIRMATION });
    expect(await s.payments()).toHaveLength(0);
  });

  it('7. a retried commit reuses the reservation (no duplicate payment)', async () => {
    const s = await setup();
    const request = await s.turn('Sii, están bien. Pasame el link', { confirmed_phone: s.phone });
    await s.apply(request);
    await s.checkout(request.turn_id);
    await s.checkout(request.turn_id);
    expect(await s.payments()).toHaveLength(1);
  });

  it('8. a transactional failure leaves no reservation and the retry succeeds once', async () => {
    const s = await setup();
    const request = await s.turn('Sii, están bien. Pasame el link', { confirmed_phone: s.phone });
    await s.apply(request);
    await db!.unsafe(`CREATE FUNCTION public.hotfix_inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'INJECTED_FAILURE'; END $$`);
    await db!.unsafe(`CREATE TRIGGER hotfix_inject_failure BEFORE INSERT ON outbound_deliveries
      FOR EACH ROW WHEN (NEW.contact_id = '${s.f.contact_id}'::uuid) EXECUTE FUNCTION public.hotfix_inject_failure()`);
    try {
      await expect(s.checkout(request.turn_id)).rejects.toThrow();
      expect(await s.payments()).toHaveLength(0);
    } finally {
      await db!.unsafe('DROP TRIGGER hotfix_inject_failure ON outbound_deliveries');
      await db!.unsafe('DROP FUNCTION public.hotfix_inject_failure()');
    }
    expect((await s.checkout(request.turn_id)).status).toBe('committed');
    expect(await s.payments()).toHaveLength(1);
  });

  it('9. a no-op confirmation keeps the authorized bonus package', async () => {
    const s = await setup(true);
    const request = await s.turn('Sii, están bien. Pasame el link', { confirmed_phone: s.phone });
    expect((await s.apply(request)).changed_fields).toEqual([]);
    expect((await s.checkout(request.turn_id)).status).toBe('committed');
    const [payment] = await s.payments();
    expect(await db!`SELECT offering_code_snapshot FROM payment_bonus_offerings WHERE payment_id=${payment.id}`)
      .toEqual([{ offering_code_snapshot: 'nutricion_alimentacion' }]);
  });

  describe('10. Zelle shares the criterion', () => {
    beforeEach(() => {
      for (const [key, value] of Object.entries({ STUDYX_ZELLE_ENABLED: 'true', PAYMENT_LINK_ENVIRONMENT: 'test',
        ZELLE_CONFIRM_SECRET: 'local-fixture', RESEND_API_KEY: 'local-fixture', ZELLE_NOTIFY_EMAIL: 'ops@example.test',
        ZELLE_NOTIFY_FROM: 'zelle@example.test', ZELLE_CONFIRM_BASE_URL: 'https://confirm.example.test' })) vi.stubEnv(key, value);
    });
    const reserve = async (s: Awaited<ReturnType<typeof setup>>, turnId: string) => {
      const [offering] = await db!<Array<{ id: string }>>`SELECT id FROM offerings
        WHERE workspace_id=${s.f.workspace_id}::uuid AND code='entrenamiento_funcional'`;
      return reserveZellePayment(db!, { workspace_id: s.f.workspace_id, contact_id: s.f.contact_id,
        conversation_id: s.f.conversation_id, offering_id: offering.id, source_turn_id: turnId });
    };

    it('reserves after a no-op confirmation, blocks a real change and a legacy receipt', async () => {
      const s = await setup();
      const benign = await s.turn('Quiero pagar por Zelle, están bien mis datos', { confirmed_phone: s.phone });
      expect((await s.apply(benign)).changed_fields).toEqual([]);
      expect(await reserve(s, benign.turn_id)).toMatchObject({ payment_id: expect.any(String) });

      const other = '+5491144449999';
      const changed = await s.turn(`Mi teléfono es ${other}, Zelle`, {
        updates: [{ field: 'telefono', value: other, operation: 'set', source_message_id: '', source_quote: '' }] });
      await s.apply(changed);
      await expect(reserve(s, changed.turn_id)).rejects.toMatchObject({ code: CONFIRMATION });

      const legacy = await s.turn('Zelle por favor');
      await db!`UPDATE messages SET metadata=COALESCE(metadata,'{}'::jsonb) ||
        '{"contact_profile_receipts_v1":{"old":{"receipt":{"accepted_fields":["telefono"]}}}}'::jsonb WHERE id=${legacy.turn_id}::uuid`;
      await expect(reserve(s, legacy.turn_id)).rejects.toMatchObject({ code: CONFIRMATION });
    });
  });
});
