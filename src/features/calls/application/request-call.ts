import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { isolated7602, tester7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { loadOpenSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';
import type { ContactIntakeV1 } from '@/features/conversation/domain/conversation-planner';
import { createHash, randomUUID } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { jsonbParam } from '@/lib/db/json';
import { CallEventSchema } from '@/lib/contracts/call-event';
import { evaluateAuthorizedVoiceConsent, evaluateVoiceConsent } from '../domain/call-consent';
import { consumeCallAppointment, findLiveCallAppointment } from '../adapters/postgres-call-appointments';
import { isLiveAppointmentAcceptance } from '../domain/call-appointments';
import {
  hashCallContext,
  inferCallCountryFromPhoneE164,
  parseCallContext,
} from '../domain/call-context';
import { splitFullName } from '@/lib/heuristics/contact-identity';
import { CALL_START_TIMEOUT_SECONDS } from '../domain/call-timeouts';
import { callIntakeRejectionReasonV1 } from '../domain/call-intake-readiness';
import {
  CALL_DESTINATION_E164_PATTERN,
  callDestinationQuoteContainsPhoneV1,
  callDestinationWithinVerifiedCountryV1,
  completeInternationalPhonesV1,
  type CallDestinationV1,
} from '@/shared/conversation/call-destination';

/**
 * Reserves exactly one call from a validated Decision v4 with
 * `request_call_now`, inside the SAME transaction that persists the
 * decision. Identity, phone and consent are derived here — never taken from
 * the model — and nothing in this module performs a network call: the
 * provider is contacted only after the canonical commit, through the
 * existing dispatch endpoint keyed by `call_id`.
 *
 * Idempotency and exclusivity ride on the ledger's own constraints:
 * one session per source turn (`call_sessions_source_turn_uq`) and one
 * active call per contact (`call_sessions_one_active_per_contact_uq`).
 */

const E164 = /^\+[1-9]\d{6,14}$/;

export { inferCallCountryFromPhoneE164 } from '../domain/call-context';

const ACTIVE_CALL_STATUSES = [
  'requested',
  'dispatching',
  'provider_accepted',
  'dispatch_ambiguous',
  'in_progress',
] as const;

type LeadMemoryHandoffRow = {
  readonly memory_type: string;
  readonly memory_key: string;
  readonly value_normalized: string;
};

const MEMORY_LABELS: Readonly<Record<string, string>> = {
  study_goal: 'Objetivo',
  study_context: 'Contexto',
  preference: 'Preferencia',
  constraint: 'Restricción',
  objection: 'Objeción',
  timeline: 'Momento',
  contact_preference: 'Preferencia de contacto',
};

export function buildLeadMemoryHandoff(rows: readonly LeadMemoryHandoffRow[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const row of rows) {
    const key = `${row.memory_type}\u0000${row.memory_key}\u0000${row.value_normalized}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = MEMORY_LABELS[row.memory_type] ?? 'Dato relevante';
    const qualifier = row.memory_type === 'study_goal' || !row.memory_key
      ? ''
      : ` (${row.memory_key})`;
    const line = `- ${label}${qualifier}: ${row.value_normalized}`;
    const candidate = [...lines, line].join('\n');
    if (candidate.length > 1_500) break;
    lines.push(line);
  }
  return lines.join('\n');
}

export class CallRequestRejectedError extends Error {
  constructor(readonly reason: string) {
    super(`Call request rejected: ${reason}`);
    this.name = 'CallRequestRejectedError';
  }
}

export interface ReserveCallInput {
  /** Internal only: the locked route and fresh Meta receipt verified in this transaction. */
  verified_inbound_workspace_id?: string;
  turn_id: string;
  trace_id: string;
  decision_id: string;
  contact_id: string;
  conversation_id: string;
  contact_name: string | null;
  contact_email?: string | null;
  contact_intake?: ContactIntakeV1;
  /** Durable contact summary produced from prior conversation turns. */
  persisted_summary?: string | null;
  phone: string | null;
  /**
   * Every inbound message of the batch being decided, oldest first (a single
   * message when the turn was not batched). Consent is derived over the whole
   * burst; the decisive message becomes consent_source_message_id.
   */
  consent_messages: ReadonlyArray<{ id: string; content: string }>;
  /** Backend-planned semantic authorization; references one current-batch message. */
  authorized_conversation_move?: {
    mode: 'direct_request' | 'accepted_offer';
    source_message_id: string;
  };
  course_of_interest: string | null;
  prompt_version: string;
  /** UUID returned by prepare_call_request; commit materializes that exact reservation. */
  reserved_call_id?: string;
  /** Consent mode reserved by the caller; the ledger rejects a different observed signal. */
  expected_consent_mode?: 'direct_request' | 'accepted_offer';
  /** Optional one-call PSTN destination, never persisted to the contact. */
  call_destination?: CallDestinationV1;
  now?: () => Date;
}

export interface ReservedCallRequest {
  call_id: string;
  status: 'requested';
}

export function deriveSharedLeadContext(input: {
  readonly contactName: string | null;
  readonly contactIntake?: ContactIntakeV1;
  readonly contactEmail: string | null;
  readonly courseOfInterest: string | null;
}) {
  const nombreLead = input.contactName?.trim() ?? '';
  const identity = input.contactIntake ?? (nombreLead ? splitFullName(nombreLead) : null);
  const apellidoLead = identity?.apellido?.trim() ?? '';
  const emailLead = input.contactEmail?.trim() ?? '';
  const courseOfInterest = input.courseOfInterest?.trim() ?? '';
  const missingFields: Array<'nombre' | 'apellido' | 'mail' | 'tipo_de_curso'> = [];
  if (!identity?.nombre?.trim()) missingFields.push('nombre');
  // Surname and written email belong to checkout, not call intake.
  if (!courseOfInterest) missingFields.push('tipo_de_curso');
  return { nombreLead, apellidoLead, emailLead, courseOfInterest, missingFields };
}

function summarySentences(value: string | null | undefined): string[] {
  if (!value) return [];
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return normalized.match(/[^.!?]+[.!?]+|[^.!?]+$/gu)?.map((sentence) => sentence.trim()) ?? [];
}

/**
 * Xendra receives only a short durable handoff, never a raw transcript. The
 * existing contact summary leads, followed by recent logical interventions
 * and the current consent burst in the lead's own words. Duplicate sentences,
 * sentence seven onward, and bytes beyond the transport limit are discarded
 * deterministically.
 */
export function buildPersistedWhatsappSummary(input: {
  readonly persistedSummary: string | null | undefined;
  readonly consentMessages: ReadonlyArray<{ id: string; content: string }>;
}): string {
  const unique = new Set<string>();
  const selected: string[] = [];
  const sources = [input.persistedSummary, ...input.consentMessages.map((message) => message.content)];
  for (const source of sources) {
    for (const sentence of summarySentences(source)) {
      const key = sentence.toLocaleLowerCase('es').replace(/[.!?]+$/u, '').trim();
      if (!key || unique.has(key)) continue;
      unique.add(key);
      selected.push(sentence);
      if (selected.length === 6) break;
    }
    if (selected.length === 6) break;
  }

  const summary = selected.join(' ');
  if (summary.length <= 1_200) return summary;
  const bounded = summary.slice(0, 1_199).replace(/\s+\S*$/u, '').trimEnd();
  return `${bounded || summary.slice(0, 1_199)}…`;
}

export function resolveStoredVoiceProvider(
  configured: string = process.env.VOICE_PROVIDER ?? 'telegram_sandbox',
): 'telegram_sandbox' | 'retell' {
  if (configured === 'xendra') return 'retell';
  if (configured !== 'telegram_sandbox' && configured !== 'retell') {
    throw new CallRequestRejectedError('VOICE_PROVIDER_INVALID');
  }
  return configured;
}

export async function reserveCallForDecision(
  db: DbClient,
  input: ReserveCallInput,
): Promise<ReservedCallRequest> {
  if (
    input.reserved_call_id !== undefined
    && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
      .test(input.reserved_call_id)
  ) {
    throw new CallRequestRejectedError('CALL_RESERVATION_ID_INVALID');
  }
  const nowIso = (input.now?.() ?? new Date()).toISOString();

  const offers = await db<Array<{ decision_id: string; offered_at: Date }>>`
    SELECT ad.id AS decision_id, ad.created_at AS offered_at
    FROM agent_a_voice_offers AS ad
    JOIN messages AS m ON m.id = ad.turn_id
    WHERE m.contact_id = ${input.contact_id}::uuid
      AND m.conversation_id = ${input.conversation_id}::uuid
    ORDER BY ad.created_at DESC
    LIMIT 1
  `;
  const openOffer = offers[0]
    ? { decisionId: offers[0].decision_id, offeredAt: offers[0].offered_at.toISOString() }
    : null;

  if (input.consent_messages.length === 0) {
    throw new CallRequestRejectedError('CALL_CONFIRMATION_REQUIRED');
  }
  const authorizedIndex = input.authorized_conversation_move
    ? input.consent_messages.findIndex(
        (message) => message.id === input.authorized_conversation_move!.source_message_id,
      )
    : -1;
  if (input.authorized_conversation_move && authorizedIndex < 0) {
    throw new CallRequestRejectedError('CALL_CONFIRMATION_REQUIRED');
  }
  const appointmentTexts = input.consent_messages.map((message) => message.content);
  const liveAppointment = isLiveAppointmentAcceptance(appointmentTexts)
    ? await findLiveCallAppointment(db, input, true) : null;
  const verdict = liveAppointment && input.authorized_conversation_move ? {
    allowed: true as const, mode: input.authorized_conversation_move.mode, offeredByDecisionId: null,
    sourceIndex: authorizedIndex,
  } : input.authorized_conversation_move
    ? evaluateAuthorizedVoiceConsent({
        mode: input.authorized_conversation_move.mode,
        sourceIndex: authorizedIndex,
        now: nowIso,
        openOffer,
      })
    : evaluateVoiceConsent({
        texts: input.consent_messages.map((message) => message.content),
        now: nowIso,
        openOffer,
      });
  if (!verdict.allowed) {
    throw new CallRequestRejectedError(verdict.code);
  }
  if (input.expected_consent_mode && verdict.mode !== input.expected_consent_mode) {
    throw new CallRequestRejectedError('CALL_CONSENT_MODE_MISMATCH');
  }
  const consentSourceMessageId = input.consent_messages[verdict.sourceIndex].id;

  // Refusals and invalid consent must win over intake collection: after a
  // customer says not to call, the agent must not respond by asking for
  // personal data. Once consent is valid, lock the canonical contact profile
  // before touching the call ledger so every writer keeps contact→session
  // lock order and the final reservation uses one durable snapshot.
  const { loadCallIntakeReadinessV1 } = await import(
    '@/lib/repositories/call-intake-readiness.repository'
  );
  const callIntake = await loadCallIntakeReadinessV1(
    input.contact_id,
    input.conversation_id,
    db,
    { forUpdate: true },
  );
  const intakeRejection = callIntakeRejectionReasonV1(callIntake);
  if (intakeRejection) throw new CallRequestRejectedError(intakeRejection);
  const callPhone = callIntake.intake.telefono;
  if (pilotDeployment() && (input.contact_id !== isolated7602.contactId || !tester7602() || tester7602() !== callPhone
    || (input.call_destination && input.call_destination.phone_e164 !== callPhone))) {
    throw new CallRequestRejectedError('CALL_PHONE_INVALID');
  }
  if (callPhone === null || !E164.test(callPhone)) {
    throw new CallRequestRejectedError('CALL_PHONE_INVALID');
  }

  // A student with an open problem is routed to support, never to a sales call (owner rule 2026-12-15).
  if (await loadOpenSupportHoldV1(db, input.contact_id)) throw new CallRequestRejectedError('SUPPORT_HOLD_OPEN');

  let destinationPhone = callPhone;
  let destinationSourceMessageId: string | null = null;
  if (input.call_destination) {
    const requestedDestination = input.call_destination;
    if (
      !CALL_DESTINATION_E164_PATTERN.test(requestedDestination.phone_e164)
      || !callDestinationWithinVerifiedCountryV1(requestedDestination.phone_e164, callPhone)
    ) {
      throw new CallRequestRejectedError('CALL_DESTINATION_INVALID');
    }
    const sources = await db<Array<{ id: string; content: string; created_at: string }>>`
      SELECT id, content, created_at::text
      FROM messages
      WHERE id = ${requestedDestination.source_message_id}::uuid
        AND conversation_id = ${input.conversation_id}::uuid
        AND contact_id = ${input.contact_id}::uuid
        AND direction = 'inbound'
      LIMIT 1
    `;
    const source = sources[0];
    const sourceQuote = requestedDestination.source_quote.trim();
    if (
      !source
      || !source.content.includes(sourceQuote)
      || !callDestinationQuoteContainsPhoneV1(sourceQuote, requestedDestination.phone_e164, callPhone)
    ) {
      throw new CallRequestRejectedError('CALL_DESTINATION_EVIDENCE_INVALID');
    }
    const newerInbound = await db<Array<{ content: string }>>`
      SELECT content
      FROM messages
      WHERE conversation_id = ${input.conversation_id}::uuid
        AND contact_id = ${input.contact_id}::uuid
        AND direction = 'inbound'
        AND id <> ${source.id}::uuid
        AND created_at > ${source.created_at}::timestamptz
      ORDER BY created_at ASC, id ASC
      LIMIT 25
    `;
    if (newerInbound.length >= 25) {
      throw new CallRequestRejectedError('CALL_DESTINATION_STALE');
    }
    const laterPhones = newerInbound.flatMap((message) => completeInternationalPhonesV1(message.content, callPhone));
    if (laterPhones.some((phone) => phone !== requestedDestination.phone_e164)) {
      throw new CallRequestRejectedError('CALL_DESTINATION_SUPERSEDED');
    }
    const destinationWasCancelled = newerInbound.some((message) => {
      const laterVerdict = evaluateVoiceConsent({
        texts: [message.content],
        now: nowIso,
        openOffer: { decisionId: input.decision_id, offeredAt: source.created_at },
      });
      return !laterVerdict.allowed && laterVerdict.code === 'CALL_EXPLICITLY_DECLINED';
    });
    if (destinationWasCancelled) {
      throw new CallRequestRejectedError('CALL_DESTINATION_STALE');
    }
    const consumed = await db<Array<{ id: string }>>`
      SELECT id
      FROM call_sessions
      WHERE destination_source_message_id = ${source.id}::uuid
        AND source_turn_id <> ${input.turn_id}::uuid
      LIMIT 1
    `;
    if (consumed[0]) {
      throw new CallRequestRejectedError('CALL_DESTINATION_ALREADY_USED');
    }
    const laterCall = await db<Array<{ id: string }>>`
      SELECT id
      FROM call_sessions
      WHERE conversation_id = ${input.conversation_id}::uuid
        AND requested_at > ${source.created_at}::timestamptz
      LIMIT 1
    `;
    if (laterCall[0]) {
      throw new CallRequestRejectedError('CALL_DESTINATION_STALE');
    }
    destinationPhone = requestedDestination.phone_e164;
    destinationSourceMessageId = source.id;
  }

  // A confirmation in this same turn already moved the profile phone.
  const { hasPendingPhoneCorrectionV1 } = await import('@/lib/repositories/pending-phone-correction.repository');
  if (destinationSourceMessageId === null && await hasPendingPhoneCorrectionV1(db, {
    latest_message_id: input.consent_messages[input.consent_messages.length - 1]!.id, call_phone: callPhone,
  })) {
    throw new CallRequestRejectedError('CALL_PHONE_CONFIRMATION_PENDING');
  }

  // Xendra can acknowledge creation without ever delivering a lifecycle
  // event. Such a call must not hold the one-active-call fence forever.
  await db`
    UPDATE call_sessions AS stale
    SET status = 'timed_out',
        completed_at = COALESCE(stale.completed_at, ${nowIso}::timestamptz),
        error_code = COALESCE(stale.error_code, 'CALL_START_TIMEOUT')
    WHERE stale.contact_id = ${input.contact_id}::uuid
      AND stale.status = 'provider_accepted'
      AND stale.provider_accepted_at IS NOT NULL
      -- A Retell GET may already be confirming a real start or end.
      AND (stale.retell_recheck_at IS NULL OR stale.retell_recheck_at <= now())
      AND stale.provider_accepted_at <= ${nowIso}::timestamptz
        - make_interval(secs => ${CALL_START_TIMEOUT_SECONDS})
      AND NOT EXISTS (
        SELECT 1
        FROM call_events AS event
        WHERE event.call_id = stale.id
          AND event.event_type IN ('started', 'ended', 'analyzed')
      )
  `;

  const active = await db<Array<{ id: string }>>`
    SELECT id FROM call_sessions
    WHERE contact_id = ${input.contact_id}::uuid
      AND status = ANY(${ACTIVE_CALL_STATUSES as unknown as string[]}::text[])
    LIMIT 1
  `;
  if (active[0]) {
    throw new CallRequestRejectedError('ACTIVE_CALL_IN_PROGRESS');
  }

  const workspaces = await db<Array<{ workspace_id: string }>>`
    WITH candidates AS (
      -- A first-turn call can precede the first sales-state write. Use the
      -- verified inbound identity, never a workspace inferred from the phone.
      SELECT membership.workspace_id
      FROM workspace_contacts membership
      JOIN workspaces w ON w.id = membership.workspace_id AND w.status = 'active'
      WHERE membership.workspace_id = ${input.verified_inbound_workspace_id ?? null}::uuid
        AND membership.contact_id = ${input.contact_id}::uuid
        AND membership.lifecycle_status = 'active'
      UNION
      SELECT state.workspace_id
      FROM conversation_sales_context_states_v1 AS state
      JOIN workspaces AS workspace
        ON workspace.id = state.workspace_id AND workspace.status = 'active'
      JOIN workspace_contacts AS membership
        ON membership.workspace_id = state.workspace_id
       AND membership.contact_id = ${input.contact_id}::uuid
       AND membership.lifecycle_status = 'active'
      WHERE state.conversation_id = ${input.conversation_id}::uuid
        AND state.contact_id = ${input.contact_id}::uuid
      UNION
      SELECT state.workspace_id
      FROM sales_context_states AS state
      JOIN workspaces AS workspace
        ON workspace.id = state.workspace_id AND workspace.status = 'active'
      JOIN workspace_contacts AS membership
        ON membership.workspace_id = state.workspace_id
       AND membership.contact_id = ${input.contact_id}::uuid
       AND membership.lifecycle_status = 'active'
      WHERE state.conversation_id = ${input.conversation_id}::uuid
        AND state.contact_id = ${input.contact_id}::uuid
    )
    SELECT (array_agg(workspace_id ORDER BY workspace_id))[1] AS workspace_id
    FROM candidates
    HAVING count(DISTINCT workspace_id) = 1
  `;
  const workspaceId = workspaces[0]?.workspace_id;
  if (!workspaceId || (input.verified_inbound_workspace_id && workspaceId !== input.verified_inbound_workspace_id)) {
    throw new CallRequestRejectedError('CALL_WORKSPACE_UNRESOLVED');
  }

  const durableStates = await db<Array<{
    selected_offering_code: string | null;
    selected_payment_plan: 'monthly_12' | 'monthly_6' | 'one_time' | null;
  }>>`
    SELECT selected_offering_code, selected_payment_plan
    FROM conversation_sales_context_states_v1
    WHERE workspace_id = ${workspaceId}::uuid
      AND conversation_id = ${input.conversation_id}::uuid
      AND contact_id = ${input.contact_id}::uuid
    LIMIT 1
  `;
  const durableOffering = durableStates[0]?.selected_offering_code ?? null;
  const durablePlan = durableStates[0]?.selected_payment_plan ?? null;

  const recentLogicalTurns = await db<Array<{ content: string }>>`
    WITH recent_physical AS (
      SELECT
        message.id,
        message.direction,
        message.content,
        message.created_at,
        message.batch_id,
        message.in_reply_to,
        message.part_index,
        message.conversation_seq
      FROM messages AS message
      WHERE message.conversation_id = ${input.conversation_id}::uuid
        AND message.contact_id = ${input.contact_id}::uuid
      ORDER BY
        message.conversation_seq DESC NULLS LAST,
        message.created_at DESC,
        message.part_index DESC,
        message.id DESC
      LIMIT 24
    ), grouped AS (
      SELECT
        physical.*,
        CASE
          WHEN physical.direction = 'inbound' AND physical.batch_id IS NOT NULL
            THEN 'inbound:' || physical.batch_id::text
          WHEN physical.direction = 'outbound' AND physical.in_reply_to IS NOT NULL
            THEN 'outbound:' || physical.in_reply_to::text
          ELSE 'physical:' || physical.id::text
        END AS logical_turn_id
      FROM recent_physical AS physical
    ), logical_turns AS (
      SELECT
        grouped.logical_turn_id,
        grouped.direction,
        min(grouped.created_at) AS created_at,
        string_agg(
          grouped.content,
          E'\n' ORDER BY grouped.created_at, grouped.part_index, grouped.id
        ) AS content
      FROM grouped
      GROUP BY grouped.logical_turn_id, grouped.direction
    ), latest AS (
      SELECT logical_turn_id, direction, created_at, content
      FROM logical_turns
      ORDER BY created_at DESC, logical_turn_id DESC
      LIMIT 6
    )
    SELECT content
    FROM latest
    ORDER BY created_at ASC, logical_turn_id ASC
  `;

  const durableMemories = await db<LeadMemoryHandoffRow[]>`
    SELECT memory.memory_type, memory.memory_key, memory.value_normalized
    FROM selected_memories AS memory
    JOIN conversation_sales_context_states_v1 AS origin
      ON origin.workspace_id = ${workspaceId}::uuid
     AND origin.conversation_id = memory.conversation_id
     AND origin.contact_id = memory.contact_id
    WHERE memory.contact_id = ${input.contact_id}::uuid
      AND memory.status = 'active'
      AND (memory.valid_until IS NULL OR memory.valid_until > now())
    ORDER BY memory.created_at DESC, memory.id DESC
    LIMIT 10
  `;
  const memoriaLead = buildLeadMemoryHandoff(durableMemories);

  const provider = resolveStoredVoiceProvider();
  const callId = input.reserved_call_id ?? randomUUID();
  const sharedLead = deriveSharedLeadContext({
    contactName: [callIntake.intake.nombre, callIntake.intake.apellido]
      .filter(Boolean).join(' ') || null,
    contactIntake: callIntake.intake,
    contactEmail: callIntake.intake.correo,
    // The final availability confirmation is commonly just “sí, llamame”.
    // An optional action field from that turn must not erase the course already
    // selected in the canonical conversation state.
    courseOfInterest: input.course_of_interest?.trim() || durableOffering,
  });
  const resumenWhatsapp = buildPersistedWhatsappSummary({
    persistedSummary: input.persisted_summary,
    consentMessages: [
      ...recentLogicalTurns.map((turn, index) => ({ id: `logical:${index}`, content: redactModelSecrets(turn.content) })),
      ...input.consent_messages,
    ],
  });
  const context = parseCallContext({
    call_id: callId,
    nombre_lead: sharedLead.nombreLead,
    apellido_lead: sharedLead.apellidoLead,
    curso_interes: sharedLead.courseOfInterest,
    pais: inferCallCountryFromPhoneE164(destinationPhone),
    email_lead: sharedLead.emailLead,
    ...(durablePlan === null ? {} : { plan_code: durablePlan }),
    ...(memoriaLead ? { memoria_lead: memoriaLead } : {}),
    resumen_whatsapp: resumenWhatsapp,
    prompt_version: input.prompt_version,
    campos_faltantes: sharedLead.missingFields,
  });
  const contextHashHex = hashCallContext(context);

  await db`
    INSERT INTO call_sessions (
      id,
      source_turn_id,
      decision_id,
      offered_by_decision_id,
      contact_id,
      conversation_id,
      workspace_id,
      provider,
      request_idempotency_key,
      status,
      destination_phone_e164,
      destination_source_message_id,
      consent_source_message_id,
      context_snapshot,
      context_hash,
      prompt_version,
      requested_at
    ) VALUES (
      ${callId}::uuid,
      ${input.turn_id}::uuid,
      ${input.decision_id}::uuid,
      ${verdict.offeredByDecisionId}::uuid,
      ${input.contact_id}::uuid,
      ${input.conversation_id}::uuid,
      ${workspaceId}::uuid,
      ${provider},
      ${`voice-call:turn:${input.turn_id}`},
      'requested',
      ${destinationPhone},
      ${destinationSourceMessageId}::uuid,
      ${consentSourceMessageId}::uuid,
      ${jsonbParam(db, context)},
      decode(${contextHashHex}, 'hex'),
      ${input.prompt_version},
      ${nowIso}::timestamptz
    )
  `;

  // Origen del ledger: el evento `requested` canónico queda en la misma
  // transacción que la sesión, así la proyección nunca ve una sesión sin
  // su primer hecho.
  const requestedEvent = CallEventSchema.parse({
    schema_version: 1,
    event_id: `studyx:requested:${callId}`,
    call_id: callId,
    event_type: 'requested',
    sequence: 0,
    occurred_at: nowIso,
    provider,
    payload: {
      event_type: 'requested',
      contact_id: input.contact_id,
      conversation_id: input.conversation_id,
      reason: verdict.mode,
      course_of_interest: input.course_of_interest,
      previous_summary: resumenWhatsapp || null,
    },
  });
  const payloadHashHex = createHash('sha256')
    .update(JSON.stringify(requestedEvent), 'utf8')
    .digest('hex');

  await db`
    INSERT INTO call_events (
      call_id, provider, event_id, event_type, sequence, occurred_at, payload, payload_hash
    ) VALUES (
      ${callId}::uuid,
      ${provider},
      ${requestedEvent.event_id},
      'requested',
      0,
      ${nowIso}::timestamptz,
      ${jsonbParam(db, requestedEvent.payload)},
      decode(${payloadHashHex}, 'hex')
    )
  `;

  if (liveAppointment) await consumeCallAppointment(db, liveAppointment);

  return { call_id: callId, status: 'requested' };
}

/**
 * Replay lookup: a duplicate decision commit must return the same call_id it
 * reserved the first time. One session per source turn makes this total.
 */
export async function findCallRequestByTurn(
  db: DbClient,
  turnId: string,
): Promise<ReservedCallRequest | null> {
  const rows = await db<Array<{ id: string }>>`
    SELECT id FROM call_sessions WHERE source_turn_id = ${turnId}::uuid LIMIT 1
  `;
  return rows[0] ? { call_id: rows[0].id, status: 'requested' } : null;
}
