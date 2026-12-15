import { withDeliveredReconfirmationV1 } from './contact-profile-reconfirmation';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { registerMessage } from '@/lib/services/message.service';
import type { ContactProfileFieldV1 } from '@/shared/conversation/contact-profile-contract';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import {
  applyContactProfileUpdatesV1,
  loadContactProfileV1,
} from '@/lib/repositories/contact-profile.repository';
import {
  processInboundMessage, ingestDirectWhatsAppCapture,
  type InboundEnvelope,
} from '@/lib/services/ingestion.service';

interface SeedWrittenCallIntakeInput {
  readonly phone: string;
  readonly keep_existing_conversation?: boolean;
  readonly close_evidence_conversation?: boolean;
  readonly nombre?: string;
  readonly apellido?: string;
  readonly correo?: string;
  readonly telefono?: string;
  readonly integration_id?: string;
  readonly external_conversation_id?: string;
  readonly external_user_id?: string;
}

/**
 * Persists call intake through the same trust boundary used in production:
 * a real inbound WhatsApp text, an owned batch, and Agent A's profile writer.
 * Tests that reserve a call must use this instead of backfilling contact
 * columns, because a legacy/voice email is intentionally insufficient.
 */
export async function seedWrittenCallIntakeV1(
  input: SeedWrittenCallIntakeInput,
  db: postgres.Sql,
) {
  const suffix = randomUUID();
  const nombre = input.nombre ?? 'Ana';
  const apellido = input.apellido ?? 'Pérez';
  const correo = input.correo ?? `ana.${suffix}@example.test`;
  const text = [
    `Mi nombre es ${nombre}. Mi apellido es ${apellido}. Mi correo es ${correo}`,
    input.telefono ? `Mi teléfono es ${input.telefono}` : null,
  ].filter(Boolean).join('. ');
  const [existing] = input.keep_existing_conversation ? await db<Array<{
    id: string; provider: string | null; payload: InboundEnvelope | null;
    workspace_id: string | null; workspace_slug: string | null; waba_id: string | null;
    phone_number_id: string | null; sender_id: string | null; revision: number | null;
  }>>`
    SELECT conversation.id,thread.provider,prior.payload,identity.workspace_id,workspace.slug AS workspace_slug,
      identity.waba_id,identity.phone_number_id,identity.sender_id,route.revision
    FROM contacts contact JOIN conversations conversation ON conversation.contact_id=contact.id
      AND conversation.channel='whatsapp' AND conversation.status='open'
    LEFT JOIN channel_threads thread ON thread.id=conversation.channel_thread_id
    LEFT JOIN LATERAL (SELECT event.payload FROM messages message JOIN channel_events event ON event.id=message.source_event_id
      WHERE message.conversation_id=conversation.id AND message.direction='inbound' ORDER BY message.created_at DESC LIMIT 1) prior ON true
    LEFT JOIN studyx_private.whatsapp_scoped_identities identity ON identity.canonical_thread_id=thread.id AND identity.contact_id=contact.id
    LEFT JOIN workspaces workspace ON workspace.id=identity.workspace_id
    LEFT JOIN studyx_private.whatsapp_routes route ON route.workspace_id=identity.workspace_id AND route.waba_id=identity.waba_id AND route.phone_number_id=identity.phone_number_id
    WHERE contact.phone=${input.phone}` : [];

  async function ingestText(content: string) {
    if (existing?.provider === 'whatsapp_cloud') {
      if (!existing.workspace_id || !existing.workspace_slug || !existing.waba_id || !existing.phone_number_id || !existing.sender_id || !existing.revision)
        throw new Error('CALL_INTAKE_EXISTING_META_SCOPE_MISSING');
      const messageId = `wamid.call-intake.${randomUUID()}`;
      const scope = { workspaceId: existing.workspace_id, wabaId: existing.waba_id, phoneNumberId: existing.phone_number_id };
      await captureWhatsAppWebhookBatch(existing.workspace_slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
        { kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
          payload: { message: { id: messageId, from: existing.sender_id, type: 'text', text: { body: content } } } },
      ], db);
      const [capture] = await db<Array<{ id: string }>>`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
      const result = await ingestDirectWhatsAppCapture(capture.id, scope, Number(existing.revision));
      const [contact] = await db<Array<{ id: string }>>`SELECT contact_id AS id FROM conversations WHERE id=${result.conversationId}::uuid`;
      return { contact, conversation_id: result.conversationId, turn_id: result.turnId, batch: { id: result.batchId } };
    }
    const fallback = {
    schema_version: 1,
    source: 'botpress',
    channel: 'whatsapp',
    integration_id: input.integration_id ?? 'vitest-call-intake',
    external_message_id: `call-intake-message-${suffix}`,
    provider_message_id: `call-intake-provider-${suffix}`,
    external_conversation_id: input.external_conversation_id ?? `call-intake-conversation-${suffix}`,
    external_user_id: input.external_user_id ?? `call-intake-user-${suffix}`,
    phone_e164: input.phone,
    trace_id: randomUUID(),
    identity_owner: 'agent_a_v1',
    message: {
      type: 'text',
      text,
      occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null,
      audio_reference: null,
      metadata: {},
    },
    sandbox_provider: null,
  };
    const envelope = existing?.payload ? { ...existing.payload, identity_owner: 'agent_a_v1' as const,
      external_message_id: `call-intake-message-${randomUUID()}`, provider_message_id: `call-intake-provider-${randomUUID()}`,
      trace_id: randomUUID(), message: { ...existing.payload.message, type: 'text' as const, text: content, occurred_at: new Date().toISOString() } } : fallback;
    return processInboundMessage({ ...envelope, message: { ...envelope.message, text: content } } as InboundEnvelope);
  }
  const inbound = await ingestText(text);
  if (existing && inbound.conversation_id !== existing.id) throw new Error('CALL_INTAKE_EXISTING_CONVERSATION_CHANGED');

  await db`UPDATE inbound_batches SET due_at = now() - interval '1 second'
    WHERE id = ${inbound.batch.id}::uuid`;
  const [claim] = await db<Array<{ outcome: string; claim_token: string }>>`
    SELECT outcome, claim_token
    FROM claim_inbound_batch(${inbound.batch.id}::uuid, ${`call-intake-fixture-${suffix}`}, 120000)
  `;
  if (claim?.outcome !== 'claimed') throw new Error('CALL_INTAKE_FIXTURE_CLAIM_FAILED');

  const before = await loadContactProfileV1(inbound.contact.id, db);
  if (!before) throw new Error('CALL_INTAKE_FIXTURE_PROFILE_MISSING');
  const operationFor = (field: ContactProfileFieldV1, value: string) =>
    before.fields[field].value !== null && before.fields[field].value !== value ? 'correct' as const : 'set' as const;
  const request = {
    turn_id: inbound.turn_id,
    batch_id: inbound.batch.id,
    claim_token: claim.claim_token,
    expected_version: before.version,
    updates: [
      { field: 'nombre' as const, value: nombre, operation: operationFor('nombre', nombre),
        source_message_id: inbound.turn_id, source_quote: nombre },
      { field: 'apellido' as const, value: apellido, operation: operationFor('apellido', apellido),
        source_message_id: inbound.turn_id, source_quote: apellido },
      { field: 'correo' as const, value: correo, operation: operationFor('correo', correo),
        source_message_id: inbound.turn_id, source_quote: correo },
      ...(input.telefono ? [{ field: 'telefono' as const, value: input.telefono,
        operation: operationFor('telefono', input.telefono), source_message_id: inbound.turn_id,
        source_quote: input.telefono }] : []),
    ],
  };
  const firstReceipt = await withSerializableTransactionOn(db, tx => applyContactProfileUpdatesV1(tx, request));
  await db`SELECT * FROM complete_inbound_batch(
    ${inbound.batch.id}::uuid,
    ${claim.claim_token}::uuid
  )`;

  const corrections = firstReceipt.rejections.filter(rejection => rejection.code === 'RECONFIRMATION_REQUIRED');
  const unexpected = firstReceipt.rejections.filter(rejection => rejection.code !== 'RECONFIRMATION_REQUIRED');
  if (unexpected.length) throw new Error(`CALL_INTAKE_FIXTURE_REJECTED:${unexpected.map(r => r.code).join(',')}`);
  if (corrections.length) {
    const profile = await loadContactProfileV1(inbound.contact.id, db);
    const correctionRequest = { ...request, expected_version: profile!.version,
      updates: request.updates.filter(update => corrections.some(rejection => rejection.field === update.field)) };
    let reconfirmed;
    if (existing?.provider === 'whatsapp_cloud') {
      const { message } = await registerMessage({ conversation_id: inbound.conversation_id, direction: 'outbound',
        content: `Confirmas reemplazarlo por ${correctionRequest.updates.map(update => update.value).join(', ')}?`,
        in_reply_to: inbound.turn_id }, { db, embedding: 'skip' });
      await db`INSERT INTO outbound_deliveries(message_id,conversation_id,contact_id,provider,integration_id,channel,destination,
        idempotency_key,state,provider_message_id,submitted_at) VALUES(${message.id}::uuid,${inbound.conversation_id}::uuid,
        ${inbound.contact.id}::uuid,'whatsapp_cloud',${existing.waba_id + ':' + existing.phone_number_id},'whatsapp',${input.phone},
        ${randomUUID()},'submitted',${randomUUID()},clock_timestamp())`;
      const answer = await ingestText('Sí, confirmo ese cambio');
      await db`UPDATE inbound_batches SET due_at=now()-interval '1 second' WHERE id=${answer.batch.id}::uuid`;
      const [owned] = await db<Array<{ outcome: string; claim_token: string }>>`SELECT outcome,claim_token FROM claim_inbound_batch(${answer.batch.id}::uuid,${randomUUID()},120000)`;
      if (owned?.outcome !== 'claimed') throw new Error('CALL_INTAKE_RECONFIRMATION_CLAIM_FAILED');
      reconfirmed = { ...correctionRequest, turn_id: answer.turn_id, batch_id: answer.batch.id, claim_token: owned.claim_token };
    } else reconfirmed = await withDeliveredReconfirmationV1(db, correctionRequest);
    const receipt = await withSerializableTransactionOn(db, tx => applyContactProfileUpdatesV1(tx, reconfirmed));
    if (receipt.rejections.length) throw new Error(`CALL_INTAKE_RECONFIRMATION_REJECTED:${receipt.rejections.map(r => r.code).join(',')}`);
    await db`SELECT * FROM complete_inbound_batch(${reconfirmed.batch_id}::uuid, ${reconfirmed.claim_token}::uuid)`;
  }

  if ((input.close_evidence_conversation || input.keep_existing_conversation) && !existing)
    await db`UPDATE conversations SET status='closed' WHERE id=${inbound.conversation_id}::uuid`;

  return { ...inbound, nombre, apellido, correo, telefono: input.telefono ?? input.phone };
}
