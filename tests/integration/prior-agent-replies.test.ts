import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { sql } from '@/lib/db/orchestrator';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });

/**
 * Owner rule 2026-12-16: the call invitation belongs to the SECOND real agent reply.
 * `prior_agent_replies` is the durable count the backend derives it from; technical
 * fallbacks, policy continuity and acknowledgements must not count.
 */
async function conversation() {
  const id = randomUUID();
  const envelope: InboundEnvelope = { schema_version: 1, source: 'botpress', channel: 'whatsapp',
    integration_id: 'test-' + id, external_message_id: id, external_conversation_id: id,
    external_user_id: id, botpress_conversation_id: id,
    phone_e164: '+54911' + Math.floor(10_000_000 + Math.random() * 89_999_999),
    trace_id: randomUUID(), message: { type: 'text', text: 'Hola', occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null, metadata: { bot_phone_number_id: 'account-' + id } } };
  const turn = async (text: string) => {
    const result = await processInboundMessage({ ...envelope, external_message_id: randomUUID(),
      trace_id: randomUUID(), message: { ...envelope.message, text } });
    return { turnId: result.turn_id, batchId: result.batch.id, contactId: result.contact.id,
      conversationId: result.conversation_id };
  };
  async function reply(inbound: Awaited<ReturnType<typeof turn>>, input: {
    responseType: string; modelName?: string; delivery?: 'submitted' | 'dead_letter' | 'none';
  }) {
    await db!`UPDATE inbound_batches SET state='completed',completed_at=now() WHERE id=${inbound.batchId}`;
    await db!`INSERT INTO agent_decisions(turn_id,trace_id,schema_version,intent,decision_kind,response,response_type,
      next_state,reason_code,confidence,model_provider,model_name,prompt_version,payload_hash)
      VALUES (${inbound.turnId},${randomUUID()},4,'commercial','reply','Respuesta',${input.responseType},'waiting_user',
        'TEST',1,'test',${input.modelName ?? 'deepseek-v4-flash'},'test',decode(repeat('ab',32),'hex'))`;
    const [message] = await db!`INSERT INTO messages(contact_id,conversation_id,direction,content,in_reply_to,part_index)
      VALUES (${inbound.contactId},${inbound.conversationId},'outbound','Respuesta',${inbound.turnId},0) RETURNING id`;
    if (input.delivery !== 'none') {
      await db!`INSERT INTO outbound_deliveries(message_id,contact_id,conversation_id,provider,integration_id,channel,
        destination,idempotency_key,provider_message_id,state,submitted_at)
        VALUES (${message.id},${inbound.contactId},${inbound.conversationId},'botpress',${id},'whatsapp',${id},
          ${randomUUID()},${input.delivery === 'dead_letter' ? null : randomUUID()},${input.delivery ?? 'submitted'},now())`;
    }
  }
  async function prior(current: Awaited<ReturnType<typeof turn>>): Promise<number | undefined> {
    const loaded = await new PostgresOrchestrationStore(db!).loadClaimedBatchContext({
      batch_id: current.batchId, recent_turns_limit: 20 });
    return loaded?.prior_agent_replies;
  }
  return { turn, reply, prior };
}

run('prior_agent_replies (owner rule 2026-12-16)', () => {
  it('is zero for the first reply and counts each real delivered reply once', async () => {
    const c = await conversation();
    const first = await c.turn('Hola');
    expect(await c.prior(first)).toBe(0);
    await c.reply(first, { responseType: 'social_reply' });
    const second = await c.turn('Cuánto cuesta?');
    expect(await c.prior(second)).toBe(1);
    await c.reply(second, { responseType: 'commercial_reply' });
    expect(await c.prior(await c.turn('Y las cuotas?'))).toBe(2);
  });

  it('does not count a technical fallback, policy continuity or an acknowledgement as a reply', async () => {
    const c = await conversation();
    const first = await c.turn('Hola');
    await c.reply(first, { responseType: 'commercial_reply' });
    const second = await c.turn('Cuánto cuesta?');
    await c.reply(second, { responseType: 'technical_fallback', modelName: 'policy:model-unavailable' });
    const third = await c.turn('Hola?');
    await c.reply(third, { responseType: 'commercial_reply', modelName: 'policy:call-operational-continuity' });
    const fourth = await c.turn('Y?');
    await c.reply(fourth, { responseType: 'complaint_ack' });
    // Only the first reply is a real one: the next real reply is therefore the second.
    expect(await c.prior(await c.turn('Cuánto sale?'))).toBe(1);
  });

  it('does not count a reply whose delivery failed', async () => {
    const c = await conversation();
    const first = await c.turn('Hola');
    await c.reply(first, { responseType: 'commercial_reply', delivery: 'dead_letter' });
    expect(await c.prior(await c.turn('Hola?'))).toBe(0);
  });
});
