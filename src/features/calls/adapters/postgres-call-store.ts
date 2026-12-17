import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { ownsPrivate7602Operation } from '@/features/messaging/adapters/pilot-7602-ownership';
import { contactChannelPhone7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { isDirectCallDestinationAllowed, quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { CallEventSchema, type CallAnalysis, type CallEvent } from '@/lib/contracts/call-event';
import { hashCallContext, parseCallContext } from '../domain/call-context';
import { mergeCallAnalyses, projectCallState, type CallProjection } from '../domain/call-state';
import type { CallStore, DispatchClaim } from '../ports/call-store';
import {
  RetellCallCorrelationError,
  type RetellCorrelationMetadata,
  type RetellToolCallCorrelationStore,
} from '../ports/retell-call-correlation-store';
import { splitFullName } from '@/lib/heuristics/contact-identity';
import { agentBLeadProjectionSourceOrder, enqueueLeadProjection, leadProjectionKey } from '@/lib/services/projection.service';
import { loadBusinessWorkspaceConfig, loadSheetsProjectionConfig } from '@/lib/config';
import { resolveRetellProjectionTarget } from '../domain/retell-final-review-policy';
import { applyStructuredVoiceContactProfileV1, contactProfileValuesV1, isAgentOwnedContactProfileV1,
  loadContactProfileV1, type StoredContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { hasRetellStripePayment, loadRetellActionReceipts } from './retell-action-receipts';

export { resolveRetellProjectionTarget } from '../domain/retell-final-review-policy';

type CallRow = {
  id: string;
  contact_id: string;
  conversation_id: string;
  source_turn_id: string;
  phone_e164: string;
  status: string;
  provider_call_id: string | null;
  request_idempotency_key: string;
  context_snapshot: unknown;
  context_hash_hex: string;
  dispatch_lease_until: Date | string | null;
};

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

type RetellCorrelationRow = {
  id: string;
  contact_id: string;
  conversation_id: string;
  provider_call_id: string | null;
  status: string;
  workspace_id: string | null;
};

type RetellToolCorrelationRow = RetellCorrelationRow & {
  workspace_authorized: boolean;
};

function eventPayloadHash(event: CallEvent): string {
  // Retell can retry the same tool request with a fresh delivery timestamp.
  // The timestamp is transport metadata, not semantic analysis evidence.
  const identity = event.event_type === 'analyzed'
    && event.provider === 'retell'
    && (event.event_id.startsWith('retell:tool:call_analyzed:') || event.event_id.startsWith('retell:partial:call_analyzed:'))
    ? { ...event, occurred_at: undefined }
    : event;
  return createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex');
}

type SqlExecutor = postgres.Sql | postgres.TransactionSql;

async function bindLegacyWorkspace(
  tx: postgres.TransactionSql,
  row: RetellCorrelationRow,
): Promise<string | null> {
  if (row.workspace_id) return row.workspace_id;
  const candidates = await tx<Array<{ workspace_id: string }>>`
    WITH candidates AS (
      SELECT state.workspace_id
      FROM conversation_sales_context_states_v1 AS state
      JOIN workspaces AS workspace
        ON workspace.id = state.workspace_id AND workspace.status = 'active'
      JOIN workspace_contacts AS membership
        ON membership.workspace_id = state.workspace_id
       AND membership.contact_id = ${row.contact_id}::uuid
       AND membership.lifecycle_status = 'active'
      WHERE state.conversation_id = ${row.conversation_id}::uuid
        AND state.contact_id = ${row.contact_id}::uuid
      UNION
      SELECT state.workspace_id
      FROM sales_context_states AS state
      JOIN workspaces AS workspace
        ON workspace.id = state.workspace_id AND workspace.status = 'active'
      JOIN workspace_contacts AS membership
        ON membership.workspace_id = state.workspace_id
       AND membership.contact_id = ${row.contact_id}::uuid
       AND membership.lifecycle_status = 'active'
      WHERE state.conversation_id = ${row.conversation_id}::uuid
        AND state.contact_id = ${row.contact_id}::uuid
    )
    SELECT (array_agg(workspace_id ORDER BY workspace_id))[1] AS workspace_id
    FROM candidates
    HAVING count(DISTINCT workspace_id) = 1
  `;
  const workspaceId = candidates[0]?.workspace_id ?? null;
  if (workspaceId) {
    await tx`
      UPDATE call_sessions
      SET workspace_id = ${workspaceId}::uuid
      WHERE id = ${row.id}::uuid AND workspace_id IS NULL
    `;
    row.workspace_id = workspaceId;
  }
  return workspaceId;
}

export type BeforeDispatchClaim = (tx: postgres.TransactionSql,
  row: Readonly<Pick<CallRow, 'id' | 'contact_id' | 'conversation_id' | 'source_turn_id' | 'phone_e164'>>) => Promise<boolean>;

export class PostgresCallStore implements CallStore, RetellToolCallCorrelationStore {
  constructor(private readonly db: postgres.Sql, private readonly options: { beforeDispatchClaim?: BeforeDispatchClaim } = {}) {}

  async claimDispatch(callId: string, workerId: string): Promise<DispatchClaim> {
    return this.db.begin(async (tx) => {
      if (pilotDeployment() && !await ownsPrivate7602Operation(tx, callId, 'call'))
        return { outcome:'busy' as const, providerCallId:null };
      await quarantinePilotEffectQueue(tx,'followup');
      const rows = await tx<Array<CallRow>>`
        SELECT cs.pilot_quarantined_at, cs.id, cs.contact_id, cs.conversation_id, cs.source_turn_id,
               COALESCE(
                 NULLIF(btrim(cs.destination_phone_e164), ''),
                 NULLIF(btrim(c.declared_phone), ''),
                 c.phone
               ) AS phone_e164,
               cs.status, cs.provider_call_id,
               cs.request_idempotency_key, cs.context_snapshot,
               encode(cs.context_hash, 'hex') AS context_hash_hex,
               cs.dispatch_lease_until
        FROM call_sessions AS cs
        JOIN contacts AS c ON c.id = cs.contact_id
        WHERE cs.id = ${callId}::uuid
        FOR UPDATE OF cs
      `;
      const row = rows[0];
      if (!row) throw new Error('CALL_NOT_FOUND');
      if((row as CallRow & {pilot_quarantined_at?:Date|null}).pilot_quarantined_at)return {outcome:'busy' as const,providerCallId:null};
      if (row.status === 'provider_accepted') {
        if (!row.provider_call_id) throw new Error('CALL_PROVIDER_ID_MISSING');
        return { outcome: 'provider_accepted' as const, providerCallId: row.provider_call_id };
      }
      const scopes=await tx<{workspace_id:string;owner:string|null;provider:string}[]>`SELECT si.workspace_id,r.owner,t.provider
        FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id
        LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
        LEFT JOIN studyx_private.whatsapp_routes r USING(workspace_id,waba_id,phone_number_id)
        WHERE c.id=${row.conversation_id}::uuid AND c.contact_id=${row.contact_id}::uuid`;
      if(scopes.some(s=>s.owner==='meta'||s.owner==='paused'||(!s.owner&&s.provider==='whatsapp_cloud'))) {
        if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true')return {outcome:'busy' as const,providerCallId:null};
        if(scopes.length!==1 || scopes[0].owner!=='meta'
          || !await isDirectCallDestinationAllowed(tx,{workspaceId:scopes[0].workspace_id,contactId:row.contact_id,conversationId:row.conversation_id},row.phone_e164,row.id)) {
          await tx`UPDATE call_sessions SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${row.id}::uuid`;
          return {outcome:'busy' as const,providerCallId:null};
        }
      }
      if (row.status === 'dispatch_ambiguous') return { outcome: 'dispatch_ambiguous' as const, providerCallId: null };
      if (row.status === 'failed') return { outcome: 'failed' as const, providerCallId: null };
      if (row.status === 'dispatching' && row.dispatch_lease_until && new Date(row.dispatch_lease_until).getTime() > Date.now()) {
        return { outcome: 'busy' as const, providerCallId: null };
      }
      if (row.status !== 'requested' && row.status !== 'dispatching') {
        return { outcome: 'busy' as const, providerCallId: null };
      }

      const context = parseCallContext(row.context_snapshot);
      if (hashCallContext(context) !== row.context_hash_hex) throw new Error('CALL_CONTEXT_HASH_MISMATCH');
      if (this.options.beforeDispatchClaim && !await this.options.beforeDispatchClaim(tx, row)) {
        return { outcome: 'busy' as const, providerCallId: null };
      }
      await tx`
        UPDATE call_sessions
        SET status = 'dispatching', dispatch_lease_owner = ${workerId},
            dispatch_lease_until = now() + interval '60 seconds', error_code = NULL
        WHERE id = ${callId}::uuid
      `;
      return {
        outcome: 'claimed' as const,
        call: {
          id: row.id,
          contactId: row.contact_id,
          conversationId: row.conversation_id,
          phoneE164: row.phone_e164,
          status: 'dispatching' as const,
          providerCallId: null,
          requestIdempotencyKey: row.request_idempotency_key,
          context,
        },
      };
    });
  }

  async releaseUnsentDispatch(callId: string, workerId: string, input: { cancel: boolean; errorCode: string }): Promise<boolean> {
    const rows = await this.db`UPDATE call_sessions
      SET status=${input.cancel ? 'cancelled' : 'requested'},error_code=${input.errorCode},
        completed_at=CASE WHEN ${input.cancel} THEN now() ELSE NULL END,
        dispatch_lease_owner=NULL,dispatch_lease_until=NULL
      WHERE id=${callId}::uuid AND status='dispatching' AND provider_call_id IS NULL
        AND dispatch_lease_owner=${workerId} AND dispatch_lease_until>now() RETURNING id`;
    return rows.length === 1;
  }

  async attachProviderCall(callId: string, providerCallId: string, acceptedAt: string): Promise<void> {
    const updated = await this.db<Array<{ id: string }>>`
      UPDATE call_sessions
      SET status = 'provider_accepted', provider_call_id = ${providerCallId},
          provider_accepted_at = ${acceptedAt}::timestamptz,
          dispatch_lease_owner = NULL, dispatch_lease_until = NULL, error_code = NULL
      WHERE id = ${callId}::uuid AND status IN ('dispatching', 'dispatch_ambiguous')
        AND (provider_call_id IS NULL OR provider_call_id = ${providerCallId})
      RETURNING id
    `;
    if (updated.length > 0) return;
    const existing = await this.db<Array<{ provider_call_id: string | null; status: string }>>`
      SELECT provider_call_id, status FROM call_sessions WHERE id = ${callId}::uuid
    `;
    if (
      existing[0]?.provider_call_id === providerCallId
      && ['provider_accepted', 'in_progress', 'completed', 'no_answer', 'timed_out'].includes(existing[0].status)
    ) return;
    throw new Error('CALL_DISPATCH_FENCE_LOST');
  }

  async markDispatchAmbiguous(callId: string, errorCode: string): Promise<void> {
    await this.db`
      UPDATE call_sessions
      SET status = 'dispatch_ambiguous', error_code = ${errorCode},
          dispatch_lease_owner = NULL, dispatch_lease_until = NULL
      WHERE id = ${callId}::uuid AND status = 'dispatching'
    `;
  }

  /**
   * C-14: a `dispatch_ambiguous` call that never got a provider id nor an event within `minutes`
   * is closed as `failed` so the chat stops waiting on it. The call is NOT re-dialled; a late
   * provider event is recorded against the terminal row and never reopens it.
   */
  /**
   * `requireNoEvents`: the provider cannot be asked whether the call exists, so the only evidence of absence is
   * silence: no call_event at all for this call (re-checked in the same statement, so an event that lands after
   * the caller's check still blocks the expiry). The closing code says which kind of evidence was used.
   */
  async expireAmbiguousDispatch(callId: string, minutes: number, options: { requireNoEvents?: boolean } = {}): Promise<boolean> {
    const noEvents = options.requireNoEvents === true;
    const code = noEvents ? 'AMBIGUOUS_NO_EVENTS_EXPIRED' : 'XENDRA_AMBIGUOUS_EXPIRED';
    const rows = await this.db`
      UPDATE call_sessions
      SET status = 'failed', error_code = ${code}, completed_at = now(),
          dispatch_lease_owner = NULL, dispatch_lease_until = NULL
      WHERE id = ${callId}::uuid AND status = 'dispatch_ambiguous' AND provider_call_id IS NULL
        AND updated_at < now() - make_interval(mins => ${minutes})
        AND (NOT ${noEvents} OR NOT EXISTS (SELECT 1 FROM call_events e WHERE e.call_id = call_sessions.id))
      RETURNING id`;
    return rows.length === 1;
  }

  async markDispatchFailed(callId: string, errorCode: string): Promise<void> {
    await this.db`
      UPDATE call_sessions
      SET status = 'failed', error_code = ${errorCode}, completed_at = now(),
          dispatch_lease_owner = NULL, dispatch_lease_until = NULL
      WHERE id = ${callId}::uuid AND status = 'dispatching'
    `;
  }

  async resolveRetellCall(input: {
    providerCallId: string;
    metadata: RetellCorrelationMetadata | null;
  }): Promise<{ callId: string }> {
    return this.db.begin(async (tx) => {
      const internalCallId = input.metadata?.internalCallId;
      const contactId = input.metadata?.contactId;
      const conversationId = input.metadata?.conversationId;
      let rows: RetellCorrelationRow[];
      if (input.metadata && internalCallId) {
        rows = await tx<Array<RetellCorrelationRow>>`
            SELECT id, contact_id, conversation_id, provider_call_id, status, workspace_id
            FROM call_sessions
            WHERE provider = 'retell'
              AND (provider_call_id = ${input.providerCallId} OR id = ${internalCallId}::uuid)
            ORDER BY id
            FOR UPDATE
          `;
      } else if (input.metadata && contactId && conversationId) {
        rows = await tx<Array<RetellCorrelationRow>>`
            SELECT id, contact_id, conversation_id, provider_call_id, status, workspace_id
            FROM call_sessions
            WHERE provider = 'retell'
              AND (
                provider_call_id = ${input.providerCallId}
                OR (
                  provider_call_id IS NULL
                  AND contact_id = ${contactId}::uuid
                  AND conversation_id = ${conversationId}::uuid
                  AND status IN ('dispatching', 'dispatch_ambiguous')
                )
              )
            ORDER BY id
            FOR UPDATE
          `;
      } else {
        rows = await tx<Array<RetellCorrelationRow>>`
            SELECT id, contact_id, conversation_id, provider_call_id, status, workspace_id
            FROM call_sessions
            WHERE provider = 'retell' AND provider_call_id = ${input.providerCallId}
            FOR UPDATE
          `;
      }

      const byProvider = rows.find((row) => row.provider_call_id === input.providerCallId);
      const byMetadata = input.metadata
        ? rows.find((row) => internalCallId
            ? row.id === internalCallId
            : contactId !== undefined && conversationId !== undefined
              && row.contact_id === contactId
              && row.conversation_id === conversationId)
        : undefined;
      const comparisonRow = byMetadata ?? byProvider;
      const diagnostics = {
        internalCallIdMatches: internalCallId === undefined
          ? null
          : rows.some((row) => row.id === internalCallId),
        contactIdMatches: contactId === undefined
          ? null
          : comparisonRow?.contact_id === contactId,
        conversationIdMatches: conversationId === undefined
          ? null
          : comparisonRow?.conversation_id === conversationId,
        providerCallIdMatches: byProvider !== undefined,
      } as const;
      const rejected = (code: ConstructorParameters<typeof RetellCallCorrelationError>[0]) => (
        new RetellCallCorrelationError(code, diagnostics)
      );

      if (input.metadata && !byMetadata) {
        throw rejected(byProvider
          ? 'CALL_CORRELATION_MISMATCH'
          : 'CALL_CORRELATION_NOT_FOUND');
      }
      if (byProvider && byMetadata && byProvider.id !== byMetadata.id) {
        throw rejected('CALL_CORRELATION_MISMATCH');
      }

      const row = byProvider ?? byMetadata;
      if (!row) throw rejected('CALL_CORRELATION_NOT_FOUND');
      if (
        input.metadata
        && ((contactId !== undefined && row.contact_id !== contactId)
          || (conversationId !== undefined && row.conversation_id !== conversationId))
      ) {
        throw rejected('CALL_CORRELATION_MISMATCH');
      }
      if (row.provider_call_id && row.provider_call_id !== input.providerCallId) {
        throw rejected('CALL_PROVIDER_ID_CONFLICT');
      }

      if (pilotDeployment() && !await ownsPrivate7602Operation(tx, row.id, 'call'))
        throw new RetellCallCorrelationError('CALL_CORRELATION_NOT_FOUND');
      await bindLegacyWorkspace(tx, row);

      if (row.provider_call_id === null) {
        if (row.status !== 'dispatching' && row.status !== 'dispatch_ambiguous') {
          throw rejected('CALL_CORRELATION_STATE_INVALID');
        }
        await tx`
          UPDATE call_sessions
          SET provider_call_id = ${input.providerCallId}, status = 'provider_accepted',
              provider_accepted_at = COALESCE(provider_accepted_at, now()),
              dispatch_lease_owner = NULL, dispatch_lease_until = NULL, error_code = NULL
          WHERE id = ${row.id}::uuid
        `;
      }

      return { callId: row.id };
    });
  }

  async resolveRetellToolCall(input: {
    providerCallId: string;
    metadata: RetellCorrelationMetadata;
    workspaceSlug: string;
  }): Promise<{ callId: string; contactId: string; conversationId: string }> {
    return this.db.begin(async (tx) => {
      const internalCallId = input.metadata.internalCallId;
      const contactId = input.metadata.contactId;
      const conversationId = input.metadata.conversationId;
      if (!internalCallId && (!contactId || !conversationId)) {
        throw new RetellCallCorrelationError('CALL_CORRELATION_NOT_FOUND');
      }
      const rows = internalCallId
        ? await tx<RetellToolCorrelationRow[]>`
        SELECT
          cs.id,
          cs.contact_id,
          cs.conversation_id,
          cs.provider_call_id,
          cs.status,
          cs.workspace_id,
          EXISTS (
            SELECT 1
            FROM conversation_sales_context_states_v1 AS state
            JOIN workspaces AS workspace
              ON workspace.id = state.workspace_id
             AND workspace.status = 'active'
             AND workspace.slug = ${input.workspaceSlug}
            JOIN workspace_contacts AS membership
              ON membership.workspace_id = workspace.id
             AND membership.contact_id = cs.contact_id
             AND membership.lifecycle_status = 'active'
            JOIN contacts AS contact
              ON contact.id = cs.contact_id
             AND contact.deleted_at IS NULL
            WHERE (cs.workspace_id IS NULL OR state.workspace_id = cs.workspace_id)
              AND state.conversation_id = cs.conversation_id
              AND state.contact_id = cs.contact_id
          ) AS workspace_authorized
        FROM call_sessions AS cs
        WHERE cs.provider = 'retell'
          AND (cs.provider_call_id = ${input.providerCallId} OR cs.id = ${internalCallId}::uuid)
        ORDER BY cs.id
        FOR UPDATE OF cs
      `
        : await tx<RetellToolCorrelationRow[]>`
        SELECT
          cs.id,
          cs.contact_id,
          cs.conversation_id,
          cs.provider_call_id,
          cs.status,
          cs.workspace_id,
          EXISTS (
            SELECT 1
            FROM conversation_sales_context_states_v1 AS state
            JOIN workspaces AS workspace
              ON workspace.id = state.workspace_id
             AND workspace.status = 'active'
             AND workspace.slug = ${input.workspaceSlug}
            JOIN workspace_contacts AS membership
              ON membership.workspace_id = workspace.id
             AND membership.contact_id = cs.contact_id
             AND membership.lifecycle_status = 'active'
            JOIN contacts AS contact
              ON contact.id = cs.contact_id
             AND contact.deleted_at IS NULL
            WHERE (cs.workspace_id IS NULL OR state.workspace_id = cs.workspace_id)
              AND state.conversation_id = cs.conversation_id
              AND state.contact_id = cs.contact_id
          ) AS workspace_authorized
        FROM call_sessions AS cs
        WHERE cs.provider = 'retell'
          AND (
            cs.provider_call_id = ${input.providerCallId}
            OR (
              cs.provider_call_id IS NULL
              AND cs.contact_id = ${contactId!}::uuid
              AND cs.conversation_id = ${conversationId!}::uuid
              AND cs.status IN ('dispatching', 'dispatch_ambiguous')
            )
          )
        ORDER BY cs.id
        FOR UPDATE OF cs
      `;

      const byProvider = rows.find((row) => row.provider_call_id === input.providerCallId);
      const byMetadata = rows.find((row) => internalCallId
        ? row.id === internalCallId
        : row.contact_id === contactId
          && row.conversation_id === conversationId);
      if (!byMetadata) {
        throw new RetellCallCorrelationError(byProvider
          ? 'CALL_CORRELATION_MISMATCH'
          : 'CALL_CORRELATION_NOT_FOUND');
      }
      if (byProvider && byProvider.id !== byMetadata.id) {
        throw new RetellCallCorrelationError('CALL_CORRELATION_MISMATCH');
      }

      const row = byProvider ?? byMetadata;
      if (
        (contactId !== undefined && row.contact_id !== contactId)
        || (conversationId !== undefined && row.conversation_id !== conversationId)
      ) {
        throw new RetellCallCorrelationError('CALL_CORRELATION_MISMATCH');
      }
      if (row.provider_call_id && row.provider_call_id !== input.providerCallId) {
        throw new RetellCallCorrelationError('CALL_PROVIDER_ID_CONFLICT');
      }

      if (pilotDeployment() && !await ownsPrivate7602Operation(tx, row.id, 'call'))
        throw new RetellCallCorrelationError('CALL_CORRELATION_NOT_FOUND');
      await bindLegacyWorkspace(tx, row);
      const authorized = row.workspace_id === null ? [] : await tx<Array<{ allowed: boolean }>>`
        SELECT TRUE AS allowed
        FROM call_sessions AS cs
        JOIN workspaces AS workspace
          ON workspace.id = cs.workspace_id
         AND workspace.status = 'active'
         AND workspace.slug = ${input.workspaceSlug}
        JOIN workspace_contacts AS membership
          ON membership.workspace_id = cs.workspace_id
         AND membership.contact_id = cs.contact_id
         AND membership.lifecycle_status = 'active'
        JOIN contacts AS contact
          ON contact.id = cs.contact_id
         AND contact.deleted_at IS NULL
        WHERE cs.id = ${row.id}::uuid
      `;
      if (!authorized[0]?.allowed || row.workspace_id === null) {
        throw new RetellCallCorrelationError('CALL_CORRELATION_MISMATCH');
      }

      if (row.provider_call_id === null) {
        if (row.status !== 'dispatching' && row.status !== 'dispatch_ambiguous') {
          throw new RetellCallCorrelationError('CALL_CORRELATION_STATE_INVALID');
        }
        await tx`
          UPDATE call_sessions
          SET provider_call_id = ${input.providerCallId}, status = 'provider_accepted',
              provider_accepted_at = COALESCE(provider_accepted_at, now()),
              dispatch_lease_owner = NULL, dispatch_lease_until = NULL, error_code = NULL
          WHERE id = ${row.id}::uuid
        `;
      }

      return {
        callId: row.id,
        contactId: row.contact_id,
        conversationId: row.conversation_id,
      };
    });
  }

  async appendEvent(rawEvent: CallEvent): Promise<'recorded' | 'duplicate'> {
    const outcome = await this.db.begin((tx) => this.appendEventInTransaction(tx, rawEvent));
    return outcome.persistence;
  }

  async inspectEventInTransaction(
    tx: postgres.TransactionSql,
    rawEvent: CallEvent,
  ): Promise<'new' | 'duplicate'> {
    const event = CallEventSchema.parse(rawEvent);
    const existing = await tx<Array<{ call_id: string; payload_hash_hex: string }>>`
      SELECT call_id, encode(payload_hash, 'hex') AS payload_hash_hex
      FROM call_events
      WHERE provider = ${event.provider} AND event_id = ${event.event_id}
      LIMIT 1
    `;
    if (!existing[0]) return 'new';
    if (
      existing[0].call_id !== event.call_id
      || existing[0].payload_hash_hex !== eventPayloadHash(event)
    ) {
      throw new Error('CALL_EVENT_REPLAY_CONFLICT');
    }
    return 'duplicate';
  }

  async recomputeProjectionInTransaction(
    tx: postgres.TransactionSql,
    callId: string,
  ): Promise<CallProjection> {
    return this.recomputeProjectionOnTransaction(tx, callId);
  }

  async appendEventInTransaction(
    tx: postgres.TransactionSql,
    rawEvent: CallEvent,
  ): Promise<{ readonly persistence: 'recorded' | 'duplicate'; readonly projection: CallProjection }> {
    const event = CallEventSchema.parse(rawEvent);
    const payloadHash = eventPayloadHash(event);
    const locked = await tx<Array<{ id: string; contact_id: string; conversation_id: string }>>`
        SELECT id, contact_id, conversation_id
        FROM call_sessions WHERE id = ${event.call_id}::uuid FOR UPDATE
      `;
      if (!locked[0]) throw new Error('CALL_NOT_FOUND');
      const inserted = await tx<Array<{ id: string }>>`
        INSERT INTO call_events (
          call_id, provider, event_id, event_type, sequence, occurred_at, payload, payload_hash
        ) VALUES (
          ${event.call_id}::uuid, ${event.provider}, ${event.event_id}, ${event.event_type},
          ${event.sequence}, ${event.occurred_at}::timestamptz, ${tx.json(event.payload)}, decode(${payloadHash}, 'hex')
        )
        ON CONFLICT (provider, event_id) DO NOTHING
        RETURNING id
      `;
      const persistence: 'recorded' | 'duplicate' = inserted.length > 0 ? 'recorded' : 'duplicate';
      if (inserted.length === 0) {
        const existing = await tx<Array<{ call_id: string; payload_hash_hex: string }>>`
          SELECT event.call_id, encode(event.payload_hash, 'hex') AS payload_hash_hex
          FROM call_events AS event
          WHERE event.provider = ${event.provider} AND event.event_id = ${event.event_id}
        `;
        if (existing[0]?.call_id !== event.call_id || existing[0]?.payload_hash_hex !== eventPayloadHash(event)) {
          throw new Error('CALL_EVENT_REPLAY_CONFLICT');
        }
      }
      if (event.payload.event_type === 'analyzed') {
        if (inserted[0] && event.payload.analysis.voice_memory_candidates?.length) {
          for (const memory of event.payload.analysis.voice_memory_candidates) {
            await tx`
              SELECT outcome, memory_id, superseded_memory_id
              FROM record_selected_voice_memory(
                ${locked[0].contact_id}::uuid,
                ${locked[0].conversation_id}::uuid,
                ${inserted[0].id}::uuid,
                ${memory.type},
                ${memory.key},
                ${memory.value},
                ${memory.source_quote},
                ${memory.confidence},
                ${memory.dedupe_hash},
                ${memory.ttl_days},
                ${event.call_id}::uuid
              )
            `;
          }
        }
        const rows = await tx<Array<{
          event_id: string; event_type: CallEvent['event_type']; sequence: number;
          occurred_at: Date | string; provider: CallEvent['provider']; payload: unknown;
        }>>`
          SELECT event_id, event_type, sequence, occurred_at, provider, payload
          FROM call_events
          WHERE call_id = ${event.call_id}::uuid AND event_type = 'analyzed'
          ORDER BY event_id
        `;
        const events = rows.map((row) => CallEventSchema.parse({
          schema_version: 1,
          event_id: row.event_id,
          call_id: event.call_id,
          event_type: row.event_type,
          sequence: row.sequence,
          occurred_at: iso(row.occurred_at),
          provider: row.provider,
          payload: row.payload,
        }));
        const analysis = mergeCallAnalyses(events);
        await this.convergeRetellAnalysis(tx, event.call_id, analysis);
        await this.convergeDoNotContact(tx, event.call_id, analysis);
      }
      // Keep the durable event and the call_sessions snapshot in one commit.
      // The public recordCallEvent API may perform a redundant recompute after
      // this transaction; it is then an idempotent read/repair, never the first
      // visible projection of an already-persisted webhook.
    const projection = await this.recomputeProjectionOnTransaction(tx, event.call_id);
    return { persistence, projection };
  }

  /**
   * Retell analysis is a bounded fact envelope, not a second contact system.
   * Only the call's canonical workspace membership can authorize the email
   * update; the stable six-column projection is then refreshed from that
   * same membership. Replays intentionally run this idempotent convergence
   * again so a delivery interrupted after the event insert can heal.
   */
  private async convergeRetellAnalysis(db: SqlExecutor, callId: string, analysis: CallAnalysis): Promise<void> {
    const email = analysis.email_capturado;
    const rows = await db<Array<{
      contact_id: string;
      workspace_id: string;
      workspace_slug: string;
      source_order: string | number | null;
      name: string | null;
      email: string | null;
      phone: string;
      declared_phone: string | null;
      contact_profile_v1: StoredContactProfileV1 | null;
      selected_payment_plan: string | null;
      course_name: string | null;
      course_code: string | null;
    }>>`
      SELECT
        cs.contact_id,
        canonical_workspace.id AS workspace_id,
        canonical_workspace.slug AS workspace_slug,
        source.conversation_seq AS source_order,
        contact.name,
        contact.email,
        contact.phone,
        contact.declared_phone,
        contact.contact_profile_v1,
        state.selected_payment_plan,
        offering.display_name AS course_name,
        NULLIF(btrim(cs.context_snapshot ->> 'curso_interes'), '') AS course_code
      FROM call_sessions AS cs
      JOIN messages AS source
        ON source.id = cs.source_turn_id
       AND source.conversation_id = cs.conversation_id
       AND source.contact_id = cs.contact_id
       AND source.direction = 'inbound'
      JOIN contacts AS contact
        ON contact.id = cs.contact_id
       AND contact.deleted_at IS NULL
      JOIN workspaces AS canonical_workspace
        ON canonical_workspace.id = cs.workspace_id
       AND canonical_workspace.status = 'active'
      JOIN workspace_contacts AS canonical_membership
        ON canonical_membership.workspace_id = cs.workspace_id
       AND canonical_membership.contact_id = cs.contact_id
       AND canonical_membership.lifecycle_status = 'active'
      LEFT JOIN conversation_sales_context_states_v1 AS state
        ON state.workspace_id = cs.workspace_id
       AND state.conversation_id = cs.conversation_id
       AND state.contact_id = cs.contact_id
      LEFT JOIN offerings AS offering
        ON offering.workspace_id = canonical_workspace.id
       AND offering.code = NULLIF(btrim(cs.context_snapshot ->> 'curso_interes'), '')
       AND offering.status = 'active'
      WHERE cs.id = ${callId}::uuid
        AND cs.provider = 'retell'
      LIMIT 1
      FOR UPDATE OF contact
    `;
    const row = rows[0];
    if (!row) return;

    let canonical: ReturnType<typeof contactProfileValuesV1> | null = isAgentOwnedContactProfileV1(row.contact_profile_v1)
      ? contactProfileValuesV1(row.contact_profile_v1) : null;
    if (canonical && email) {
      const [source] = await db<Array<{ id: string; event_id: string; occurred_at: Date | string }>>`
        SELECT id, event_id, occurred_at FROM call_events WHERE call_id = ${callId}::uuid
          AND provider = 'retell' AND event_type = 'analyzed' AND payload#>>'{analysis,email_capturado}' = ${email}
        ORDER BY CASE WHEN event_id LIKE 'retell:webhook:%' THEN 0
          WHEN event_id LIKE 'retell:call_analyzed:%' THEN 1 ELSE 2 END, event_id LIMIT 1
      `;
      if (!source) return;
      const result = await applyStructuredVoiceContactProfileV1(db, { contactId: row.contact_id, callId,
        source: { kind: 'retell_analysis', event_key: source.event_id, occurred_at: iso(source.occurred_at), source_call_event_id: source.id },
        values: { correo: email } });
      if (result.receipt.rejections.length) return;
      canonical = contactProfileValuesV1((await loadContactProfileV1(row.contact_id, db))!);
    }
    const canonicalEmail = (canonical ? canonical.correo : email ?? row.email) ?? '';
    const identity = canonical ? { nombre: canonical.nombre ?? '', apellido: canonical.apellido ?? '' }
      : row.name ? splitFullName(row.name) : null;
    if (!identity?.nombre.trim()) return; // surname is optional after a call (owner 2026-12-15)
    // Retell's declared course is bounded evidence only. A commercial Sheet
    // row requires an active offering resolved in the canonical workspace.
    const course = row.course_name;
    if (!course?.trim() || row.source_order === null) return;

    const sheetsFromEnvironment = loadSheetsProjectionConfig();
    const existingProjection = await db<Array<{ spreadsheet_id: string; tab_name: string }>>`
      SELECT spreadsheet_id, tab_name
      FROM sheet_projection_rows
      WHERE projection_key = ${leadProjectionKey(row.workspace_id, row.contact_id)}
      LIMIT 1
    `;
    let configuredWorkspaceSlug: string | null = null;
    try {
      configuredWorkspaceSlug = loadBusinessWorkspaceConfig().workspaceSlug;
    } catch {
      configuredWorkspaceSlug = null;
    }
    const sheets = resolveRetellProjectionTarget({
      configuredWorkspaceSlug,
      canonicalWorkspaceSlug: row.workspace_slug,
      globalSheets: sheetsFromEnvironment
        ? { spreadsheetId: sheetsFromEnvironment.spreadsheetId, tabName: sheetsFromEnvironment.tabName }
        : null,
      existingProjection: existingProjection[0]
        ? { spreadsheetId: existingProjection[0].spreadsheet_id, tabName: existingProjection[0].tab_name }
        : null,
    });
    if (!sheets) return;

    const sourceOrder = Number(row.source_order);
    if (!Number.isSafeInteger(sourceOrder) || sourceOrder < 0) return;
    const projection = await enqueueLeadProjection({
      workspaceId: row.workspace_id,
      contactId: row.contact_id,
      spreadsheetId: sheets.spreadsheetId,
      tabName: sheets.tabName,
      sourceOrder: agentBLeadProjectionSourceOrder(sourceOrder),
      sourceKey: `retell-call:${callId}`,
      nombre: identity.nombre,
      apellido: identity.apellido,
      email: canonicalEmail,
      telefono: (canonical ? canonical.telefono : row.declared_phone) ?? contactChannelPhone7602(row.contact_id, row.phone),
      cursoInteres: course,
      plan: row.selected_payment_plan ?? undefined,
      ultimaSenal: 'retell_post_call_analysis_email_captured',
      traceId: callId,
    }, { sql: db });
    // A late event cannot win the outbox ordering fence and then mutate the
    // canonical contact independently of that projection decision.
    if (!projection?.changed) return;
    if (!canonical && email && row.email !== email) {
      await db`
        UPDATE contacts
        SET email = ${email}
        WHERE id = ${row.contact_id}::uuid
          AND deleted_at IS NULL
          AND (contact_profile_v1 IS NULL OR contact_profile_v1->>'owner' IS DISTINCT FROM 'agent_a_v1')
      `;
    }
  }

  /**
   * Consent is a canonical projection, not merely an analysis field. Persist
   * it under the same call-session lock/transaction as the analyzed event so
   * a late DNC is visible to every messaging boundary before the sweep runs.
   * The stable event key is shared with the post-call revocation path.
   */
  private async convergeDoNotContact(
    db: SqlExecutor,
    callId: string,
    analysis: CallAnalysis,
  ): Promise<void> {
    // mergeCallAnalyses sets the flag only for a resolved opt-out; an
    // in-call label alone is a claim and must not revoke consent.
    if (analysis.pidio_no_contactar !== true) return;

    const existing = await db<Array<{ id: string }>>`
      SELECT id FROM consent_events
      WHERE event_key = ${`call:${callId}:no_contactar`}
      LIMIT 1
    `;
    if (existing[0]) return;

    const rows = await db<Array<{ contact_id: string; channel: string }>>`
      SELECT session.contact_id, conversation.channel
      FROM call_sessions AS session
      JOIN conversations AS conversation
        ON conversation.id = session.conversation_id
       AND conversation.contact_id = session.contact_id
      WHERE session.id = ${callId}::uuid
    `;
    const contactId = rows[0]?.contact_id;
    const channel = rows[0]?.channel;
    if (!contactId || !channel) throw new Error('CALL_CONTACT_NOT_FOUND');

    // No system_call_result exists yet during analysis ingestion. Keeping the
    // source event NULL is intentional; later revocation reuses this existing
    // idempotency record instead of rebinding the key to a marker UUID.
    await db`
      SELECT * FROM record_contact_permission_event(
        ${`call:${callId}:no_contactar`},
        ${contactId}::uuid,
        ${channel},
        'revoked',
        'call_analysis_no_contactar',
        NULL::uuid,
        ${db.json({ call_id: callId })},
        now()
      )
    `;
  }

  async recomputeProjection(callId: string): Promise<CallProjection> {
    return this.db.begin(async (tx) => this.recomputeProjectionOnTransaction(tx, callId));
  }

  private async recomputeProjectionOnTransaction(
    tx: postgres.TransactionSql,
    callId: string,
  ): Promise<CallProjection> {
      const sessions = await tx<Array<{ status: string; provider: CallEvent['provider']; provider_call_id: string | null }>>`
        SELECT status, provider, provider_call_id FROM call_sessions WHERE id = ${callId}::uuid FOR UPDATE
      `;
      if (!sessions[0]) throw new Error('CALL_NOT_FOUND');
      const rows = await tx<Array<{
        event_id: string; event_type: CallEvent['event_type']; sequence: number;
        occurred_at: Date | string; provider: CallEvent['provider']; payload: unknown;
      }>>`
        SELECT event_id, event_type, sequence, occurred_at, provider, payload
        FROM call_events WHERE call_id = ${callId}::uuid
        ORDER BY occurred_at, sequence, id
      `;
      const events = rows.map((row) => CallEventSchema.parse({
        schema_version: 1,
        event_id: row.event_id,
        call_id: callId,
        event_type: row.event_type,
        sequence: row.sequence,
        occurred_at: iso(row.occurred_at),
        provider: row.provider,
        payload: row.payload,
      }));
      const projection = projectCallState({
        providerAccepted: sessions[0].provider_call_id !== null,
        cancelledAt: sessions[0].status === 'cancelled' ? new Date().toISOString() : null,
        events,
      });
      // Legacy fixtures/calls can already be terminal before their lifecycle
      // events are replayed. Analysis convergence must never regress that
      // durable terminal status to provider_accepted/requested.
      const terminalStatuses = new Set(['completed', 'failed', 'no_answer', 'timed_out', 'cancelled']);
      const projectedStatus = terminalStatuses.has(sessions[0].status)
        ? sessions[0].status as CallProjection['status']
        : projection.status;
      let canonicalResult = projection.result;
      if (canonicalResult === 'venta_confirmada') {
        const paid = sessions[0].provider === 'retell'
          ? await hasRetellStripePayment(tx, callId)
          : (await tx`
              SELECT 1 FROM payments p JOIN call_sessions cs
                ON cs.workspace_id = p.workspace_id AND cs.contact_id = p.contact_id
              WHERE cs.id = ${callId}::uuid AND p.status = 'paid' LIMIT 1
            `).length > 0;
        if (!paid) canonicalResult = null;
      }
      if (canonicalResult === 'link_enviado_sin_pago') {
        const receipts = await loadRetellActionReceipts(tx, callId);
        if (!receipts.paymentLinkSent) canonicalResult = null;
      }
      if (canonicalResult === 'seguimiento_agendado') {
        const receipts = await loadRetellActionReceipts(tx, callId);
        if (!receipts.followupScheduled) canonicalResult = null;
      }
      await tx`
        UPDATE call_sessions
        SET status = ${projectedStatus}, analysis_status = ${projection.analysisStatus},
            result = ${canonicalResult},
            started_at = CASE WHEN ${projectedStatus} IN ('in_progress', 'completed') THEN COALESCE(started_at, now()) ELSE started_at END,
            completed_at = CASE WHEN ${projectedStatus} IN ('completed', 'failed', 'no_answer', 'timed_out', 'cancelled') THEN COALESCE(completed_at, now()) ELSE completed_at END,
            -- C-21: the follow-up normally runs from after(); if that dies, this durable marker lets the
            -- retell-recovery sweep take it (the 3 min gap avoids racing the live after(); the send is
            -- idempotent via post-call:<id>). Only the first terminal projection arms it.
            post_call_followup_next_at = CASE
              WHEN completed_at IS NULL AND post_call_followup_next_at IS NULL AND post_call_followup_attempts = 0
                AND ${projectedStatus} IN ('completed', 'failed', 'no_answer', 'timed_out', 'cancelled')
              THEN now() + interval '3 minutes' ELSE post_call_followup_next_at END
        WHERE id = ${callId}::uuid
      `;
      return { ...projection, status: projectedStatus, result: canonicalResult };
  }
}
