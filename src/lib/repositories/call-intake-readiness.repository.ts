import { contactChannelPhone7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import {
  evaluateCallIntakeReadinessV1,
  evaluatePaymentContactRequirementsV1,
  type CallIntakeEvidenceV1,
  type PaymentContactRequirementV1,
  type CallIntakeReadinessV1,
} from '@/features/calls/domain/call-intake-readiness';
import type { ContactIntakeV1 } from '@/features/conversation/domain/conversation-planner';
import { sql as orchestratorSql } from '@/lib/db/orchestrator';
import { isCallablePhoneE164V1 } from '@/lib/heuristics/contact-identity';
import type { DbClient } from '@/lib/db/types';
import { loadContactIntakeV1 } from './contact-intake.repository';
import {
  ensureAgentOwnedContactProfileV1,
  livePendingCorrectionsV1,
  loadContactProfileV1,
  type StoredContactProfileV1,
} from './contact-profile.repository';

function intakeFromProfile(profile: StoredContactProfileV1): ContactIntakeV1 {
  return {
    nombre: profile.fields.nombre.value,
    apellido: profile.fields.apellido.value,
    correo: profile.fields.correo.value,
    telefono: profile.fields.telefono.value,
  };
}

async function loadEmailEvidenceV1(
  contactId: string,
  sourceMessageId: string | null,
  db: DbClient,
): Promise<CallIntakeEvidenceV1 | null> {
  if (!sourceMessageId) return null;
  const [row] = await db<Array<CallIntakeEvidenceV1>>`
    SELECT message.direction,
      COALESCE(message.metadata->>'message_type', 'text') AS message_type,
      conversation.channel,
      (event.id IS NOT NULL
        AND NULLIF(btrim(event.external_message_id), '') IS NOT NULL
        AND NULLIF(btrim(event.payload->>'provider_message_id'), '') IS NOT NULL
        AND message.metadata->>'provider_message_id' = event.payload->>'provider_message_id'
        AND COALESCE(message.metadata->>'origin', '') <> 'synthetic'
        AND NOT (COALESCE(message.metadata, '{}'::jsonb) ? 'system')) AS ingested
    FROM messages AS message
    JOIN conversations AS conversation ON conversation.id = message.conversation_id
    LEFT JOIN channel_events AS event ON event.id = message.source_event_id
      AND event.event_kind = 'inbound_message' AND event.direction IS DISTINCT FROM 'outbound'
    WHERE message.id = ${sourceMessageId}::uuid
      AND message.contact_id = ${contactId}::uuid
    LIMIT 1
  `;
  return row ?? null;
}

/**
 * Resolves the call intake and its evidence from one durable profile. With
 * `forUpdate`, the caller must own a transaction and the contact row stays
 * locked through the subsequent call reservation.
 */
export async function loadCallIntakeReadinessV1(
  contactId: string,
  conversationId: string,
  db: DbClient = orchestratorSql,
  options: { readonly forUpdate?: boolean } = {},
): Promise<CallIntakeReadinessV1> {
  const profile = options.forUpdate
    ? await ensureAgentOwnedContactProfileV1(contactId, db)
    : await loadContactProfileV1(contactId, db);

  if (!profile) {
    return {
      status: 'unknown',
      intake: { nombre: null, apellido: null, correo: null, telefono: null },
      requirements: [],
    };
  }

  // The conversation is part of the authorization boundary even though the
  // email proof may come from an earlier WhatsApp conversation for this same
  // contact. A mismatched contact/conversation pair can never become ready.
  const [conversation] = await db<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM messages
      WHERE conversation_id = ${conversationId}::uuid
        AND contact_id = ${contactId}::uuid
    ) AS exists
  `;
  if (!conversation?.exists) {
    return { status: 'unknown', intake: intakeFromProfile(profile), requirements: [] };
  }

  // A phone never set (or whose correction was rejected) defaults to the
  // verified WhatsApp sender number. A phone the customer retracted does not:
  // withdrawing it must not silently revert to a number they dropped.
  let intake = intakeFromProfile(profile);
  if (!isCallablePhoneE164V1(intake.telefono) && profile.fields.telefono.status !== 'retracted') {
    const [contact] = await db<Array<{ phone: string | null }>>`
      SELECT phone FROM contacts WHERE id = ${contactId}::uuid AND deleted_at IS NULL LIMIT 1
    `;
    const verified = contact?.phone ? contactChannelPhone7602(contactId, contact.phone) : null;
    intake = { ...intake, telefono: isCallablePhoneE164V1(verified) ? verified : null };
  }
  return evaluateCallIntakeReadinessV1({
    intake,
    email_evidence: await loadEmailEvidenceV1(
      contactId,
      profile.fields.correo.source_message_id,
      db,
    ),
    pending_fields: (await livePendingCorrectionsV1(db, contactId, profile)).map(({ field }) => field),
  });
}

/**
 * Payment-link requirements read straight from the durable profile (no
 * conversation fence): the final reservation, the integrity check and the voice
 * link all call this. Empty means nombre, apellido and a customer-WRITTEN
 * WhatsApp email are on file. Contacts without an agent-owned profile never
 * have written proof, so a stored email still has to be written once.
 */
export async function loadPaymentContactRequirementsV1(
  contactId: string,
  db: DbClient = orchestratorSql,
): Promise<PaymentContactRequirementV1[]> {
  const profile = await loadContactProfileV1(contactId, db);
  const intake = profile ? intakeFromProfile(profile) : await loadContactIntakeV1(contactId, db);
  return evaluatePaymentContactRequirementsV1({
    intake,
    email_evidence: profile
      ? await loadEmailEvidenceV1(contactId, profile.fields.correo.source_message_id, db)
      : null,
    pending_fields: profile
      ? (await livePendingCorrectionsV1(db, contactId, profile)).map(({ field }) => field)
      : [],
  });
}
