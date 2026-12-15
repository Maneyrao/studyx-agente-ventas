import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { answerTurn } from '../helpers/answer-turn';
import { openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { registerMessage } from '@/lib/services/message.service';
import { PostgresOrchestrationStore, orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { getRecentMessages } from '@/lib/services/memory.service';
import { sql } from '@/lib/db/orchestrator';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const SECRET = 'synthetic-Secret-9x!';
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await db?.end(); await sql.end(); });

function envelope(): InboundEnvelope {
  const identity = randomUUID();
  return { schema_version: 1, source: 'botpress', channel: 'emulator', integration_id: 'vitest-secret-redaction',
    external_message_id: `message-${identity}`, external_conversation_id: `conversation-${identity}`, external_user_id: `user-${identity}`,
    phone_e164: `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, trace_id: randomUUID(),
    message: { type: 'text', text: 'Hola, ya pagué.', occurred_at: new Date().toISOString(), reply_to_external_message_id: null } };
}

run('model-facing history never carries the initial Central password (X-02)', () => {
  it('redacts on read in the claim context while the delivered message keeps the password', async () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', SECRET);
    const first = envelope();
    const a = await processInboundMessage(first);
    await db!`UPDATE inbound_batches SET due_at = now() - interval '1 second' WHERE id = ${a.batch.id}::uuid`;
    const claim = await orchestrationStore.claimBatch({ batch_id: a.batch.id, claimed_by: 'secret-first' });
    if (claim.claim_token === null) throw new Error('expected claim token');
    await orchestrationStore.completeBatch({ batch_id: a.batch.id, claim_token: claim.claim_token });
    const [{ conversation_id: conversationId }] = await db!<Array<{ conversation_id: string }>>`
      SELECT conversation_id FROM messages WHERE id = ${a.turn_id}::uuid`;
    await registerMessage({ conversation_id: conversationId, direction: 'outbound', content: `📌 USUARIO: a@b.com\n📌 CONTRASEÑA: ${SECRET}`,
      in_reply_to: a.turn_id, part_index: 0, metadata: { idempotency_key: 'post-sale:p:access_ready' } }, { db: db!, embedding: 'skip' });
    await answerTurn(db!, a.turn_id);
    const b = await processInboundMessage({ ...first, external_message_id: `message-${randomUUID()}`, trace_id: randomUUID(),
      message: { ...first.message, text: '¿Cómo entro?', occurred_at: new Date(Date.now() + 5_000).toISOString() } });
    await db!`UPDATE inbound_batches SET due_at = now() - interval '1 second' WHERE id = ${b.batch.id}::uuid`;
    await orchestrationStore.claimBatch({ batch_id: b.batch.id, claimed_by: 'secret-second' });

    const store = new PostgresOrchestrationStore(db!);
    const context = await store.loadClaimedBatchContext({ batch_id: b.batch.id, recent_turns_limit: 10 });
    const facts = await store.loadClaimedTurnFacts({ batch_id: b.batch.id, recent_turns_limit: 10 });
    const recent = await getRecentMessages({ conversation_id: conversationId, limit: 10 });
    for (const view of [context?.facts.recent_turns, context?.logical_recent_turns, facts?.recent_turns, recent.messages]) {
      expect(JSON.stringify(view)).not.toContain(SECRET);
    }
    expect(JSON.stringify(context?.facts.recent_turns)).toContain('[REDACTED]');
    const [stored] = await db!`SELECT content FROM messages WHERE conversation_id=${conversationId}::uuid AND direction='outbound'`;
    expect(stored.content).toContain(SECRET);
  });
});
