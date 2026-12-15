import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { seedConversationForAgentTurn } from '../helpers/agent-turn-fixtures';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
afterAll(() => sql.end());
afterEach(() => vi.unstubAllEnvs());

run('payment identity is required for verification links too', () => {
  it.each(['changed', 'missing_proof'] as const)('rejects a legacy v4 test-link caller with %s identity', async mode => {
    vi.stubEnv('PAYMENT_LINK_STRIPE_VERIFICATION', 'https://buy.stripe.com/test_verification_gate');
    const f = await seedConversationForAgentTurn({ intake_complete: true });
    if (mode === 'changed') {
      await sql`UPDATE messages SET metadata=metadata || '{"contact_profile_receipts_v1":{"test":{"receipt":{"accepted_fields":["correo"]}}}}'::jsonb WHERE id=${f.turn_id}::uuid`;
    } else {
      await sql`UPDATE messages SET metadata=metadata-'provider_message_id'-'contact_profile_receipts_v1' WHERE contact_id=${f.contact_id}::uuid`;
    }
    await expect(commitAgentDecision({
      turn_id: f.turn_id, trace_id: f.trace_id, supports_multi_outbound: true,
      authorized_offering_code: 'entrenamiento_funcional', authorized_payment_plan: null,
      decision: { ...f.placeholderDecision, response: 'Te envío el enlace de prueba.',
        business_action: { type: 'send_test_payment_link', offering_sku: 'entrenamiento_funcional' } } as never,
      model: f.model as never,
    })).rejects.toMatchObject({ reason: mode === 'changed' ? 'PAYMENT_CONTACT_CONFIRMATION_REQUIRED' : 'PAYMENT_CONTACT_REQUIRED' });
    expect(await sql`SELECT id FROM payments WHERE contact_id=${f.contact_id}::uuid`).toHaveLength(0);
  });
});
