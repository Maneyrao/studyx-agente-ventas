import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { ContactProfileApplyInputV1 } from '@/lib/repositories/contact-profile.repository';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { registerMessage } from '@/lib/services/message.service';

/** Explicit delivered question + subsequent customer answer for storage tests
 * whose subject is ordering/versioning after an authorized correction. */
export async function withDeliveredReconfirmationV1(db: postgres.Sql, request: ContactProfileApplyInputV1) {
  const [transport] = await db<Array<{ payload: InboundEnvelope; provider: string; conversation_id: string; contact_id: string }>>`
    SELECT e.payload, e.provider, m.conversation_id, m.contact_id FROM messages current
    JOIN messages m ON m.conversation_id = current.conversation_id
    JOIN channel_events e ON e.id = m.source_event_id
    WHERE current.id = ${request.turn_id}::uuid AND m.direction = 'inbound'
    ORDER BY m.created_at DESC LIMIT 1
  `;
  const { message } = await registerMessage({ conversation_id: transport.conversation_id,
    direction: 'outbound', content: `Confirmas reemplazarlo por ${request.updates.map(u => u.value).join(', ')}?`,
    in_reply_to: request.turn_id }, { db, embedding: 'skip' });
  await db`INSERT INTO outbound_deliveries (message_id, conversation_id, contact_id, provider, integration_id,
    channel, destination, idempotency_key, state, provider_message_id, submitted_at)
    VALUES (${message.id}::uuid, ${transport.conversation_id}::uuid, ${transport.contact_id}::uuid,
      ${transport.provider}, ${transport.payload.integration_id},
      'whatsapp', ${transport.payload.phone_e164}, ${randomUUID()}, 'submitted', ${randomUUID()}, now())`;
  const answer = await processInboundMessage({ ...transport.payload, sandbox_provider: transport.provider === 'telegram_sandbox' ? 'telegram_sandbox' : null, identity_owner: 'agent_a_v1', external_message_id: randomUUID(), trace_id: randomUUID(),
    message: { ...transport.payload.message, text: 'Sí, confirmo ese cambio', type: 'text', occurred_at: new Date().toISOString() } });
  if (answer.conversation_id !== transport.conversation_id) throw new Error('RECONFIRMATION_FIXTURE_CONVERSATION_MISMATCH');
  const token = randomUUID();
  await db`UPDATE inbound_batches SET state = 'claimed', claim_token = ${token}::uuid,
    representative_turn_id = ${answer.turn_id}::uuid, claimed_by = 'vitest-reconfirmation',
    claimed_at = now(), lease_until = now() + interval '5 minutes' WHERE id = ${answer.batch.id}::uuid`;
  return { ...request, turn_id: answer.turn_id, batch_id: answer.batch.id, claim_token: token };
}
