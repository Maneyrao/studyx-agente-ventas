import { afterAll, describe, expect, it, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from '@/lib/db/orchestrator';
import { seedConversationForAgentTurn } from '../helpers/agent-turn-fixtures';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { loadOpenSupportHoldV1, openSupportHoldV1, resolveSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { replacePendingCheckoutV1 } from '@/features/payments/application/replace-pending-checkout';
import { reservePaymentLink } from '@/features/payments/application/reserve-payment-link';
import { readCourseBonusCapabilityV1 } from '@/features/promotions/application/read-course-bonus-capability';
import { offerDirectCourseBonusV1 } from '@/features/promotions/application/direct-course-bonus-service';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
afterAll(async () => { await sql.end(); });
afterEach(() => vi.unstubAllEnvs());
run('durable student support hold', () => {
  it('opens atomically from quoted customer evidence in the real turn commit, idempotently', async () => {
    const text = 'Soy alumna y no puedo entrar al campus';
    const f = await seedConversationForAgentTurn({ first_message: text, intake_complete: true });
    const input = {
      turn_id: f.turn_id, trace_id: f.trace_id, supports_multi_outbound: true,
      authorized_offering_code: null, authorized_payment_plan: null,
      agent_turn_v2: { schema_version: 2 as const, proposal: {
        ...f.proposalWithCallOfferAndFalsePrice,
        move: { schema_version: 1, move: 'unknown', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Puedes escribir a asistencia al alumno al +1 866 217 7282.'], call_offer: null },
        proposed_action: { type: 'none' },
        support_issue: { status: 'open', source_message_id: f.turn_id, source_quote: text },
      } as never }, decision: f.placeholderDecision as never, model: f.model as never,
    };
    expect((await commitAgentDecision(input)).status).toBe('committed');
    const first = await loadOpenSupportHoldV1(sql, f.contact_id);
    expect(first).toMatchObject({ kind: 'campus' });
    await commitAgentDecision(input);
    expect(await loadOpenSupportHoldV1(sql, f.contact_id)).toEqual(first);
    const [audit] = await sql`SELECT source_message_id, source_quote, opened_turn_id FROM contact_support_holds WHERE id=${first!.id}`;
    expect(audit).toMatchObject({ source_message_id: f.turn_id, source_quote: text, opened_turn_id: f.turn_id });
  });

  it('blocks reservation and bonus capabilities while preserving the normal reply path', async () => {
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true');
    vi.stubEnv('COURSE_BONUS_FLOW_MODE', 'direct');
    vi.stubEnv('COURSE_BONUS_MAX_COURSES', '3');
    const f = await seedConversationForAgentTurn({ intake_complete: true });
    await openSupportHoldV1(sql, { ...f, turn_id: f.turn_id, kind: 'access', source_message_id: f.turn_id, source_quote: 'access' });
    await expect(reservePaymentLink(sql, { workspace_id: f.workspace_id, contact_id: f.contact_id,
      offering_id: randomUUID(), plan_code: 'monthly_12', idempotency_key: randomUUID(),
      payment_link_url: 'https://buy.stripe.com/test_support_hold', conversation_id: f.conversation_id,
    })).rejects.toMatchObject({ code: 'SUPPORT_HOLD_OPEN' });
    await expect(replacePendingCheckoutV1(sql, { workspace_id: f.workspace_id, contact_id: f.contact_id,
      conversation_id: f.conversation_id, offering_id: randomUUID(), previous_payment_id: randomUUID(),
      plan_code: 'monthly_12', payment_link_url: 'https://buy.stripe.com/test_support_hold',
      idempotency_key: randomUUID(), source_turn_id: f.turn_id,
    })).rejects.toMatchObject({ code: 'SUPPORT_HOLD_OPEN' });
    expect(await readCourseBonusCapabilityV1({ workspace_slug: 'studyx', contact_id: f.contact_id,
      conversation_id: f.conversation_id, channel: 'text', selected_offering_code: null }, { db: sql }))
      .toMatchObject({ status: 'unavailable', may_offer_bonus: false, may_schedule_checkin: false });
    expect(await offerDirectCourseBonusV1(sql, { workspace_id: f.workspace_id, contact_id: f.contact_id,
      conversation_id: f.conversation_id, paid_offering_code: 'entrenamiento_funcional', source_turn_id: f.turn_id,
      expected_offer_version: 0, bonus_offering_codes: ['nutricion_alimentacion'],
      outbound: { id: randomUUID(), content: 'test', provider: 'botpress', integration_id: 'test', channel: 'whatsapp', destination: 'test', idempotency_key: randomUUID() },
    })).toMatchObject({ ok: false, reason: 'support_hold_open' });
  });

  it('waits for a concurrently opening hold before authorizing a standalone payment reservation', async () => {
    const f = await seedConversationForAgentTurn();
    const [holder, reserver] = openIndependentLocalTestDatabases(2);
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const [{ pid }] = await reserver<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const holding = holder.begin(async tx => {
      await openSupportHoldV1(tx, { ...f, turn_id: f.turn_id, kind: 'access', source_message_id: f.turn_id, source_quote: 'access' });
      acquired();
      await released;
    });
    let reservation: Promise<unknown> | null = null;
    try {
      await locked;
      reservation = reservePaymentLink(reserver, { workspace_id: f.workspace_id, contact_id: f.contact_id,
        offering_id: randomUUID(), plan_code: 'monthly_12', conversation_id: f.conversation_id,
        idempotency_key: randomUUID(), payment_link_url: 'https://buy.stripe.com/test_support_hold',
      }).then(value => value, error => error);
      let blocked = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [activity] = await sql`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`;
        if (activity?.wait_event_type === 'Lock') { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      release();
      await holding;
      expect(await reservation).toMatchObject({ code: 'SUPPORT_HOLD_OPEN' });
    } finally {
      release();
      await holding;
      await reservation;
      await Promise.all([holder.end(), reserver.end()]);
    }
  });

  it('surfaces holds older than three days as ops obligations', async () => {
    const f = await seedConversationForAgentTurn();
    await openSupportHoldV1(sql, { ...f, turn_id: f.turn_id, kind: 'access', source_message_id: f.turn_id, source_quote: 'access' });
    await sql`UPDATE contact_support_holds SET opened_at=now()-interval '4 days' WHERE contact_id=${f.contact_id}`;
    const [obligation] = await sql`SELECT open_count FROM studyx_private.ops_obligations() WHERE kind='support_hold_stale'`;
    expect(obligation.open_count).toBeGreaterThanOrEqual(1);
  });

  it('requires a later inbound quote for customer closure and operator identity/reason for manual closure', async () => {
    const f = await seedConversationForAgentTurn({ first_message: 'Ya pude ingresar, gracias' });
    await openSupportHoldV1(sql, { ...f, turn_id: f.turn_id, kind: 'access', source_message_id: f.turn_id, source_quote: 'access' });
    expect(await resolveSupportHoldV1(sql, { contact_id: f.contact_id, resolved_by: 'customer',
      turn_id: f.turn_id, source_message_id: f.turn_id, quote: 'Ya pude ingresar' })).toBe(false);
    // Simulate a later customer inbound after the problem has been open a day.
    await sql`UPDATE contact_support_holds SET opened_at=now()-interval '1 day' WHERE contact_id=${f.contact_id}`;
    await sql`UPDATE messages SET content='Ya pude ingresar, gracias' WHERE id=${f.second_turn_id}`;
    expect(await resolveSupportHoldV1(sql, { contact_id: f.contact_id, resolved_by: 'customer',
      turn_id: f.second_turn_id, source_message_id: f.second_turn_id, quote: 'Ya pude ingresar' })).toBe(true);
    const [customerAudit] = await sql`SELECT resolved_by,resolved_source_message_id,resolved_quote FROM contact_support_holds WHERE contact_id=${f.contact_id}`;
    expect(customerAudit).toMatchObject({ resolved_by: 'customer', resolved_source_message_id: f.second_turn_id, resolved_quote: 'Ya pude ingresar' });
    await openSupportHoldV1(sql, { ...f, turn_id: f.second_turn_id, kind: 'access', source_message_id: f.second_turn_id, source_quote: 'access' });
    expect(await resolveSupportHoldV1(sql, { contact_id: f.contact_id, resolved_by: 'operator' })).toBe(false);
    expect(await resolveSupportHoldV1(sql, { contact_id: f.contact_id, resolved_by: 'operator',
      operator_id: 'local-test-operator', operator_reason: 'Customer confirmed through support' })).toBe(true);
    const [row] = await sql`SELECT status,resolved_by,resolved_operator_id,resolved_operator_reason FROM contact_support_holds WHERE contact_id=${f.contact_id} AND resolved_by='operator'`;
    expect(row).toMatchObject({ status: 'resolved', resolved_by: 'operator', resolved_operator_id: 'local-test-operator' });
    expect(await loadOpenSupportHoldV1(sql, f.contact_id)).toBeNull();
  });
});
