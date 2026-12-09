import { ChannelIdentityConflictError } from './channel-thread-continuity.service';
import type { VerifiedNormalizedWhatsAppMedia } from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import { resolveDirectWhatsAppTarget, WhatsAppDirectHold, assertLegacyWhatsAppIngressOwnership } from '@/features/messaging/adapters/postgres-whatsapp-direct-ingress';
import type { WhatsAppScope } from '@/features/messaging/ports/whatsapp-route';
import { resolveInboundChannelThread } from './channel-thread-continuity.service';
export { ChannelIdentityConflictError } from './channel-thread-continuity.service';
import { resolveContact, Contact } from './contact.service';
import { getOrCreateOpenConversation } from './conversation.service';
import { registerMessage, getMessageById, Message } from './message.service';
import { randomUUID } from 'node:crypto';
import {
  commitAgentDecision,
  DecisionConflictError,
  DecisionTurnNotFoundError,
} from './decision.service';
import { logger, timedStage } from '@/lib/observability/structured-log';
import { counter } from '@/lib/observability/counters';
import { sql } from '@/lib/db/orchestrator';
import { withSerializableTransaction } from '@/lib/db/transaction';
import { jsonbParam } from '@/lib/db/json';
import { sha256Hex } from '@/lib/idempotency/canonical-json';
import { isExplicitOptOut } from '@/lib/heuristics/opt-out';
import { couldBeContactNameAnswer, extractContactIdentity, extractContactNameAnswer, requestedContactFieldsV1, splitFullName, type CapturedContactIdentity, type ContactNameParts, type RequestedContactFieldV1 } from '@/lib/heuristics/contact-identity';
import { registerSandboxIdentity } from '@/lib/repositories/sandbox-identity.repository';
import { upsertInboundLeadProjection } from './projection.service';
import type { DbClient } from '@/lib/db/types';
import type { DecisionResponseType } from '@/features/orchestration/domain/decision';
import { evaluateTurnPolicy, type TurnPolicyReason } from '@/features/orchestration/domain/turn-policy';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import type { BatchMembership } from '@/features/orchestration/ports/orchestration-store';
import { DEFAULT_BATCH_WINDOW_POLICY } from '@/features/orchestration/domain/batch-window';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { resolveProviderOccurrenceV1 } from '@/lib/heuristics/provider-occurrence';
import { contactProfileValuesV1, ensureAgentOwnedContactProfileV1, isAgentOwnedContactProfileV1, loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { assertPreviewBatchScope, resolveWhatsAppPreviewTarget, WhatsAppPreviewHold } from '@/features/messaging/adapters/postgres-whatsapp-preview';
import { assertMetaTestBatchScope, resolveMetaTestTarget } from '@/features/messaging/adapters/postgres-whatsapp-meta-test-ingress';
import { requireLocalWhatsAppPreviewDatabase } from '@/features/messaging/domain/whatsapp-preview-input';

export class TurnNotFoundError extends Error {
  readonly code = 'TURN_NOT_FOUND';
  constructor(turn_id: string) {
    super(`Turn not found or not inbound: ${turn_id}`);
    this.name = 'TurnNotFoundError';
  }
}

export class TurnAlreadyAnsweredError extends Error {
  readonly code = 'TURN_ALREADY_ANSWERED';
  constructor(turn_id: string) {
    super(`Turn already has a reply: ${turn_id}`);
    this.name = 'TurnAlreadyAnsweredError';
  }
}

export interface AgentReplyResult {
  message: Message;
  summary_regenerated: boolean;
  pending_turns: number;
}

export interface ContactContext {
  id: string;
  status: 'prospecto' | 'cliente' | 'inactivo';
  name: string | null;
  blocked: boolean;
  consent_status: 'allowed' | 'revoked' | 'unknown';
  opted_in_at: string;
  summary: string | null;
  summary_updated_at: string | null;
  summary_version: number;
}

export interface IngestContext {
  status: 'accepted' | 'duplicate' | 'suppressed';
  replayed: boolean;
  trace_id: string;
  turn_id: string;
  conversation_id: string;
  /**
   * The durable window this inbound joined. The caller sleeps until `due_at`
   * and then claims; it never decides on its own that a turn is ready.
   */
  batch: {
    id: string;
    state: 'waiting' | 'claimed' | 'completed' | 'abandoned';
    joined_existing: boolean;
    due_at: string;
    hard_deadline_at: string;
    conversation_seq: number;
    message_count: number;
  };
  policy: {
    may_respond: boolean;
    allowed_response_types: DecisionResponseType[];
    reason: TurnPolicyReason | null;
  };
  contact: ContactContext;
  existing_result: {
    decision_id: string | null;
    outbound_id: string | null;
    delivery_status: string | null;
    next_state: 'completed' | 'waiting_user';
  } | null;
}

export interface InboundEnvelope {
  schema_version: 1;
  source: 'botpress';
  channel: 'emulator' | 'whatsapp' | 'telegram';
  integration_id: string;
  external_message_id: string;
  provider_message_id?: string;
  external_conversation_id: string;
  external_user_id: string;
  phone_e164: string;
  identity_owner?: 'agent_a_v1';
  trace_id: string;
  botpress_conversation_id?: string;
  botpress_user_id?: string;
  message: {
    type: 'text' | 'audio' | 'image' | 'unsupported';
    text: string;
    occurred_at: string;
    reply_to_external_message_id: string | null;
    audio_reference?: {
      provider_file_id: string;
      mime_type: string;
      duration_seconds: number | null;
      transcription_status: 'ok' | 'failed' | 'skipped';
      transcription_provider: string | null;
    } | null;
    metadata?: Record<string, string | number | boolean>;
  };
  /**
   * Sandbox origin marker. When set, the backend uses this as the `provider`
   * for idempotency keys (channel_events / channel_threads UNIQUE) and the
   * anti-real-effects lock (see `sandbox.service.ts`) so a sandbox contact
   * cannot trigger Retell, Stripe, or production WhatsApp / Sheets.
   */
  sandbox_provider?: 'telegram_sandbox' | null;
}

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';
  constructor() {
    super('The external message identity is already bound to another payload');
    this.name = 'IdempotencyConflictError';
  }
}

export class InboundEventUnavailableError extends Error {
  readonly code = 'INBOUND_EVENT_UNAVAILABLE';
  constructor(public readonly retryable: boolean) {
    super(retryable ? 'The inbound event is already being processed' : 'The inbound event is terminal');
    this.name = 'InboundEventUnavailableError';
  }
}

interface InboundCore {
  inbound: Message;
  contact: Contact;
  conversation_id: string;
  replayed: boolean;
  explicit_opt_out: boolean;
  /** Persisted transition evidence: true only for the first effective
   * revocation, never for later repeated opt-out messages. */
  opt_out_ack_eligible: boolean;
  consent_status: 'unknown' | 'granted' | 'revoked';
  batch: BatchMembership;
  /** Identity the customer volunteered in THIS message, already persisted. */
  captured_identity?: {
    name: string | null;
    email: string | null;
    declaredPhone: string | null;
  };
}

function optOutAckEligibleFromMetadata(metadata: unknown): boolean {
  return typeof metadata === 'object'
    && metadata !== null
    && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>).opt_out_ack_eligible === true;
}

async function findExistingInbound(eventId: string, db: DbClient): Promise<InboundCore | null> {
  const rows = await db<Array<Message & Contact & {
    message_id: string;
    conversation_id: string;
    consent_status: 'unknown' | 'granted' | 'revoked' | null;
    batch_id: string;
    batch_state: BatchMembership['state'];
    batch_due_at: Date;
    batch_hard_deadline_at: Date;
    batch_message_count: number;
    conversation_seq: string | number;
  }>>`
    SELECT
      m.id AS message_id,
      m.conversation_id,
      m.contact_id,
      m.direction,
      m.content,
      m.in_reply_to,
      m.metadata,
      m.created_at,
      m.source_event_id,
      m.conversation_seq,
      c.*,
      ccp.consent_status,
      b.id               AS batch_id,
      b.state            AS batch_state,
      b.due_at           AS batch_due_at,
      b.hard_deadline_at AS batch_hard_deadline_at,
      b.message_count    AS batch_message_count
    FROM messages AS m
    JOIN contacts AS c ON c.id = m.contact_id
    JOIN inbound_batches AS b ON b.id = m.batch_id
    LEFT JOIN contact_channel_permissions AS ccp
      ON ccp.contact_id = c.id AND ccp.channel = 'whatsapp'
    WHERE m.source_event_id = ${eventId}::uuid
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    inbound: { ...row, id: row.message_id },
    contact: row,
    conversation_id: row.conversation_id,
    replayed: true,
    explicit_opt_out: isExplicitOptOut(row.content),
    opt_out_ack_eligible: optOutAckEligibleFromMetadata(row.metadata),
    consent_status: row.consent_status ?? 'unknown',
    // A replay must return the window the original message already belongs to,
    // never open a second one.
    batch: {
      batch_id: row.batch_id,
      joined: true,
      state: row.batch_state,
      due_at: row.batch_due_at.toISOString(),
      hard_deadline_at: row.batch_hard_deadline_at.toISOString(),
      conversation_seq: Number(row.conversation_seq),
      message_count: Number(row.batch_message_count),
    },
  };
}

/**
 * Logical channel a transport belongs to.
 *
 * `emulator` keeps mapping to `whatsapp`: it simulates a WhatsApp conversation,
 * and every row already stored under it must keep the same meaning. Only a
 * genuinely different transport gets a channel of its own — without this,
 * every inbound identity is filed as WhatsApp and a Telegram contact can never
 * be reached on Telegram.
 */
function resolveLogicalChannel(envelope: Pick<InboundEnvelope, 'channel'>): 'whatsapp' | 'telegram' {
  return envelope.channel === 'telegram' ? 'telegram' : 'whatsapp';
}

async function captureDeliveredContactIntakeResponse(db: DbClient, input: {
  conversationId: string;
  contact: Contact;
  provider: string;
  integrationId: string;
  text: string;
  occurredAt: string;
  volunteeredIdentity: CapturedContactIdentity;
}): Promise<(ContactNameParts & { name: string | null; requestMessageId: string; capturedFields: readonly RequestedContactFieldV1[] }) | null> {
  if (!couldBeContactNameAnswer(input.text)
    && !Object.values(input.volunteeredIdentity).some(value => value !== null)) return null;
  const rows = await db<Array<{ id: string; content: string; previous: unknown }>>`
    SELECT m.id, m.content, (
      SELECT earlier.metadata->'contact_name_answer_v1'
      FROM messages earlier
      WHERE earlier.conversation_id = m.conversation_id AND earlier.contact_id = m.contact_id
        AND earlier.direction = 'inbound'
        AND jsonb_typeof(earlier.metadata->'contact_name_answer_v1') = 'object'
      ORDER BY earlier.created_at DESC, earlier.id DESC LIMIT 1
    ) AS previous
    FROM messages m
    JOIN outbound_deliveries od ON od.message_id = m.id
      AND od.conversation_id = m.conversation_id AND od.contact_id = m.contact_id
    WHERE m.conversation_id = ${input.conversationId}::uuid AND m.contact_id = ${input.contact.id}::uuid
      AND m.direction = 'outbound' AND od.provider = ${input.provider}
      AND od.integration_id = ${input.integrationId} AND od.destination = ${input.contact.phone}
      AND od.state IN ('submitted', 'delivered') AND NULLIF(btrim(od.provider_message_id), '') IS NOT NULL
      AND COALESCE(od.submitted_at, od.delivered_at) <= ${input.occurredAt}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM messages intervening
        WHERE intervening.conversation_id = m.conversation_id AND intervening.direction = 'inbound'
          AND intervening.created_at > m.created_at
          -- A multi-message answer remains tied to the delivered request only
          -- while every intervening input carries a backend-owned capture receipt.
          AND intervening.metadata->'contact_intake_response_v1'->>'request_message_id'
            IS DISTINCT FROM m.id::text
      )
    ORDER BY COALESCE(od.submitted_at, od.delivered_at) DESC, m.created_at DESC, m.id DESC
    LIMIT 1
  `;
  const request = rows[0];
  if (!request) return null;
  const requested = requestedContactFieldsV1(request.content);
  if (requested.length === 0) return null;
  const canonical = input.contact.name ? splitFullName(input.contact.name) : null;
  // Contextual capture only fills an identity field that is genuinely absent.
  // Once both parts are durable, a bare answer to a repeated request is too
  // ambiguous to replace them. Explicit self-identification/correction still
  // runs first through `extractContactIdentity` in `persistInbound`.
  const stored = request.previous && typeof request.previous === 'object' && !Array.isArray(request.previous)
    ? request.previous as Record<string, unknown> : null;
  const storedParts = {
    firstName: typeof stored?.first_name === 'string' ? stored.first_name : null,
    surname: typeof stored?.surname === 'string' ? stored.surname : null,
  };
  const storedName = [storedParts.firstName, storedParts.surname].filter(Boolean).join(' ');
  const previous = !canonical || storedName === input.contact.name ? storedParts
    : { firstName: canonical.nombre || null, surname: canonical.apellido || null };
  const nameRequestAnswered = stored?.request_message_id === request.id
    && (requested.includes('nombre') && !requested.includes('apellido') && previous.firstName !== null
      || requested.includes('apellido') && !requested.includes('nombre') && previous.surname !== null);
  let captured: (ContactNameParts & { name: string | null }) | null = null;
  if (input.volunteeredIdentity.name !== null) {
    const parts = splitFullName(input.volunteeredIdentity.name);
    const surname = parts.apellido || previous.surname;
    captured = { firstName: parts.nombre || null, surname,
      name: [parts.nombre, surname].filter(Boolean).join(' ') || null };
  } else if (!(canonical?.nombre && canonical.apellido) && !nameRequestAnswered) {
    captured = extractContactNameAnswer(input.text, request.content, previous);
  }
  const capturedFields: RequestedContactFieldV1[] = [];
  if (captured?.firstName && captured.firstName !== previous.firstName && requested.includes('nombre')) capturedFields.push('nombre');
  if (captured?.surname && captured.surname !== previous.surname && requested.includes('apellido')) capturedFields.push('apellido');
  if (captured?.firstName && !captured.surname && capturedFields.length === 0 && requested.includes('nombre')) {
    capturedFields.push('nombre');
  }
  if (input.volunteeredIdentity.email && requested.includes('correo')) capturedFields.push('correo');
  if (input.volunteeredIdentity.declaredPhone && requested.includes('telefono')) capturedFields.push('telefono');
  if (capturedFields.length === 0) return null;
  return { ...(captured ?? { ...previous, name: null }),
    requestMessageId: request.id, capturedFields };
}

type DirectPreviewEnvelope = Omit<InboundEnvelope, 'source' | 'channel'> & {
  source: 'whatsapp_cloud'; channel: 'whatsapp';
};

async function persistInbound(envelope: InboundEnvelope | DirectPreviewEnvelope, preview?: {
  directCaptureAgeMs?: number;
  db: DbClient; contact: Contact; thread_id: string; conversation_id: string;
}): Promise<InboundCore> {
  const receivedAt = new Date().toISOString();
  const occurrence = resolveProviderOccurrenceV1({
    providerOccurredAt: envelope.message.occurred_at,
    receivedAt,
  });
  const channel = resolveLogicalChannel(envelope);
  const { workspaceSlug } = loadBusinessWorkspaceConfig();
  // sandbox_provider (e.g. 'telegram_sandbox') wins over the default derivation so
  // the sandbox lives on its own row in channel_events / channel_threads (their
  // UNIQUE constraints include `provider`) and never collides with production.
  const provider =
    envelope.sandbox_provider ??
    (envelope.channel === 'emulator' ? 'botpress_emulator' : envelope.source);
  const canonicalPayload = {
    schema_version: envelope.schema_version,
    source: envelope.source,
    channel,
    integration_id: envelope.integration_id,
    external_message_id: envelope.external_message_id,
    provider_message_id: envelope.provider_message_id ?? null,
    external_conversation_id: envelope.external_conversation_id,
    external_user_id: envelope.external_user_id,
    phone_e164: envelope.phone_e164,
    message: envelope.message,
  };
  const payloadHash = sha256Hex(canonicalPayload);
  const attributionEntries = Object.entries(envelope.message.metadata ?? {})
    .filter(([key, value]) => key.startsWith('meta_') && typeof value === 'string' && value.trim() !== '')
    .map(([key, value]) => [key.slice(5), String(value).trim()] as const);
  const attribution = attributionEntries.length > 0
    ? Object.fromEntries([...attributionEntries, ['received_at', envelope.message.occurred_at]])
    : null;

  const persist = async (db: DbClient): Promise<InboundCore> => {
    // Per-phase wall-clock inside the transaction. One log line per attempt,
    // no message content: this is how we know WHERE an ingest spent its time
    // (observed range in prod: 0.8s–2.9s for the same work).
    const txnStartedAt = Date.now();
    let phaseMark = txnStartedAt;
    const phases: Record<string, number> = {};
    const mark = (name: string): void => {
      phases[name] = Date.now() - phaseMark;
      phaseMark = Date.now();
    };

    if (!preview && envelope.source === 'botpress' && channel === 'whatsapp') {
      try {
        await assertLegacyWhatsAppIngressOwnership(db, { workspaceSlug, integrationId: envelope.integration_id,
          externalConversationId: envelope.external_conversation_id, rawNumber: envelope.message.metadata?.bot_phone_number_id });
      } catch (error) {
        // Preserve the public ingress conflict contract while keeping the new account fence.
        if (error instanceof WhatsAppDirectHold && error.code === 'LEGACY_ACCOUNT_MISMATCH') throw new ChannelIdentityConflictError();
        throw error;
      }
    }

    const reservations = await db<Array<{
      event_id: string;
      was_created: boolean;
      payload_matches: boolean;
      event_status: string;
    }>>`
      SELECT * FROM reserve_inbound_channel_event(
        ${provider},
        ${envelope.integration_id},
        ${channel},
        ${envelope.external_message_id},
        ${envelope.external_message_id},
        ${envelope.external_conversation_id},
        decode(${payloadHash}, 'hex'),
        ${jsonbParam(db, canonicalPayload)}
      )
    `;
    const reservation = reservations[0];
    if (!reservation?.payload_matches) throw new IdempotencyConflictError();

    const events = await db<Array<{ status: string }>>`
      SELECT status FROM channel_events WHERE id = ${reservation.event_id}::uuid FOR UPDATE
    `;
    const existing = await findExistingInbound(reservation.event_id, db);
    if (existing) {
      if (envelope.identity_owner === 'agent_a_v1' && existing.contact.deleted_at === null) {
        await ensureAgentOwnedContactProfileV1(existing.contact.id, db);
      }
      return existing;
    }
    if (events[0]?.status === 'processing') throw new InboundEventUnavailableError(true);
    if (events[0]?.status === 'processed' || events[0]?.status === 'dead_letter') {
      throw new InboundEventUnavailableError(false);
    }
    mark('reserve');

    const contact = preview?.contact ?? (await resolveContact({
      phone: envelope.phone_e164,
      channel,
      db,
      audit: {
        event_key: `channel-event:${reservation.event_id}:contact`,
        correlation_id: envelope.trace_id,
        source_event_id: reservation.event_id,
      },
    })).contact;
    const [lockedContact] = await db<Array<{ contact_profile_v1: unknown }>>`
      SELECT id, contact_profile_v1 FROM contacts WHERE id = ${contact.id}::uuid FOR UPDATE
    `;
    const identityOwned = envelope.identity_owner === 'agent_a_v1'
      || isAgentOwnedContactProfileV1(lockedContact.contact_profile_v1);
    if (identityOwned && !isAgentOwnedContactProfileV1(lockedContact.contact_profile_v1) && contact.deleted_at === null) {
      await ensureAgentOwnedContactProfileV1(contact.id, db);
    }

    // A channel contact becomes a lead of the configured business workspace
    // at first ingest. Call reservation, commercial state and every later
    // side effect rely on this tenant proof. Payment used to create it much
    // later, so a lead asking for a call before paying failed with
    // CALL_WORKSPACE_UNRESOLVED. Never reactivate an explicitly inactive or
    // archived membership: ON CONFLICT deliberately keeps that lifecycle.
    const workspaceMembership = await db<Array<{ workspace_id: string }>>`
      INSERT INTO workspace_contacts (
        workspace_id, contact_id, lifecycle_status, source_channel
      )
      SELECT id, ${contact.id}::uuid, 'active', ${channel}
      FROM workspaces
      WHERE slug = ${workspaceSlug} AND status = 'active'
      ON CONFLICT (workspace_id, contact_id) DO NOTHING
      RETURNING workspace_id
    `;
    if (workspaceMembership.length === 0) {
      const existingMembership = await db<Array<{ workspace_id: string }>>`
        SELECT membership.workspace_id
        FROM workspace_contacts AS membership
        JOIN workspaces AS workspace ON workspace.id = membership.workspace_id
        WHERE membership.contact_id = ${contact.id}::uuid
          AND workspace.slug = ${workspaceSlug}
          AND workspace.status = 'active'
        LIMIT 1
      `;
      if (existingMembership.length === 0) {
        throw new Error('BUSINESS_WORKSPACE_NOT_FOUND');
      }
    }

    if (attribution !== null) {
      await db`
        UPDATE workspace_contacts
        SET metadata = metadata || jsonb_build_object(
              'attribution',
              COALESCE(metadata -> 'attribution', '{}'::jsonb)
              || jsonb_build_object(
                'first_touch', COALESCE(metadata #> '{attribution,first_touch}', ${jsonbParam(db, attribution)}),
                'last_touch', ${jsonbParam(db, attribution)}
              )
            ),
            updated_at = now()
        WHERE contact_id = ${contact.id}::uuid
          AND workspace_id IN (
            SELECT id FROM workspaces WHERE slug = ${workspaceSlug} AND status = 'active'
          )
      `;
    }

    if (envelope.sandbox_provider === 'telegram_sandbox') {
      await registerSandboxIdentity(db, {
        provider: 'telegram_sandbox',
        externalUserId: envelope.external_user_id,
        contactId: contact.id,
        syntheticPhone: contact.phone,
      });
      // ON CONFLICT makes registration idempotent, but must not silently
      // accept an external user already bound to a different contact.
      const identities = await db<Array<{ contact_id: string }>>`
        SELECT contact_id FROM sandbox_identities
        WHERE provider = 'telegram_sandbox'
          AND external_user_id = ${envelope.external_user_id}
      `;
      if (identities[0]?.contact_id !== contact.id) {
        throw new Error('SANDBOX_IDENTITY_CONFLICT');
      }
    }

    mark('contact');

    let thread: { id: string };
    if (envelope.source === 'whatsapp_cloud') {
      if (!preview) throw new WhatsAppPreviewHold('CANONICAL_WHATSAPP_CHAT_UNRESOLVED');
      thread = { id: preview.thread_id };
    } else {
      thread = await resolveInboundChannelThread({
        db, envelope, contactId: contact.id, provider, channel, workspaceSlug,
        occurredAt: occurrence.occurred_at,
      });
    }

    await db`
      UPDATE channel_events
      SET
        contact_id = ${contact.id}::uuid,
        channel_thread_id = ${thread.id}::uuid,
        status = 'processing',
        attempt_count = attempt_count + 1,
        lease_until = now() + interval '60 seconds',
        leased_by = ${`next:${envelope.trace_id}`}
      WHERE id = ${reservation.event_id}::uuid
    `;
    mark('thread_event');

    const openRows = preview ? [] : await db<Array<{ id: string; channel_thread_id: string | null }>>`
      SELECT id, channel_thread_id
      FROM conversations
      WHERE contact_id = ${contact.id}::uuid AND channel = ${channel} AND status = 'open'
      FOR UPDATE
    `;
    let conversationId: string;
    if (preview) {
      conversationId = preview.conversation_id;
    } else if (openRows[0]?.channel_thread_id === null) {
      const adopted = await db<Array<{ id: string }>>`
        UPDATE conversations
        SET channel_thread_id = ${thread.id}::uuid
        WHERE id = ${openRows[0].id}::uuid
        RETURNING id
      `;
      conversationId = adopted[0].id;
    } else {
      if (openRows[0] && openRows[0].channel_thread_id !== thread.id) {
        await db`
          UPDATE conversations
          SET status = 'closed', last_turn_at = now()
          WHERE id = ${openRows[0].id}::uuid
        `;
      }
      const conversation = await getOrCreateOpenConversation(contact.id, channel, {
        db,
        channel_thread_id: thread.id,
      });
      conversationId = conversation.id;
    }
    mark('conversation');

    // Contextual name capture needs the conversation AND proof that the last
    // request reached this same destination. A pending draft, stale request,
    // model state or request from another channel thread cannot authorize it.
    // Captura determinista y consentida de identidad: el cliente la escribió
    // él mismo en este mensaje ("Soy Bruno Aguilar, bruno@…"). Última
    // declaración gana; un mensaje sin identidad nunca borra la existente.
    // P0 (informe 2026-08-23): el bot afirmaba registrar datos que ninguna
    // pieza persistía — esta es la pieza que los persiste.
    const volunteeredIdentity =
      identityOwned || envelope.message.type === 'unsupported'
        ? { name: null, email: null, declaredPhone: null }
        : extractContactIdentity(envelope.message.text, contact.name);
    const contextual = identityOwned || envelope.message.type === 'unsupported' ? null
      : await captureDeliveredContactIntakeResponse(db, {
        conversationId, contact, provider, integrationId: envelope.integration_id,
        text: envelope.message.text, occurredAt: occurrence.occurred_at,
        volunteeredIdentity,
      });
    const capturedIdentity = { ...volunteeredIdentity, name: contextual?.name ?? volunteeredIdentity.name };
    if (
      capturedIdentity.name !== null
      || capturedIdentity.email !== null
      || capturedIdentity.declaredPhone !== null
    ) {
      // `phone` NO se toca: es la clave de identidad del canal, NOT NULL
      // UNIQUE, y pisarla dejaría al contacto sin poder ser encontrado por su
      // propio canal. El teléfono declarado vive en su propia columna.
      const written = await db<Array<{ name: string | null; email: string | null; declared_phone: string | null }>>`
        UPDATE contacts
        SET
          name = COALESCE(${capturedIdentity.name}, name),
          email = COALESCE(${capturedIdentity.email}, email),
          declared_phone = COALESCE(${capturedIdentity.declaredPhone}, declared_phone),
          updated_at = now()
        WHERE id = ${contact.id}::uuid
          AND (contact_profile_v1 IS NULL OR contact_profile_v1->>'owner' IS DISTINCT FROM 'agent_a_v1')
        RETURNING name, email, declared_phone
      `;
      if (written[0]) Object.assign(contact, written[0]);
    }
    mark('identity');

    // Both branches surface the resulting consent themselves (RETURNING /
    // the function's current_status), so no separate final SELECT is needed.
    const explicitOptOut = isExplicitOptOut(envelope.message.text);
    const priorPermission = explicitOptOut
      ? await db<Array<{ consent_status: 'unknown' | 'granted' | 'revoked' }>>`
          SELECT consent_status
          FROM contact_channel_permissions
          WHERE contact_id = ${contact.id}::uuid AND channel = ${channel}
          FOR UPDATE
        `
      : [];
    const optOutAckEligible = explicitOptOut
      && (priorPermission[0]?.consent_status ?? 'unknown') !== 'revoked';
    let consentStatus: 'unknown' | 'granted' | 'revoked';
    if (explicitOptOut) {
      const consentRows = await db<Array<{ current_status: 'unknown' | 'granted' | 'revoked' | null }>>`
        SELECT * FROM record_contact_permission_event(
          ${`opt-out:${reservation.event_id}`},
          ${contact.id}::uuid,
          ${channel},
          ${'revoked'},
          ${'inbound_explicit_opt_out'},
          ${reservation.event_id}::uuid,
          ${jsonbParam(db, { text: envelope.message.text })},
          ${occurrence.occurred_at}::timestamptz
        )
      `;
      consentStatus = consentRows[0]?.current_status ?? 'unknown';
    } else {
      const permissionRows = await db<Array<{ consent_status: 'unknown' | 'granted' | 'revoked' }>>`
        INSERT INTO contact_channel_permissions (
          contact_id, channel, consent_status, consent_source, reply_window_expires_at
        )
        VALUES (
          ${contact.id}::uuid,
          ${channel},
          'unknown',
          'inbound_message',
          ${occurrence.occurred_at}::timestamptz + interval '24 hours'
        )
        ON CONFLICT (contact_id, channel) DO UPDATE
        SET reply_window_expires_at = GREATEST(
          contact_channel_permissions.reply_window_expires_at,
          EXCLUDED.reply_window_expires_at
        )
        RETURNING consent_status
      `;
      consentStatus = permissionRows[0]?.consent_status ?? 'unknown';
    }
    mark('permissions');

    const { message: inbound } = await registerMessage({
      conversation_id: conversationId,
      direction: 'inbound',
      content: envelope.message.text,
      source_event_id: reservation.event_id,
      metadata: {
        message_type: envelope.message.type,
        external_message_id: envelope.external_message_id,
        provider_message_id: envelope.provider_message_id ?? null,
        provider_occurred_at: occurrence.provider_occurred_at,
        occurred_at: occurrence.occurred_at,
        occurred_at_trusted: occurrence.occurred_at_trusted,
        reply_to_external_message_id: envelope.message.reply_to_external_message_id,
        opt_out_ack_eligible: optOutAckEligible,
        // Backend-owned provenance, never copied from envelope metadata. A
        // surname alone is kept here until a requested first name completes it.
        ...(contextual ? { contact_intake_response_v1: {
          request_message_id: contextual.requestMessageId,
          captured_fields: contextual.capturedFields,
        } } : {}),
        ...(contextual?.capturedFields.some(field => field === 'nombre' || field === 'apellido') ? { contact_name_answer_v1: {
          request_message_id: contextual.requestMessageId,
          first_name: contextual.firstName, surname: contextual.surname,
        } } : {}),
      },
    }, {
      db,
      // Fase 4: la memoria es selectiva. Un mensaje canónico ya no se vectoriza
      // por el hecho de existir; sólo los memory candidates validados entran a
      // la cola de embeddings. Vectorizar todo contradecía la política y además
      // llenaba pgvector de ruido que después degradaba el recall.
      embedding: 'skip',
      audit: {
        event_key: `channel-event:${reservation.event_id}:message`,
        correlation_id: envelope.trace_id,
        source_event_id: reservation.event_id,
      },
    });

    mark('message');

    await db`
      UPDATE channel_events
      SET
        status = 'processed',
        processed_at = now(),
        lease_until = NULL,
        leased_by = NULL,
        last_error_code = NULL,
        last_error_detail = NULL
      WHERE id = ${reservation.event_id}::uuid
    `;

    // Batching commits with the inbound: the message is a durable member of a
    // window before Botpress is ever told to sleep, so a workflow crash during
    // the wait can never lose it.
    const batch = await new PostgresOrchestrationStore(db).openOrJoinBatch({
      conversation_id: conversationId,
      contact_id: contact.id,
      message_id: inbound.id,
      // Meta may already have waited in the inbox behind a sibling. Count that
      // time once, using the same transaction clock as open_or_join_inbound_batch.
      window_ms: Math.max(1, DEFAULT_BATCH_WINDOW_POLICY.windowMs - Math.max(0, preview?.directCaptureAgeMs ?? 0)),
      hard_deadline_ms: DEFAULT_BATCH_WINDOW_POLICY.hardDeadlineMs,
    });

    mark('batch');
    logger.info({
      event: 'ingestion.phases',
      trace_id: envelope.trace_id,
      ...phases,
      txn_ms: Date.now() - txnStartedAt,
    });

    return {
      inbound,
      contact,
      conversation_id: conversationId,
      replayed: !reservation.was_created,
      explicit_opt_out: explicitOptOut,
      opt_out_ack_eligible: optOutAckEligible,
      consent_status: consentStatus,
      batch,
      captured_identity: capturedIdentity,
    };
  };
  return preview ? persist(preview.db) : withSerializableTransaction(persist, { traceId: envelope.trace_id });
}

/** No public HTTP ingress accepts this origin. The pilot only processes signed captures on the dedicated local DB. */
async function ingestLocalWhatsAppCapture(captureId: string, mode: 'preview' | 'meta-test') {
  requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
  const { workspaceSlug } = loadBusinessWorkspaceConfig();
  const businessAccountId = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() ?? '';
  const phoneNumberId = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() ?? '';
  if (!/^[0-9]{1,32}$/u.test(businessAccountId) || !/^[0-9]{1,32}$/u.test(phoneNumberId)) {
    throw new WhatsAppPreviewHold('WHATSAPP_PREVIEW_ACCOUNT_UNCONFIGURED');
  }
  return withSerializableTransaction(async db => {
    const account = { businessAccountId, phoneNumberId };
    const metaTarget = mode === 'meta-test' ? await resolveMetaTestTarget(db, workspaceSlug, captureId, account) : null;
    const target = metaTarget ?? await resolveWhatsAppPreviewTarget(db, workspaceSlug, captureId, account);
    const { capture, normalized } = target;
    const integration = `${capture.business_account_id}:${capture.phone_number_id}`;
    const result = await persistInbound({
      schema_version: 1, source: 'whatsapp_cloud', channel: 'whatsapp', integration_id: integration,
      external_message_id: capture.message_id, provider_message_id: capture.message_id,
      external_conversation_id: `${integration}:${normalized.phone}`, external_user_id: normalized.phone,
      phone_e164: normalized.phone, trace_id: captureId,
      message: { type: 'text', text: normalized.text, occurred_at: capture.occurred_at.toISOString(),
        reply_to_external_message_id: normalized.replyToId, metadata: {
          ...normalized.attribution, bot_phone_number_id: capture.phone_number_id,
        } },
    }, { db, ...target });
    if (result.conversation_id !== target.conversation_id || result.contact.id !== target.contact.id
      || (capture.preview_batch_id !== null && capture.preview_batch_id !== result.batch.batch_id)) {
      throw new WhatsAppPreviewHold('CAPTURE_CONVERSATION_MISMATCH');
    }
    if (!capture.preview_batch_id) await db`UPDATE studyx_private.whatsapp_webhook_inbox
      SET preview_batch_id = ${result.batch.batch_id}::uuid WHERE id = ${captureId}::uuid`;
    // The link, inbound and identity all roll back if any batch member
    // lacks the proof required by this mode.
    if (metaTarget) await assertMetaTestBatchScope(db, result.batch.batch_id, metaTarget);
    else await assertPreviewBatchScope(db, result.batch.batch_id);
    return { batchId: result.batch.batch_id, conversationId: result.conversation_id, turnId: result.inbound.id, phone: normalized.phone };
  }, { traceId: captureId });
}

export async function ingestCapturedWhatsAppPreview(captureId: string) {
  const { batchId, conversationId, turnId } = await ingestLocalWhatsAppCapture(captureId, 'preview');
  return { batchId, conversationId, turnId };
}

/** Internal entry for the direct Meta test number. The caller supplies only the signed capture's ID. */
export async function ingestMetaTestCapture(captureId: string) {
  return ingestLocalWhatsAppCapture(captureId, 'meta-test');
}

/** Same post-commit first-lead projection for every canonical inbound transport. */
async function projectInboundLead(result: Pick<Awaited<ReturnType<typeof persistInbound>>, 'replayed' | 'explicit_opt_out' | 'contact' | 'captured_identity'>, traceId: string, options: { replay?: boolean; strict?: boolean; metaTurnId?: string } = {}): Promise<void> {
  const { replayed, explicit_opt_out, contact, captured_identity } = result;
  // Todo primer contacto es un lead, aun antes de conocer su nombre. Se crea
  // una única fila estable por contact_id y cada mensaje posterior la enriquece
  // con la identidad disponible. Un opt-out se conserva en PostgreSQL para
  // cumplimiento, pero nunca se exporta como oportunidad comercial a Sheets.
  if ((!replayed || options.replay) && !explicit_opt_out) {
    const profile = await timedStage('ingest.profile', { trace_id: traceId }, () => loadContactProfileV1(contact.id));
    const canonical = profile ? contactProfileValuesV1(profile) : null;
    const effectiveName = captured_identity?.name ?? contact.name;
    const { nombre, apellido } = canonical ? { nombre: canonical.nombre ?? undefined, apellido: canonical.apellido ?? undefined } : effectiveName
      ? splitFullName(effectiveName)
      : { nombre: undefined, apellido: undefined };
    await timedStage('ingest.projection_enqueue', { trace_id: traceId }, () => upsertInboundLeadProjection({
      metaTurnId: options.metaTurnId,
      contactId: contact.id,
      phone: canonical?.telefono ?? captured_identity?.declaredPhone ?? contact.declared_phone ?? contact.phone,
      nombre,
      apellido,
      email: canonical ? canonical.correo ?? undefined : captured_identity?.email ?? contact.email ?? undefined,
      traceId: traceId,
    }, { strict: options.strict }));
  }
}

/** Resume the idempotent lead outbox after a crash following canonical capture linking. */
export async function recoverDirectWhatsAppCaptureProjection(captureId: string, scope: WhatsAppScope, expectedRevision: number): Promise<void> {
  const [row] = await sql<Array<Contact & { meta_turn_id: string; content: string; consent_revoked: boolean }>>`
    SELECT contact.*,message.id AS meta_turn_id,message.content,
      EXISTS(SELECT 1 FROM contact_channel_permissions permission WHERE permission.contact_id=contact.id
        AND permission.consent_status='revoked') AS consent_revoked
    FROM studyx_private.whatsapp_webhook_inbox capture
    JOIN studyx_private.whatsapp_routes route ON route.workspace_id=capture.workspace_id
      AND route.waba_id=capture.business_account_id AND route.phone_number_id=capture.phone_number_id
      AND route.owner='meta' AND route.revision=${expectedRevision}
    JOIN messages message ON message.batch_id=capture.direct_batch_id AND message.direction='inbound'
    JOIN channel_events event ON event.id=message.source_event_id AND event.provider='whatsapp_cloud'
      AND event.integration_id=${scope.wabaId + ':' + scope.phoneNumberId} AND event.external_message_id=capture.message_id
    JOIN conversations conversation ON conversation.id=message.conversation_id AND conversation.contact_id=message.contact_id
    JOIN studyx_private.whatsapp_scoped_identities identity ON identity.canonical_thread_id=conversation.channel_thread_id
      AND identity.contact_id=message.contact_id AND identity.workspace_id=capture.workspace_id
      AND identity.waba_id=capture.business_account_id AND identity.phone_number_id=capture.phone_number_id
      AND identity.sender_id=capture.payload#>>'{message,from}'
    JOIN contacts contact ON contact.id=message.contact_id
    WHERE capture.id=${captureId}::uuid AND capture.kind='message' AND capture.workspace_id=${scope.workspaceId}::uuid
      AND capture.business_account_id=${scope.wabaId} AND capture.phone_number_id=${scope.phoneNumberId}`;
  if (!row) throw new Error('WHATSAPP_CAPTURE_PROJECTION_NOT_AUTHORIZED');
  await projectInboundLead({ replayed: true, explicit_opt_out: row.consent_revoked || isExplicitOptOut(row.content),
    contact: row, captured_identity: undefined }, captureId, { replay: true, strict: true, metaTurnId: row.meta_turn_id });
}

/** Internal signed-inbox entry; never accepts caller-supplied contact identity. */
export async function ingestDirectWhatsAppCapture(captureId: string, scope: WhatsAppScope, expectedRevision: number, normalizedMedia?: VerifiedNormalizedWhatsAppMedia) {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') throw new WhatsAppDirectHold('DIRECT_DISABLED');
  const persisted = await withSerializableTransaction(async db => {
    const target = await resolveDirectWhatsAppTarget(db, scope, captureId, expectedRevision, normalizedMedia);
    const { capture, normalized, identity } = target;
    const integration = `${scope.wabaId}:${scope.phoneNumberId}`;
    const result = await persistInbound({ schema_version: 1, source: 'whatsapp_cloud', channel: 'whatsapp',
      integration_id: integration, external_message_id: capture.message_id, provider_message_id: capture.message_id,
      external_conversation_id: identity.senderId, external_user_id: identity.senderId,
      phone_e164: target.contact.phone, trace_id: captureId, identity_owner: 'agent_a_v1',
      message: { type: normalizedMedia?.kind ?? 'text', text: normalized.text, occurred_at: capture.occurred_at.toISOString(),
        reply_to_external_message_id: normalized.replyToId, metadata: { ...normalized.attribution, bot_phone_number_id: scope.phoneNumberId } },
    }, { db, ...target, directCaptureAgeMs: capture.capture_age_ms });
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET direct_batch_id=${result.batch.batch_id}::uuid WHERE id=${captureId}::uuid`;
    return { result, phone: target.contact.phone };
  }, { traceId: captureId });
  await projectInboundLead(persisted.result, captureId, { replay: true, strict: true, metaTurnId: persisted.result.inbound.id });
  return { batchId: persisted.result.batch.batch_id, conversationId: persisted.result.conversation_id,
    turnId: persisted.result.inbound.id, phone: persisted.phone };
}

export async function processInboundMessage(envelope: InboundEnvelope): Promise<IngestContext> {
  const {
    inbound,
    contact,
    conversation_id,
    replayed,
    explicit_opt_out,
    opt_out_ack_eligible,
    consent_status,
    batch,
    captured_identity,
  } = await timedStage('ingest.persist', { trace_id: envelope.trace_id }, () => persistInbound(envelope));

  await projectInboundLead({ contact, replayed, explicit_opt_out, captured_identity }, envelope.trace_id);
  // Fase 3: la ingesta no construye contexto. Recuperación semántica, base de
  // conocimiento y regeneración de resumen son trabajo derivado y se hacen una
  // sola vez, en el claim, por el workflow que realmente es dueño del lote.
  // Hacerlo acá significaba pagar embeddings y una llamada al modelo por CADA
  // mensaje de una ráfaga, en el camino crítico del ACK del canal.
  counter.increment('ingest_processed');

  logger.info({
    event: 'ingestion.processed',
    contact_id: contact.id,
    conversation_id,
    turn_id: inbound.id,
    batch_id: batch.batch_id,
    batch_message_count: batch.message_count,
    trace_id: envelope.trace_id,
  });

  const policy = evaluateTurnPolicy({
    contact_status: contact.status,
    lifecycle_status: contact.lifecycle_status,
    deleted_at: contact.deleted_at,
    consent_status,
    explicit_opt_out: explicit_opt_out && opt_out_ack_eligible,
    unsupported_message: envelope.message.type === 'unsupported',
  });

  // A brand-new inbound cannot already have a decision. Neither can a replay
  // whose original batch is still waiting: that replay is Botpress' recovery
  // path toward the claim, so making it perform an unrelated decision read can
  // strand an otherwise healthy durable batch before the claim is retried.
  //
  // Once ownership was claimed, a decision may already exist even before a
  // caller has finalized the batch row. Replays in that state must recover
  // the decision/delivery fence; only a still-waiting batch is guaranteed to
  // have no committed result and must remain on the short path to /claim.
  const shouldLoadExistingDecision = replayed && batch.state !== 'waiting';
  const decisions = shouldLoadExistingDecision ? await timedStage(
    'ingest.replay_lookup',
    { trace_id: envelope.trace_id },
    () => sql<Array<{
    decision_id: string;
    outbound_id: string | null;
    state: string | null;
    next_state: 'completed' | 'waiting_user';
    }>>`
    SELECT
      ad.id AS decision_id,
      ad.outbound_message_id AS outbound_id,
      CASE
        WHEN part_delivery.part_count > 0 AND part_delivery.has_failed THEN 'failed_retryable'
        WHEN part_delivery.part_count > 0 AND part_delivery.all_submitted THEN 'submitted'
        WHEN part_delivery.part_count > 0 THEN 'pending'
        ELSE od.state
      END AS state,
      ad.next_state
    FROM agent_decisions AS ad
    LEFT JOIN outbound_deliveries AS od ON od.message_id = ad.outbound_message_id
    LEFT JOIN LATERAL (
      SELECT
        count(*)::integer AS part_count,
        bool_or(delivery.state IN ('failed_retryable', 'dead_letter', 'cancelled')) AS has_failed,
        bool_and(delivery.state IN ('submitted', 'delivered')) AS all_submitted
      FROM agent_decision_outbound_parts AS part
      JOIN outbound_deliveries AS delivery ON delivery.message_id = part.message_id
      WHERE part.decision_id = ad.id
    ) AS part_delivery ON true
    WHERE ad.turn_id = ${inbound.id}::uuid
    LIMIT 1
    `,
  ) : [];
  const existingDecision = decisions[0];
  const deliveryStatus = existingDecision?.state === 'submitted' || existingDecision?.state === 'delivered'
    ? 'submitted_to_botpress'
    : existingDecision?.state === 'failed_retryable' || existingDecision?.state === 'dead_letter'
      ? 'failed'
      : existingDecision?.state ?? null;

  return {
    status: !policy.may_respond ? 'suppressed' : replayed ? 'duplicate' : 'accepted',
    replayed,
    trace_id: envelope.trace_id,
    turn_id: inbound.id,
    conversation_id,
    batch: {
      id: batch.batch_id,
      state: batch.state,
      joined_existing: batch.joined,
      due_at: batch.due_at,
      hard_deadline_at: batch.hard_deadline_at,
      conversation_seq: batch.conversation_seq,
      message_count: batch.message_count,
    },
    policy: {
      may_respond: policy.may_respond,
      allowed_response_types: policy.allowed_response_types,
      reason: policy.reason,
    },
    contact: {
      id: contact.id,
      status: contact.status,
      name: contact.name,
      // C1 / Edge case opt-out: señal explícita para que el agente NO continúe la
      // conversación comercial cuando el contacto está inactivo/bloqueado.
      blocked: policy.blocked,
      consent_status: consent_status === 'granted' ? 'allowed' : consent_status,
      opted_in_at: contact.opted_in_at,
      summary: contact.summary,
      summary_updated_at: contact.summary_updated_at,
      summary_version: contact.summary_version,
    },
    existing_result: existingDecision ? {
      decision_id: existingDecision.decision_id,
      outbound_id: existingDecision.outbound_id,
      delivery_status: deliveryStatus,
      next_state: existingDecision.next_state,
    } : null,
  };
}

export async function registerAgentReply(params: {
  turn_id: string;
  content: string;
  trace_id?: string;
}): Promise<AgentReplyResult> {
  const { turn_id, content, trace_id = randomUUID() } = params;
  try {
    const decision = await commitAgentDecision({
      turn_id,
      trace_id,
      decision: {
        schema_version: 2,
        intent: 'commercial',
        kind: 'reply',
        response: content,
        response_type: 'commercial_reply',
        business_action: null,
        memory_candidates: [],
        missing_information: [],
        next_state: 'completed',
        reason_code: 'LEGACY_REPLY_ADAPTER',
        confidence: 1,
      },
      model: {
        provider: 'botpress',
        model: 'legacy-reply-adapter',
        prompt_version: 'legacy-v2',
      },
    });
    if (!decision.outbound) throw new TurnAlreadyAnsweredError(turn_id);
    const outbound = await getMessageById(decision.outbound.id);
    const pending = await sql<Array<{ pending_turns: number }>>`
      SELECT pending_turns FROM contacts WHERE id = ${outbound.contact_id}::uuid
    `;
    counter.increment('replies_registered');
    return {
      message: outbound,
      summary_regenerated: false,
      pending_turns: pending[0]?.pending_turns ?? 0,
    };
  } catch (error) {
    if (error instanceof DecisionTurnNotFoundError) throw new TurnNotFoundError(turn_id);
    if (error instanceof DecisionConflictError) throw new TurnAlreadyAnsweredError(turn_id);
    throw error;
  }
}
