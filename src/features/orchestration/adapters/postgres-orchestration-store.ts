import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { sql } from '@/lib/db/orchestrator';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';
import type { DbClient } from '@/lib/db/types';
import type {
  BatchClaim,
  BatchCompletion,
  BatchMembership,
  BatchMessage,
  ClaimBatchInput,
  ClaimedBatchContext,
  ClaimedCallFacts,
  ClaimedTurnFacts,
  CompleteBatchInput,
  OpenOrJoinBatchInput,
  OrchestrationStore,
  StaleClaim,
} from '../ports/orchestration-store';
import { CALL_START_TIMEOUT_SECONDS } from '@/features/calls/domain/call-timeouts';

/**
 * PostgreSQL adapter for the orchestration store.
 *
 * Every mutation is a single call into a SQL function from
 * `20260811020001_inbound_batches.sql`. Keeping the logic in the database is
 * what makes the claim safe: five concurrent claimers serialize on one row lock
 * and the losers re-evaluate the predicate against the winner's row, so exactly
 * one token is ever issued — no application lock, no Redis.
 *
 * `openOrJoinBatch` accepts the caller's transaction handle because it has to
 * commit atomically with the inbound it is attaching. The claim deliberately
 * does NOT: it runs on the pool at READ COMMITTED, where the row lock gives the
 * single-winner guarantee without inviting 40001 storms at 150 concurrent
 * conversations.
 */

interface MembershipRow {
  batch_id: string;
  joined: boolean;
  state: BatchMembership['state'];
  due_at: Date;
  hard_deadline_at: Date;
  conversation_seq: string | number;
  message_count: number;
}

interface ClaimRow {
  outcome: BatchClaim['outcome'];
  batch_id: string;
  claim_token: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  due_at: Date | null;
  hard_deadline_at: Date | null;
  lease_until: Date | null;
  retry_after_ms: number;
  message_count: number;
  stolen: boolean;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function requireIso(value: Date | null, field: string): string {
  const parsed = iso(value);
  if (!parsed) throw new Error(`Orchestration store returned a null ${field}`);
  return parsed;
}

function jsonIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class PostgresOrchestrationStore implements OrchestrationStore {
  constructor(private readonly db: DbClient = sql) {}

  /** Bind the store to a transaction so batching commits with its inbound. */
  withTransaction(db: DbClient): PostgresOrchestrationStore {
    return new PostgresOrchestrationStore(db);
  }

  async openOrJoinBatch(input: OpenOrJoinBatchInput): Promise<BatchMembership> {
    const rows = await this.db<MembershipRow[]>`
      SELECT batch_id, joined, state, due_at, hard_deadline_at, conversation_seq, message_count
      FROM open_or_join_inbound_batch(
        ${input.conversation_id}::uuid,
        ${input.contact_id}::uuid,
        ${input.message_id}::uuid,
        ${input.window_ms ?? 2000},
        ${input.hard_deadline_ms ?? 4000}
      )
    `;
    const row = rows[0];
    if (!row) throw new Error('open_or_join_inbound_batch returned no row');

    return {
      batch_id: row.batch_id,
      joined: row.joined,
      state: row.state,
      due_at: requireIso(row.due_at, 'due_at'),
      hard_deadline_at: requireIso(row.hard_deadline_at, 'hard_deadline_at'),
      conversation_seq: Number(row.conversation_seq),
      message_count: Number(row.message_count),
    };
  }

  async claimBatch(input: ClaimBatchInput): Promise<BatchClaim> {
    // Direct WhatsApp jobs use v2 (safe takeover from a claimer whose job lease is gone); every other
    // claimer keeps the original function, which stays untouched in the shared database.
    const directJob = input.claimed_by.startsWith('whatsapp-direct:');
    const rows = await (directJob ? this.db<ClaimRow[]>`
      SELECT
        outcome, batch_id, claim_token, conversation_id, contact_id,
        due_at, hard_deadline_at, lease_until, retry_after_ms, message_count, stolen
      FROM claim_inbound_batch_v2(
        ${input.batch_id}::uuid,
        ${input.claimed_by},
        ${input.lease_ms ?? 120000}
      )
    ` : this.db<ClaimRow[]>`
      SELECT
        outcome, batch_id, claim_token, conversation_id, contact_id,
        due_at, hard_deadline_at, lease_until, retry_after_ms, message_count, stolen
      FROM claim_inbound_batch(
        ${input.batch_id}::uuid,
        ${input.claimed_by},
        ${input.lease_ms ?? 120000}
      )
    `);
    const row = rows[0];
    if (!row) throw new Error('claim_inbound_batch returned no row');

    return {
      outcome: row.outcome,
      batch_id: row.batch_id,
      claim_token: row.claim_token,
      conversation_id: row.conversation_id,
      contact_id: row.contact_id,
      due_at: iso(row.due_at),
      hard_deadline_at: iso(row.hard_deadline_at),
      lease_until: iso(row.lease_until),
      retry_after_ms: Number(row.retry_after_ms),
      message_count: Number(row.message_count),
      stolen: row.stolen,
    };
  }

  async completeBatch(input: CompleteBatchInput): Promise<BatchCompletion> {
    const rows = await this.db<Array<{
      outcome: BatchCompletion['outcome'];
      batch_id: string;
      state: BatchCompletion['state'];
    }>>`
      SELECT outcome, batch_id, state
      FROM complete_inbound_batch(
        ${input.batch_id}::uuid,
        ${input.claim_token}::uuid,
        ${input.last_error_code ?? null}
      )
    `;
    const row = rows[0];
    if (!row) throw new Error('complete_inbound_batch returned no row');
    return { outcome: row.outcome, batch_id: row.batch_id, state: row.state };
  }

  /**
   * Idempotent close that needs no claim token: the persisted decision of a message in the batch is the
   * proof. For direct WhatsApp, where the job that holds the lease can be replaced or fail to close.
   */
  async completeBatchByDecision(batch_id: string): Promise<'completed' | 'duplicate' | 'no_decision' | 'not_found'> {
    const [row] = await this.db<Array<{ outcome: 'completed' | 'duplicate' | 'no_decision' | 'not_found' }>>`
      SELECT complete_inbound_batch_by_decision(${batch_id}::uuid) AS outcome`;
    return row!.outcome;
  }

  async listBatchMessages(batch_id: string): Promise<BatchMessage[]> {
    // The batch's own identity scopes the read; there is no way to widen it to
    // another contact or conversation from the caller side.
    const rows = await this.db<Array<{
      id: string;
      conversation_seq: string | number;
      content: string;
      created_at: Date;
      message_type: string | null;
      opt_out_ack_eligible: boolean;
      effective_occurred_at: Date;
    }>>`
      SELECT
        m.id,
        m.conversation_seq,
        m.content,
        m.created_at,
        message_occurrence_v1(m.metadata, m.created_at) AS effective_occurred_at,
        COALESCE(m.metadata ->> 'message_type', 'text') AS message_type,
        COALESCE(m.metadata ->> 'opt_out_ack_eligible', 'false') = 'true'
          AS opt_out_ack_eligible
      FROM messages AS m
      JOIN inbound_batches AS b
        ON b.id = m.batch_id
       AND b.conversation_id = m.conversation_id
       AND b.contact_id = m.contact_id
      WHERE m.batch_id = ${batch_id}::uuid
      ORDER BY effective_occurred_at ASC, m.conversation_seq ASC, m.id ASC
    `;

    return rows.map((row) => ({
      id: row.id,
      conversation_seq: Number(row.conversation_seq),
      content: row.content,
      created_at: row.created_at.toISOString(),
      occurred_at: row.effective_occurred_at.toISOString(),
      message_type: row.message_type ?? 'text',
      opt_out_ack_eligible: row.opt_out_ack_eligible,
    }));
  }

  async loadClaimedBatchContext(input: {
    batch_id: string;
    recent_turns_limit: number;
  }): Promise<ClaimedBatchContext | null> {
    const limit = Math.min(Math.max(input.recent_turns_limit, 1), 20);
    const { workspaceSlug } = loadBusinessWorkspaceConfig();
    // The brain consumes logical interventions, not physical bubbles. Keeping
    // this equal to the bounded request prevents a 20-row read from silently
    // collapsing to only three customer/agent exchanges.
    const logicalLimit = limit;
    type JsonBatchMessage = {
      id: string;
      conversation_seq: string | number;
      content: string;
      created_at: Date | string;
      occurred_at?: string;
      message_type: string | null;
      opt_out_ack_eligible: boolean;
    };
    type JsonRecentTurn = {
      id?: string;
      direction: 'inbound' | 'outbound';
      content: string;
      created_at: Date | string;
      batch_id: string | null;
      in_reply_to: string | null;
      part_index: number;
    };
    type SnapshotRow = {
      contact_id: string;
      contact_status: 'prospecto' | 'cliente' | 'inactivo';
      name: string | null;
      lifecycle_status: 'active' | 'blocked' | 'deleted' | null;
      deleted_at: Date | null;
      consent_status: 'unknown' | 'granted' | 'revoked' | null;
      opted_in_at: Date;
      pending_turns: number;
      summary: string | null;
      summary_version: number;
      summary_updated_at: Date | null;
      representative_turn_id: string;
      unsupported_message: boolean;
      decision_id: string | null;
      outbound_id: string | null;
      delivery_state: string | null;
      next_state: 'completed' | 'waiting_user' | null;
      batch_messages: JsonBatchMessage[];
      recent_turns: JsonRecentTurn[];
      silence_offer_reserved: boolean;
      prior_lead_replies: number;
      prior_agent_replies: number;
      logical_recent_turns: JsonRecentTurn[];
      open_offer: { decision_id: string; offered_at: Date | string } | null;
      open_retry_prompt: { call_id: string; offered_at: Date | string } | null;
      active_call: { call_id: string; status: string } | null;
      last_call_result: {
        call_id: string;
        result: string | null;
        ended_at: Date | string;
        announced_to_customer?: boolean;
      } | null;
      last_decline_at: Date | string | null;
    };

    const rows = await this.db<SnapshotRow[]>`
      SELECT
        c.id AS contact_id,
        -- Count delivered replies across sessions, grouping multipart sends by
        -- their source turn. Three or more is already outside the opening.
        (SELECT count(*)::int FROM (
          SELECT DISTINCT reply.in_reply_to
          FROM messages reply
          WHERE reply.contact_id = b.contact_id AND reply.direction = 'outbound'
            AND reply.in_reply_to IS NOT NULL AND reply.in_reply_to <> b.representative_turn_id
            AND (NOT EXISTS (SELECT 1 FROM outbound_deliveries d WHERE d.message_id = reply.id)
              OR EXISTS (SELECT 1 FROM outbound_deliveries d WHERE d.message_id = reply.id
                AND (d.provider_message_id IS NOT NULL OR d.state IN ('submitted', 'delivered'))))
          LIMIT 3
        ) prior_replies) AS prior_lead_replies,
        -- Real agent replies of THIS conversation (owner rule 2026-12-16: the
        -- second one carries the call invitation). Technical fallbacks, policy
        -- continuity, opt-out/complaint acknowledgements and anything without
        -- a delivered visible reply do not count.
        (SELECT count(*)::int FROM (
          SELECT DISTINCT reply.in_reply_to
          FROM messages reply
          JOIN agent_decisions real_reply ON real_reply.turn_id = reply.in_reply_to
          WHERE reply.conversation_id = b.conversation_id AND reply.contact_id = b.contact_id
            AND reply.direction = 'outbound'
            AND reply.in_reply_to <> b.representative_turn_id
            AND real_reply.decision_kind IN ('reply', 'clarify')
            AND real_reply.response_type IN ('social_reply', 'commercial_reply', 'clarification', 'call_offer')
            AND real_reply.model_name NOT LIKE 'policy:%'
            AND (NOT EXISTS (SELECT 1 FROM outbound_deliveries d WHERE d.message_id = reply.id)
              OR EXISTS (SELECT 1 FROM outbound_deliveries d WHERE d.message_id = reply.id
                AND (d.provider_message_id IS NOT NULL OR d.state IN ('submitted', 'delivered'))))
          LIMIT 3
        ) real_replies) AS prior_agent_replies,
        EXISTS (SELECT 1 FROM conversation_sales_context_states_v1 sc
          WHERE sc.conversation_id=b.conversation_id AND sc.contact_id=b.contact_id
            AND sc.silence_offer_reservation IS NOT NULL) AS silence_offer_reserved,
        c.status AS contact_status,
        c.name,
        c.lifecycle_status,
        c.deleted_at,
        ccp.consent_status,
        c.opted_in_at,
        c.pending_turns,
        c.summary,
        c.summary_version,
        c.summary_updated_at,
        b.representative_turn_id,
        NOT EXISTS (
          SELECT 1
          FROM messages AS readable
          WHERE readable.id = ANY(iv.ids)
            AND COALESCE(readable.metadata ->> 'message_type', 'text') <> 'unsupported'
        ) AS unsupported_message,
        ad.id AS decision_id,
        ad.outbound_message_id AS outbound_id,
        od.state AS delivery_state,
        ad.next_state,
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', bm.id,
              'conversation_seq', bm.conversation_seq,
              'content', bm.content,
              'created_at', bm.created_at,
              'occurred_at', bm.metadata ->> 'occurred_at',
              'message_type', COALESCE(bm.metadata ->> 'message_type', 'text'),
              'opt_out_ack_eligible',
                COALESCE(bm.metadata ->> 'opt_out_ack_eligible', 'false') = 'true'
            ) ORDER BY
              message_occurrence_v1(bm.metadata, bm.created_at),
              bm.conversation_seq,
              bm.id
          )
          -- Owner 2026-11-10: the whole current intervention (every inbound
          -- message since the agent's last reply), not only this batch, so a
          -- superseded turn's messages keep their intent in the new generation.
          FROM messages AS bm WHERE bm.id = ANY(iv.ids)
        ), '[]'::jsonb) AS batch_messages,
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', recent.id,
              'direction', recent.direction,
              'content', recent.content,
              'created_at', recent.created_at,
              'batch_id', recent.batch_id,
              'in_reply_to', recent.in_reply_to,
              'part_index', recent.part_index
            ) ORDER BY recent.occurred_at, recent.part_index, recent.id
          )
          FROM (
            SELECT
              rm.id, rm.direction, rm.content, rm.created_at, rm.batch_id, rm.in_reply_to,
              rm.part_index, message_occurrence_v1(rm.metadata, rm.created_at) AS occurred_at
            FROM messages AS rm
            WHERE (rm.conversation_id = b.conversation_id OR EXISTS (
              SELECT 1 FROM conversation_history_recovery_links recovery
              JOIN workspaces workspace ON workspace.id = recovery.workspace_id
              JOIN conversations source ON source.id = recovery.source_conversation_id AND source.status = 'closed'
              WHERE recovery.canonical_conversation_id = b.conversation_id
                AND recovery.source_conversation_id = rm.conversation_id
                AND recovery.contact_id = b.contact_id AND recovery.channel = conv.channel
                AND workspace.slug = ${workspaceSlug} AND workspace.status = 'active'
            ))
              AND rm.contact_id = b.contact_id
              AND rm.batch_id IS DISTINCT FROM b.id
              AND rm.id <> ALL(iv.ids)
              AND (rm.direction <> 'outbound'
                OR NOT EXISTS (SELECT 1 FROM outbound_deliveries known WHERE known.message_id = rm.id)
                OR EXISTS (SELECT 1 FROM outbound_deliveries sent WHERE sent.message_id = rm.id
                  AND (sent.provider_message_id IS NOT NULL OR sent.state IN ('submitted', 'delivered'))))
            ORDER BY message_occurrence_v1(rm.metadata, rm.created_at) DESC, rm.part_index DESC, rm.id DESC
            LIMIT ${limit}
          ) AS recent
        ), '[]'::jsonb) AS recent_turns,
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'direction', logical.direction,
              'content', logical.content,
              'created_at', logical.created_at,
              'batch_id', NULL,
              'in_reply_to', NULL,
              'part_index', 0
            ) ORDER BY logical.last_created_at
          )
          FROM (
            SELECT
              grouped.direction,
              string_agg(
                grouped.content,
                E'\n' ORDER BY grouped.occurred_at, grouped.part_index, grouped.id
              ) AS content,
              max(grouped.created_at) AS created_at,
              max(grouped.occurred_at) AS last_created_at
            FROM (
              SELECT
                rm.id,
                rm.direction,
                rm.content,
                rm.created_at,
                message_occurrence_v1(rm.metadata, rm.created_at) AS occurred_at,
                rm.conversation_seq,
                rm.part_index,
                CASE
                  WHEN rm.direction = 'inbound' AND rm.batch_id IS NOT NULL
                    THEN 'inbound:' || rm.batch_id::text
                  WHEN rm.direction = 'outbound' AND rm.in_reply_to IS NOT NULL
                    THEN 'outbound:' || rm.in_reply_to::text
                  ELSE 'physical:' || rm.id::text
                END AS logical_turn_id
              FROM messages AS rm
              WHERE (rm.conversation_id = b.conversation_id OR EXISTS (
              SELECT 1 FROM conversation_history_recovery_links recovery
              JOIN workspaces workspace ON workspace.id = recovery.workspace_id
              JOIN conversations source ON source.id = recovery.source_conversation_id AND source.status = 'closed'
              WHERE recovery.canonical_conversation_id = b.conversation_id
                AND recovery.source_conversation_id = rm.conversation_id
                AND recovery.contact_id = b.contact_id AND recovery.channel = conv.channel
                AND workspace.slug = ${workspaceSlug} AND workspace.status = 'active'
            ))
                AND rm.contact_id = b.contact_id
                AND rm.batch_id IS DISTINCT FROM b.id
                AND rm.id <> ALL(iv.ids)
              AND (rm.direction <> 'outbound'
                OR NOT EXISTS (SELECT 1 FROM outbound_deliveries known WHERE known.message_id = rm.id)
                OR EXISTS (SELECT 1 FROM outbound_deliveries sent WHERE sent.message_id = rm.id
                  AND (sent.provider_message_id IS NOT NULL OR sent.state IN ('submitted', 'delivered'))))
            ) AS grouped
            GROUP BY grouped.logical_turn_id, grouped.direction
            ORDER BY max(grouped.occurred_at) DESC
            LIMIT ${logicalLimit}
          ) AS logical
        ), '[]'::jsonb) AS logical_recent_turns,
        (
          SELECT jsonb_build_object(
            'decision_id', offer.id,
            'offered_at', offer.created_at
          )
          FROM agent_a_voice_offers AS offer
          JOIN messages AS offer_message ON offer_message.id = offer.turn_id
          WHERE offer_message.contact_id = b.contact_id
            AND offer_message.conversation_id = b.conversation_id
            AND NOT EXISTS (
              SELECT 1
              FROM call_sessions AS consumed_call
              WHERE consumed_call.contact_id = offer_message.contact_id
                AND consumed_call.conversation_id = offer_message.conversation_id
                AND consumed_call.requested_at >= offer.created_at
            )
          ORDER BY offer.created_at DESC
          LIMIT 1
        ) AS open_offer,
        (
          SELECT jsonb_build_object(
            'call_id', retry_call.id,
            'offered_at', COALESCE(retry_event.processed_at, retry_event.received_at)
          )
          FROM channel_events AS retry_event
          JOIN call_sessions AS retry_call
            ON retry_event.external_event_id = 'system:call_result:' || retry_call.id::text
          WHERE retry_event.event_kind = 'system_call_result'
            AND retry_event.status = 'processed'
            AND retry_event.contact_id = b.contact_id
            AND retry_call.contact_id = b.contact_id
            AND retry_call.conversation_id = b.conversation_id
            AND (
              COALESCE(retry_event.payload #> '{followup,allowed_next_steps}', '[]'::jsonb) ? 'retry_call'
              OR COALESCE(retry_event.payload #> '{followup,allowed_next_steps}', '[]'::jsonb) ? 'retry_call_later'
            )
            AND NOT EXISTS (
              SELECT 1
              FROM call_sessions AS newer_call
              WHERE newer_call.contact_id = retry_call.contact_id
                AND newer_call.conversation_id = retry_call.conversation_id
                AND newer_call.requested_at > retry_call.requested_at
            )
          ORDER BY COALESCE(retry_event.processed_at, retry_event.received_at) DESC
          LIMIT 1
        ) AS open_retry_prompt,
        (
          SELECT jsonb_build_object('call_id', active.id, 'status', active.status)
          FROM call_sessions AS active
          WHERE active.contact_id = b.contact_id
            AND active.conversation_id = b.conversation_id
            AND active.status IN (
              'requested', 'dispatching', 'provider_accepted',
              'dispatch_ambiguous', 'in_progress'
            )
            AND (
              active.status <> 'provider_accepted'
              OR active.provider_accepted_at IS NULL
              OR active.retell_recheck_at > now()
              OR active.provider_accepted_at > now() - make_interval(secs => ${CALL_START_TIMEOUT_SECONDS})
            )
          ORDER BY active.created_at DESC
          LIMIT 1
        ) AS active_call,
        (
          SELECT jsonb_build_object(
            'call_id', terminal.id,
            'result', terminal.result,
            'ended_at', COALESCE(terminal.completed_at, terminal.updated_at),
            -- A delivered reply after the call ended (the post-call message
            -- or an Agent A turn) told the customer; otherwise A must say it.
            'announced_to_customer', EXISTS (
              SELECT 1 FROM messages AS told
              JOIN outbound_deliveries AS told_delivery ON told_delivery.message_id = told.id
                AND told_delivery.state IN ('submitted', 'delivered')
              WHERE told.conversation_id = terminal.conversation_id AND told.contact_id = terminal.contact_id
                AND told.direction = 'outbound'
                AND told.created_at > COALESCE(terminal.completed_at, terminal.updated_at)
            )
          )
          FROM call_sessions AS terminal
          WHERE terminal.contact_id = b.contact_id
            AND terminal.conversation_id = b.conversation_id
            AND terminal.status IN (
              'completed', 'failed', 'no_answer', 'timed_out', 'cancelled'
            )
          ORDER BY COALESCE(terminal.completed_at, terminal.updated_at) DESC
          LIMIT 1
        ) AS last_call_result,
        (
          SELECT decline.created_at
          FROM agent_decisions AS decline
          JOIN messages AS decline_message ON decline_message.id = decline.turn_id
          WHERE decline_message.contact_id = b.contact_id
            AND decline_message.conversation_id = b.conversation_id
            AND decline.intent = 'commercial_decline'
          ORDER BY decline.created_at DESC
          LIMIT 1
        ) AS last_decline_at
      FROM inbound_batches AS b
      JOIN conversations AS conv
        ON conv.id = b.conversation_id AND conv.contact_id = b.contact_id
      JOIN contacts AS c ON c.id = b.contact_id
      LEFT JOIN contact_channel_permissions AS ccp
        ON ccp.contact_id = c.id AND ccp.channel = conv.channel
      LEFT JOIN agent_decisions AS ad ON ad.turn_id = b.representative_turn_id
      LEFT JOIN outbound_deliveries AS od ON od.message_id = ad.outbound_message_id
      -- The current intervention, computed once per claim (owner 2026-11-10).
      CROSS JOIN LATERAL (
        SELECT COALESCE(array_agg(current_turn.id), ARRAY[]::uuid[]) AS ids
        FROM agent_intervention_inbound_v1(b.representative_turn_id) AS current_turn
      ) AS iv
      WHERE b.id = ${input.batch_id}::uuid
      LIMIT 1
    `;

    const row = rows[0];
    if (!row) return null;
    return {
      facts: {
        contact: {
          id: row.contact_id,
          status: row.contact_status,
          name: row.name,
          lifecycle_status: row.lifecycle_status,
          deleted_at: jsonIso(row.deleted_at),
          consent_status: row.consent_status ?? 'unknown',
          opted_in_at: jsonIso(row.opted_in_at)!,
          pending_turns: Number(row.pending_turns),
        },
        summary: {
          text: redactModelSecrets(row.summary),
          version: Number(row.summary_version),
          updated_at: jsonIso(row.summary_updated_at),
        },
        recent_turns: (row.recent_turns ?? []).map((turn) => ({
          ...(turn.id ? { id: turn.id } : {}),
          direction: turn.direction,
          content: redactModelSecrets(turn.content),
          created_at: jsonIso(turn.created_at)!,
          batch_id: turn.batch_id,
          in_reply_to: turn.in_reply_to,
        })),
        representative_turn_id: row.representative_turn_id,
        unsupported_message: row.unsupported_message,
        existing_decision: row.decision_id
          ? {
              decision_id: row.decision_id,
              outbound_id: row.outbound_id,
              delivery_state: row.delivery_state,
              next_state: row.next_state ?? 'completed',
            }
          : null,
      },
      batch_messages: (row.batch_messages ?? []).map((message) => ({
        id: message.id,
        conversation_seq: Number(message.conversation_seq),
        content: message.content,
        created_at: jsonIso(message.created_at)!,
        ...(typeof message.occurred_at === 'string'
          ? { occurred_at: message.occurred_at }
          : {}),
        message_type: message.message_type ?? 'text',
        opt_out_ack_eligible: message.opt_out_ack_eligible,
      })),
      call_facts: {
        open_offer: row.open_offer
          ? {
              decision_id: row.open_offer.decision_id,
              offered_at: jsonIso(row.open_offer.offered_at)!,
            }
          : null,
        open_retry_prompt: row.open_retry_prompt
          ? {
              call_id: row.open_retry_prompt.call_id,
              offered_at: jsonIso(row.open_retry_prompt.offered_at)!,
            }
          : null,
        active_call: row.active_call,
        last_call_result: row.last_call_result
          ? {
              call_id: row.last_call_result.call_id,
              result: row.last_call_result.result,
              ended_at: jsonIso(row.last_call_result.ended_at)!,
              ...(typeof row.last_call_result.announced_to_customer === 'boolean'
                ? { announced_to_customer: row.last_call_result.announced_to_customer } : {}),
            }
          : null,
        last_decline_at: jsonIso(row.last_decline_at),
      },
      prior_lead_replies: row.prior_lead_replies,
      prior_agent_replies: row.prior_agent_replies,
      silence_offer_reserved: row.silence_offer_reserved,
      logical_recent_turns: (row.logical_recent_turns ?? []).map((turn) => ({
        direction: turn.direction,
        content: redactModelSecrets(turn.content),
        created_at: jsonIso(turn.created_at)!,
      })),
    };
  }

  async loadClaimedTurnFacts(input: {
    batch_id: string;
    recent_turns_limit: number;
  }): Promise<ClaimedTurnFacts | null> {
    const limit = Math.min(Math.max(input.recent_turns_limit, 1), 20);
    const { workspaceSlug } = loadBusinessWorkspaceConfig();

    const rows = await this.db<Array<{
      contact_id: string;
      contact_status: 'prospecto' | 'cliente' | 'inactivo';
      name: string | null;
      lifecycle_status: 'active' | 'blocked' | 'deleted' | null;
      deleted_at: Date | null;
      consent_status: 'unknown' | 'granted' | 'revoked' | null;
      opted_in_at: Date;
      pending_turns: number;
      summary: string | null;
      summary_version: number;
      summary_updated_at: Date | null;
      conversation_id: string;
      representative_turn_id: string;
      unsupported_message: boolean;
      decision_id: string | null;
      outbound_id: string | null;
      delivery_state: string | null;
      next_state: 'completed' | 'waiting_user' | null;
    }>>`
      SELECT
        c.id            AS contact_id,
        c.status        AS contact_status,
        c.name,
        c.lifecycle_status,
        c.deleted_at,
        ccp.consent_status,
        c.opted_in_at,
        c.pending_turns,
        c.summary,
        c.summary_version,
        c.summary_updated_at,
        b.conversation_id,
        b.representative_turn_id,
        -- A batch counts as unreadable only when every member is unreadable;
        -- one usable message is enough to answer normally.
        NOT EXISTS (
          SELECT 1 FROM messages AS bm
          WHERE bm.batch_id = b.id
            AND COALESCE(bm.metadata ->> 'message_type', 'text') <> 'unsupported'
        )               AS unsupported_message,
        ad.id           AS decision_id,
        ad.outbound_message_id AS outbound_id,
        od.state        AS delivery_state,
        ad.next_state
      FROM inbound_batches AS b
      JOIN conversations AS conv
        ON conv.id = b.conversation_id AND conv.contact_id = b.contact_id
      JOIN contacts AS c ON c.id = b.contact_id
      LEFT JOIN contact_channel_permissions AS ccp
        ON ccp.contact_id = c.id AND ccp.channel = conv.channel
      LEFT JOIN agent_decisions AS ad ON ad.turn_id = b.representative_turn_id
      LEFT JOIN outbound_deliveries AS od ON od.message_id = ad.outbound_message_id
      WHERE b.id = ${input.batch_id}::uuid
    `;

    const row = rows[0];
    if (!row) return null;

    const recent = await this.db<Array<{
      id: string;
      direction: 'inbound' | 'outbound';
      content: string;
      created_at: Date;
    }>>`
      SELECT id, direction, content, created_at
      FROM (
        SELECT direction, content, created_at, id, part_index,
          message_occurrence_v1(metadata, created_at) AS occurred_at
        FROM messages AS rm
        WHERE rm.contact_id = ${row.contact_id}::uuid
          AND (rm.conversation_id = ${row.conversation_id}::uuid OR EXISTS (
            SELECT 1 FROM conversation_history_recovery_links recovery
            JOIN workspaces workspace ON workspace.id = recovery.workspace_id
            JOIN conversations source ON source.id = recovery.source_conversation_id AND source.status = 'closed'
            WHERE recovery.canonical_conversation_id = ${row.conversation_id}::uuid
              AND recovery.source_conversation_id = rm.conversation_id
              AND recovery.contact_id = ${row.contact_id}::uuid
              AND workspace.slug = ${workspaceSlug} AND workspace.status = 'active'
          ))
          AND batch_id IS DISTINCT FROM ${input.batch_id}::uuid
          AND (rm.direction <> 'outbound'
            OR NOT EXISTS (SELECT 1 FROM outbound_deliveries known WHERE known.message_id = rm.id)
            OR EXISTS (SELECT 1 FROM outbound_deliveries sent WHERE sent.message_id = rm.id
              AND (sent.provider_message_id IS NOT NULL OR sent.state IN ('submitted', 'delivered'))))
        ORDER BY message_occurrence_v1(metadata, created_at) DESC, part_index DESC, id DESC
        LIMIT ${limit}
      ) AS recent_window
      ORDER BY occurred_at ASC, part_index ASC, id ASC
    `;

    return {
      contact: {
        id: row.contact_id,
        status: row.contact_status,
        name: row.name,
        lifecycle_status: row.lifecycle_status,
        deleted_at: row.deleted_at ? row.deleted_at.toISOString() : null,
        consent_status: row.consent_status ?? 'unknown',
        opted_in_at: row.opted_in_at.toISOString(),
        pending_turns: Number(row.pending_turns),
      },
      summary: {
        text: redactModelSecrets(row.summary),
        version: Number(row.summary_version),
        updated_at: row.summary_updated_at ? row.summary_updated_at.toISOString() : null,
      },
      recent_turns: recent.map((turn) => ({
        id: turn.id,
        direction: turn.direction,
        content: redactModelSecrets(turn.content),
        created_at: turn.created_at.toISOString(),
      })),
      representative_turn_id: row.representative_turn_id,
      unsupported_message: row.unsupported_message,
      existing_decision: row.decision_id
        ? {
            decision_id: row.decision_id,
            outbound_id: row.outbound_id,
            delivery_state: row.delivery_state,
            next_state: row.next_state ?? 'completed',
          }
        : null,
    };
  }

  /**
   * The current open call offer, active call and last call result, each
   * scoped to the claimed batch's own contact and conversation.
   *
   * All three facts are projected from canonical rows: `open_offer` from the
   * latest immutable `call_offer` decision (Decision v4), and the call facts
   * from `call_sessions` — active statuses feed `active_call` (the partial
   * unique index guarantees at most one), and the most recent terminal row
   * feeds `last_call_result` from its structured `result` column, never from
   * a free-form transcript.
   */
  async loadClaimedCallFacts(input: {
    contact_id: string;
    conversation_id: string;
  }): Promise<ClaimedCallFacts> {
    const offerRows = await this.db<Array<{ decision_id: string; offered_at: Date }>>`
      SELECT ad.id AS decision_id, ad.created_at AS offered_at
      FROM agent_a_voice_offers AS ad
      JOIN messages AS m ON m.id = ad.turn_id
      WHERE m.contact_id = ${input.contact_id}::uuid
        AND m.conversation_id = ${input.conversation_id}::uuid
        AND NOT EXISTS (
          SELECT 1
          FROM call_sessions AS consumed_call
          WHERE consumed_call.contact_id = m.contact_id
            AND consumed_call.conversation_id = m.conversation_id
            AND consumed_call.requested_at >= ad.created_at
        )
      ORDER BY ad.created_at DESC
      LIMIT 1
    `;

    const activeRows = await this.db<Array<{ id: string; status: string }>>`
      SELECT id, status
      FROM call_sessions
      WHERE contact_id = ${input.contact_id}::uuid
        AND conversation_id = ${input.conversation_id}::uuid
        AND status IN ('requested', 'dispatching', 'provider_accepted', 'dispatch_ambiguous', 'in_progress')
        AND (
          status <> 'provider_accepted'
          OR provider_accepted_at IS NULL
          OR retell_recheck_at > now()
          OR provider_accepted_at > now() - make_interval(secs => ${CALL_START_TIMEOUT_SECONDS})
        )
      ORDER BY created_at DESC
      LIMIT 1
    `;

    const retryRows = await this.db<Array<{ call_id: string; offered_at: Date }>>`
      SELECT retry_call.id AS call_id,
             COALESCE(retry_event.processed_at, retry_event.received_at) AS offered_at
      FROM channel_events AS retry_event
      JOIN call_sessions AS retry_call
        ON retry_event.external_event_id = 'system:call_result:' || retry_call.id::text
      WHERE retry_event.event_kind = 'system_call_result'
        AND retry_event.status = 'processed'
        AND retry_event.contact_id = ${input.contact_id}::uuid
        AND retry_call.contact_id = ${input.contact_id}::uuid
        AND retry_call.conversation_id = ${input.conversation_id}::uuid
        AND (
          COALESCE(retry_event.payload #> '{followup,allowed_next_steps}', '[]'::jsonb) ? 'retry_call'
          OR COALESCE(retry_event.payload #> '{followup,allowed_next_steps}', '[]'::jsonb) ? 'retry_call_later'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM call_sessions AS newer_call
          WHERE newer_call.contact_id = retry_call.contact_id
            AND newer_call.conversation_id = retry_call.conversation_id
            AND newer_call.requested_at > retry_call.requested_at
        )
      ORDER BY COALESCE(retry_event.processed_at, retry_event.received_at) DESC
      LIMIT 1
    `;

    const terminalRows = await this.db<Array<{ id: string; result: string | null; ended_at: Date; announced_to_customer: boolean }>>`
      SELECT terminal.id, terminal.result, COALESCE(terminal.completed_at, terminal.updated_at) AS ended_at,
        -- A delivered reply after the call ended (post-call message or an
        -- Agent A turn) told the customer; otherwise Agent A must say it.
        EXISTS (
          SELECT 1 FROM messages AS told
          JOIN outbound_deliveries AS told_delivery ON told_delivery.message_id = told.id
            AND told_delivery.state IN ('submitted', 'delivered')
          WHERE told.conversation_id = terminal.conversation_id AND told.contact_id = terminal.contact_id
            AND told.direction = 'outbound'
            AND told.created_at > COALESCE(terminal.completed_at, terminal.updated_at)
        ) AS announced_to_customer
      FROM call_sessions AS terminal
      WHERE terminal.contact_id = ${input.contact_id}::uuid
        AND terminal.conversation_id = ${input.conversation_id}::uuid
        AND terminal.status IN ('completed', 'failed', 'no_answer', 'timed_out', 'cancelled')
      ORDER BY COALESCE(terminal.completed_at, terminal.updated_at) DESC
      LIMIT 1
    `;

    // Declines are ordinary immutable decisions; `intent = 'commercial_decline'`
    // is their durable marker. The newest one drives the cross-turn cooldown.
    const declineRows = await this.db<Array<{ declined_at: Date }>>`
      SELECT ad.created_at AS declined_at
      FROM agent_decisions AS ad
      JOIN messages AS m ON m.id = ad.turn_id
      WHERE m.contact_id = ${input.contact_id}::uuid
        AND m.conversation_id = ${input.conversation_id}::uuid
        AND ad.intent = 'commercial_decline'
      ORDER BY ad.created_at DESC
      LIMIT 1
    `;

    const offer = offerRows[0];
    const retry = retryRows[0];
    const active = activeRows[0];
    const terminal = terminalRows[0];

    return {
      open_offer: offer ? { decision_id: offer.decision_id, offered_at: offer.offered_at.toISOString() } : null,
      open_retry_prompt: retry
        ? { call_id: retry.call_id, offered_at: retry.offered_at.toISOString() }
        : null,
      active_call: active ? { call_id: active.id, status: active.status } : null,
      last_call_result: terminal
        ? { call_id: terminal.id, result: terminal.result, ended_at: terminal.ended_at.toISOString(),
            announced_to_customer: terminal.announced_to_customer }
        : null,
      last_decline_at: declineRows[0] ? declineRows[0].declined_at.toISOString() : null,
    };
  }

  async expireStaleClaims(
    input: { max_claim_attempts?: number; limit?: number } = {}
  ): Promise<StaleClaim[]> {
    const rows = await this.db<Array<{
      batch_id: string;
      conversation_id: string;
      claim_attempt_count: number;
      action: StaleClaim['action'];
    }>>`
      SELECT batch_id, conversation_id, claim_attempt_count, action
      FROM expire_inbound_batch_claims(
        ${input.max_claim_attempts ?? 3},
        ${input.limit ?? 100}
      )
    `;
    return rows.map((row) => ({
      batch_id: row.batch_id,
      conversation_id: row.conversation_id,
      claim_attempt_count: Number(row.claim_attempt_count),
      action: row.action,
    }));
  }
}

/** Default store bound to the pooled connection. */
export const orchestrationStore = new PostgresOrchestrationStore();
