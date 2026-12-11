import { randomUUID } from 'node:crypto';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { hashCallContext } from '@/features/calls/domain/call-context';
import type { CallStatus } from '@/features/calls/domain/call-state';
import type { CallResult } from '@/lib/contracts/call-event';
import { sql } from '@/lib/db/orchestrator';

function envelope(text: string): InboundEnvelope {
  const identity = randomUUID();
  return {
    schema_version: 1,
    source: 'botpress',
    channel: 'whatsapp',
    integration_id: 'vitest-post-call-followup',
    external_message_id: `message-${identity}`,
    external_conversation_id: `conversation-${identity}`,
    external_user_id: `user-${identity}`,
    phone_e164: `+549${Math.floor(100_000_000 + Math.random() * 899_999_999)}`,
    trace_id: randomUUID(),
    message: {
      type: 'text',
      text,
      occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null,
      audio_reference: null,
      metadata: {},
    },
    sandbox_provider: null,
  } as InboundEnvelope;
}

/**
 * Creates a real WhatsApp contact/conversation (via the same ingestion path
 * production uses, so `conversations.channel_thread_id` is genuinely
 * resolved) and a `call_sessions` row already in a terminal state, aged past
 * the cron's grace window.
 */
export async function seedTerminalCall(overrides: {
  status: CallStatus;
  result?: CallResult | null;
  analysis_status?: 'pending' | 'completed' | 'failed';
  ageMinutes?: number;
  provider?: 'telegram_sandbox' | 'retell';
}) {
  const context = await processInboundMessage(envelope('dale, llamame'));
  const workspaces = await sql<Array<{ id: string }>>`
    INSERT INTO workspaces (slug, display_name, environment, status)
    VALUES (${`post-call-${randomUUID()}`}, 'Post-call test', 'sandbox', 'active')
    RETURNING id
  `;
  await sql`
    INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status)
    VALUES (${workspaces[0].id}::uuid, ${context.contact.id}::uuid, 'active')
  `;
  await sql`
    INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
    VALUES (${workspaces[0].id}::uuid, ${context.conversation_id}::uuid, ${context.contact.id}::uuid)
  `;
  const callId = randomUUID();
  const providerCallId = `retell-${callId}`;
  const callContext = {
    call_id: callId,
    nombre_lead: '',
    curso_interes: 'Python',
    pais: '',
    email_lead: '',
    resumen_whatsapp: 'Llamada preautorizada.',
    prompt_version: 'agent-b-v1',
  };
  const ageMinutes = overrides.ageMinutes ?? 10;

  await sql`
    INSERT INTO call_sessions (
      id, source_turn_id, contact_id, conversation_id, provider, provider_call_id, request_idempotency_key,
      status, result, analysis_status, consent_source_message_id, workspace_id, context_snapshot, context_hash,
      prompt_version, requested_at, completed_at, updated_at
    ) VALUES (
      ${callId}::uuid, ${context.turn_id}::uuid, ${context.contact.id}::uuid, ${context.conversation_id}::uuid,
      ${overrides.provider ?? 'telegram_sandbox'}, ${overrides.provider === 'retell' ? providerCallId : null}, ${`voice-call:${callId}`}, ${overrides.status},
      ${overrides.result ?? null}, ${overrides.analysis_status ?? 'completed'},
      ${context.turn_id}::uuid, ${workspaces[0].id}::uuid, ${sql.json(callContext)}, decode(${hashCallContext(callContext)}, 'hex'),
      'agent-b-v1',
      now() - make_interval(mins => ${ageMinutes}),
      now() - make_interval(mins => ${ageMinutes}),
      now() - make_interval(mins => ${ageMinutes})
    )
  `;

  return {
    callId,
    contactId: context.contact.id,
    conversationId: context.conversation_id,
    providerCallId,
    workspaceId: workspaces[0].id,
  };
}
