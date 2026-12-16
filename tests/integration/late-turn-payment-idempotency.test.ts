import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { commitAgentDecision } from '@/lib/services/decision.service';
import type { InboundEnvelope } from '@/lib/services/ingestion.service';
import { openLocalTestDatabase } from '../helpers/db';
import { ingestPaymentFixtureV1 } from '../helpers/payment-contact-evidence';

/**
 * Hotfix 2026-12-17: a message that arrives after the bot's last committed reply is answered as its own turn
 * even when the customer's phone stamped it earlier. That late turn goes through the same payment rules as any
 * turn: a link already reserved is reused, never issued a second time.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const workspaceSlug = `late-turn-pay-${randomUUID().slice(0, 8)}`;
const saved: Record<string, string | undefined> = {};
const KEYS = ['BUSINESS_WORKSPACE_SLUG', 'PAYMENT_LINK_12M', 'PAYMENT_LINK_6M', 'PAYMENT_LINK_CONTADO'];
afterAll(async () => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } await db?.end(); });

run('late turn payment idempotency', () => {
  beforeAll(async () => {
    const [w] = await sql<Array<{ id: string }>>`INSERT INTO workspaces (slug, display_name) VALUES (${workspaceSlug}, 'Late turn') RETURNING id`;
    await sql`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status, description, price_type, price_amount, currency)
      VALUES (${w.id}::uuid, 'course_late', 'Curso tardío', 'course', 'active', 'Oferta canónica', 'fixed', 360, 'USD')`;
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.BUSINESS_WORKSPACE_SLUG = workspaceSlug;
    process.env.PAYMENT_LINK_12M = 'https://buy.stripe.com/test_late_12m';
    process.env.PAYMENT_LINK_6M = 'https://buy.stripe.com/test_late_6m';
    process.env.PAYMENT_LINK_CONTADO = 'https://buy.stripe.com/test_late_once';
  });

  it('does not issue a second link when the late turn proposes the same checkout', async () => {
    const id = randomUUID();
    const base = { schema_version: 1, source: 'botpress', channel: 'emulator', integration_id: 'vitest-late',
      external_conversation_id: `conversation-${id}`, external_user_id: `user-${id}`,
      phone_e164: `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, sandbox_provider: null } as const;
    const message = (text: string, at: Date) => ({ type: 'text', text, occurred_at: at.toISOString(),
      reply_to_external_message_id: null, audio_reference: null, metadata: {} });
    const first = await ingestPaymentFixtureV1({ ...base, external_message_id: `m-${randomUUID()}`, trace_id: randomUUID(),
      message: message('quiero el plan de 12 cuotas', new Date()) } as InboundEnvelope, sql);
    const decide = (turnId: string, text: string) => commitAgentDecision({
      turn_id: turnId, trace_id: randomUUID(), authorized_offering_code: 'course_late', supports_turn_supersession: true,
      decision: { schema_version: 4 as const, intent: 'commercial' as const, kind: 'reply' as const, response: text,
        response_type: 'commercial_reply' as const,
        business_action: { type: 'send_payment_link' as const, plan_code: 'monthly_12' as const, offering_sku: 'course_late' },
        memory_candidates: [], missing_information: [], next_state: 'completed' as const, reason_code: 'PLAN_CHOSEN',
        confidence: 0.95, retrieval_used: null },
      model: { provider: 'botpress' as const, model: 'test-model', prompt_version: 'v-late' },
    });
    await decide(first.turn_id, 'Perfecto, te paso el link de 12 cuotas.');
    // Typed on the phone before the first message, delivered after the first reply was committed.
    const late = await ingestPaymentFixtureV1({ ...base, external_message_id: `m-${randomUUID()}`, trace_id: randomUUID(),
      message: message('mejor en 12 cuotas por favor', new Date(Date.now() - 120_000)) } as InboundEnvelope, sql);
    const committed = await decide(late.turn_id, 'Dale, el mismo link de 12 cuotas.');
    expect(committed.status).toBe('committed');
    const [kind] = await sql`SELECT decision_kind FROM agent_decisions WHERE turn_id=${late.turn_id}::uuid`;
    expect(kind.decision_kind).toBe('reply');
    const [payments] = await sql`SELECT count(*)::int AS n, count(DISTINCT checkout_url)::int AS urls FROM payments
      WHERE contact_id=${first.contact.id}::uuid AND provider='stripe'`;
    expect(payments).toEqual({ n: 1, urls: 1 });
  });
});
