import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import type postgres from 'postgres';
import type { DbClient } from '@/lib/db/types';
import { STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION } from '@/shared/prompts/studyx-agent-a-canonical.generated';
import { loadContactIntakeV1 } from '@/lib/repositories/contact-intake.repository';
import type { PostCallNarrativeContext } from '../ports/post-call-followup-composer';
import { CallEventSchema, type CallEndReason, type CallEvent, type CallResult } from '@/lib/contracts/call-event';
import type { CallStatus } from '../domain/call-state';
import { mergeCallAnalyses } from '../domain/call-state';
import type { PostCallFollowupStore, TerminalCallForFollowup } from '../ports/post-call-followup-store';
import { synthesizeCallResultTurn } from '../application/synthesize-call-result-turn';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import { copyNamesCourseV1 } from '@/shared/conversation/course-bonus-claim';
import { hasRetellStripePayment, loadRetellActionReceipts } from './retell-action-receipts';

const TERMINAL_STATUSES: readonly CallStatus[] = [
  'completed',
  'failed',
  'no_answer',
  'timed_out',
  'cancelled',
];

export class PostgresPostCallFollowupStore implements PostCallFollowupStore {
  constructor(private readonly db: postgres.Sql) {}

  async loadNarrativeContext(call: TerminalCallForFollowup): Promise<PostCallNarrativeContext> {
    if (!call.workspace_id) throw new Error('WORKSPACE_UNRESOLVED');
    await quarantinePilotEffectQueue(this.db,'followup');
    const rows = await this.db<Array<{
      academy_name: string; course_interest: string | null; conversation_summary: string | null;
      selected_offering_code: string | null; course_name: string | null;
      selected_payment_plan: string | null; failure_code: string | null;
      voice_package: { paid_course: string; bonuses: string[] } | null;
    }>>`
      SELECT
        workspace.display_name AS academy_name,
        cs.context_snapshot ->> 'curso_interes' AS course_interest,
        cs.context_snapshot ->> 'resumen_whatsapp' AS conversation_summary,
        state.selected_offering_code, offering.display_name AS course_name,
        state.selected_payment_plan,
        CASE WHEN cs.error_code ~ '^[A-Z][A-Z0-9_]{0,127}$' THEN cs.error_code ELSE NULL END AS failure_code,
        voice_package.value AS voice_package
      FROM call_sessions AS cs
      JOIN workspaces AS workspace ON workspace.id = cs.workspace_id AND workspace.status = 'active'
      JOIN workspace_contacts AS wc ON wc.workspace_id = cs.workspace_id
        AND wc.contact_id = cs.contact_id AND wc.lifecycle_status = 'active'
      LEFT JOIN conversation_sales_context_states_v1 AS state
        ON state.workspace_id = cs.workspace_id AND state.conversation_id = cs.conversation_id
        AND state.contact_id = cs.contact_id
      LEFT JOIN offerings AS offering
        ON offering.workspace_id = cs.workspace_id AND offering.code = state.selected_offering_code
        AND offering.status = 'active'
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object(
          'paid_course', paid.display_name,
          'bonuses', array_agg(bonus.display_name ORDER BY item.ordinality)
        ) AS value
        FROM voice_checkout_packages_v4 AS pack
        JOIN payments AS payment ON payment.voice_checkout_package_id = pack.id
          AND payment.workspace_id = pack.workspace_id AND payment.contact_id = pack.contact_id
          AND payment.source_conversation_id = pack.conversation_id
          AND payment.status IN ('reserved', 'pending', 'paid')
        JOIN offerings AS paid ON paid.id = pack.paid_offering_id
          AND paid.workspace_id = pack.workspace_id AND paid.status = 'active'
          AND paid.code = state.selected_offering_code
          AND payment.plan_code = state.selected_payment_plan
        CROSS JOIN LATERAL unnest(pack.bonus_offering_ids) WITH ORDINALITY AS item(id, ordinality)
        JOIN offerings AS bonus ON bonus.id = item.id
          AND bonus.workspace_id = pack.workspace_id AND bonus.status = 'active'
        WHERE pack.call_id = cs.id AND pack.workspace_id = cs.workspace_id
          AND pack.contact_id = cs.contact_id AND pack.conversation_id = cs.conversation_id
          AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions AS retired WHERE retired.payment_id = payment.id)
        GROUP BY paid.display_name, pack.id, payment.id
        HAVING count(*) = cardinality(pack.bonus_offering_ids)
        ORDER BY payment.created_at DESC, payment.id DESC LIMIT 1
      ) AS voice_package ON TRUE
      WHERE cs.pilot_quarantined_at IS NULL AND cs.id = ${call.call_id}::uuid AND cs.workspace_id = ${call.workspace_id}::uuid
        AND cs.contact_id = ${call.contact_id}::uuid AND cs.conversation_id = ${call.conversation_id}::uuid
    `;
    const row = rows[0];
    if (!row) throw new Error('FOLLOWUP_CONTEXT_UNRESOLVED');
    const receipts = await loadRetellActionReceipts(this.db, call.call_id);
    const analysisRows = await this.db<Array<{
      event_id: string;
      event_type: CallEvent['event_type'];
      sequence: number;
      occurred_at: Date | string;
      provider: CallEvent['provider'];
      payload: unknown;
    }>>`
      SELECT event_id, event_type, sequence, occurred_at, provider, payload
      FROM call_events
      WHERE call_id = ${call.call_id}::uuid AND event_type = 'analyzed'
      ORDER BY occurred_at, sequence, id
    `;
    const analysisEvents = analysisRows.map((event) => CallEventSchema.parse({
      schema_version: 1,
      event_id: event.event_id,
      call_id: call.call_id,
      event_type: event.event_type,
      sequence: event.sequence,
      occurred_at: event.occurred_at instanceof Date
        ? event.occurred_at.toISOString()
        : new Date(event.occurred_at).toISOString(),
      provider: event.provider,
      payload: event.payload,
    }));
    const mergedAnalysis = analysisEvents.length > 0 ? mergeCallAnalyses(analysisEvents) : null;
    const recapCommitted = mergedAnalysis?.enviar_resumen_whatsapp === true;
    const narrativeAnalysis: PostCallNarrativeContext['analysis'] = mergedAnalysis ? {
      summary: mergedAnalysis.notas?.trim() || mergedAnalysis.call_summary?.trim() || null,
      pending_commitment: mergedAnalysis.compromiso_pendiente ?? null,
      principal_objection: mergedAnalysis.objecion_principal ?? mergedAnalysis.objecion ?? null,
      interest_level: mergedAnalysis.nivel_interes ?? null,
    } : null;
    const reportedResult = mergedAnalysis?.result ?? mergedAnalysis?.resultado ?? null;
    // A model claim must never reach Emma as backend-verified payment evidence.
    const unverifiedSale = reportedResult === 'venta_confirmada'
      && !(await this.hasVerifiedPayment(call.contact_id, call.workspace_id, call.call_id, call.provider));
    const summary = [narrativeAnalysis?.summary, narrativeAnalysis?.pending_commitment]
      .filter(Boolean).join('\n');
    const catalog = summary ? await this.db<{ display_name: string }[]>`
      SELECT DISTINCT display_name FROM offerings
      WHERE workspace_id = ${call.workspace_id}::uuid AND status = 'active' AND offering_type = 'course'
      ORDER BY display_name
    ` : [];
    const discussedCourses = catalog.filter(({ display_name }) => copyNamesCourseV1(summary, display_name))
      .map(({ display_name }) => display_name)
      .filter((name, _, all) => !all.some((other) => other.length > name.length && copyNamesCourseV1(other, name)))
      .slice(0, 4);
    const history = await this.db<Array<{ direction: 'inbound' | 'outbound'; text: string }>>`
      SELECT direction, left(content, 2000) AS text FROM messages
      WHERE conversation_id = ${call.conversation_id}::uuid AND contact_id = ${call.contact_id}::uuid
        AND content <> '[system:call_result]'
      ORDER BY conversation_seq DESC NULLS LAST, created_at DESC, id DESC LIMIT 12
    `;
    return {
      academy_name: row.academy_name,
      customer: { contact_intake: await loadContactIntakeV1(call.contact_id, this.db) },
      selected_course: row.selected_offering_code && row.course_name
        ? { code: row.selected_offering_code, name: row.course_name } : null,
      selected_payment_plan: row.selected_payment_plan,
      history: history.reverse(),
      call_context: { course_interest: row.course_interest, conversation_summary: row.conversation_summary },
      // Keep normal call context, but do not give the ordinary message a raw
      // multi-course recap that it could replay without the voice commitment.
      analysis: narrativeAnalysis && (unverifiedSale || (!recapCommitted && discussedCourses.length > 1))
        ? { ...narrativeAnalysis, summary: null, pending_commitment: null }
        : narrativeAnalysis,
      operational_status: {
        reported_result: unverifiedSale ? null : reportedResult,
        payment_link: receipts.paymentLinkSent ? 'sent' : 'not_sent',
        followup: receipts.followupScheduled ? 'scheduled' : 'not_scheduled',
      },
      ...(recapCommitted && call.status === 'completed'
        ? { course_recap: { commitment: 'send_whatsapp_summary' as const,
          discussed_courses: discussedCourses, verified_package: row.voice_package } }
        : {}),
      failure_code: row.failure_code,
    };
  }

  private async readNarrativeOn(db: DbClient, call: TerminalCallForFollowup): Promise<string | null> {
    const rows = await db<Array<{ text: string | null }>>`
      SELECT COALESCE(
        (
          SELECT message.content FROM outbound_deliveries AS delivery
          JOIN messages AS message ON message.id = delivery.message_id
          WHERE delivery.idempotency_key = ${`post-call:${call.call_id}`}
            AND message.contact_id = cs.contact_id AND message.conversation_id = cs.conversation_id
          ORDER BY message.created_at, message.id LIMIT 1
        ),
        CASE WHEN source.metadata -> 'post_call_followup_narrative_v1' ->> 'call_id' = cs.id::text
          THEN source.metadata -> 'post_call_followup_narrative_v1' ->> 'text' END
      ) AS text
      FROM call_sessions AS cs
      JOIN messages AS source ON source.id = cs.source_turn_id
        AND source.contact_id = cs.contact_id AND source.conversation_id = cs.conversation_id
      WHERE cs.pilot_quarantined_at IS NULL AND cs.id = ${call.call_id}::uuid AND cs.contact_id = ${call.contact_id}::uuid
        AND cs.conversation_id = ${call.conversation_id}::uuid
        AND cs.workspace_id = ${call.workspace_id}::uuid
    `;
    return rows[0]?.text ?? null;
  }

  async readFollowupNarrative(call: TerminalCallForFollowup): Promise<string | null> {
    return this.readNarrativeOn(this.db, call);
  }

  async hasAcceptedFollowup(call: TerminalCallForFollowup): Promise<boolean> {
    const rows = await this.db<{ accepted: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM outbound_deliveries WHERE
        idempotency_key = ${`post-call:${call.call_id}`} AND contact_id = ${call.contact_id}::uuid
        AND conversation_id = ${call.conversation_id}::uuid AND state IN ('submitted', 'delivered')) AS accepted
    `;
    return rows[0].accepted;
  }

  async readFollowupNarrativePayment(call: TerminalCallForFollowup): Promise<boolean | null> {
    const rows = await this.db<{ paid: boolean | null }[]>`
      SELECT (source.metadata -> 'post_call_followup_narrative_v1' ->> 'payment_verified')::boolean AS paid
      FROM call_sessions cs JOIN messages source ON source.id = cs.source_turn_id
      WHERE cs.id = ${call.call_id}::uuid AND cs.contact_id = ${call.contact_id}::uuid
        AND cs.workspace_id = ${call.workspace_id}::uuid AND cs.conversation_id = ${call.conversation_id}::uuid
        AND source.metadata -> 'post_call_followup_narrative_v1' ->> 'call_id' = cs.id::text
    `;
    return rows[0]?.paid ?? null;
  }

  async readFollowupNarrativeCourse(call: TerminalCallForFollowup): Promise<PostCallNarrativeContext['selected_course']> {
    const rows = await this.db<Array<{ code: string | null; name: string | null }>>`
      SELECT
        source.metadata -> 'post_call_followup_narrative_v1' -> 'selected_course' ->> 'code' AS code,
        source.metadata -> 'post_call_followup_narrative_v1' -> 'selected_course' ->> 'name' AS name
      FROM call_sessions AS cs JOIN messages AS source ON source.id = cs.source_turn_id
      WHERE cs.pilot_quarantined_at IS NULL AND cs.id = ${call.call_id}::uuid AND cs.contact_id = ${call.contact_id}::uuid
        AND cs.conversation_id = ${call.conversation_id}::uuid AND cs.workspace_id = ${call.workspace_id}::uuid
        AND source.metadata -> 'post_call_followup_narrative_v1' ->> 'call_id' = cs.id::text
    `;
    const row = rows[0];
    return row?.code?.trim() && row.name?.trim() ? { code: row.code, name: row.name } : null;
  }

  async commitFollowupNarrative(call: TerminalCallForFollowup, text: string, selectedCourse?: PostCallNarrativeContext['selected_course'], paymentVerified?: boolean): Promise<string> {
    return this.db.begin(async (tx) => {
      const locked = await tx<Array<{ source_turn_id: string }>>`
        SELECT source_turn_id FROM call_sessions
        WHERE pilot_quarantined_at IS NULL AND id = ${call.call_id}::uuid AND contact_id = ${call.contact_id}::uuid
          AND conversation_id = ${call.conversation_id}::uuid AND workspace_id = ${call.workspace_id}::uuid
        FOR UPDATE
      `;
      if (!locked[0]) throw new Error('FOLLOWUP_CONTEXT_UNRESOLVED');
      const previous = await this.readNarrativeOn(tx, call);
      if (previous !== null) return previous;
      // source_turn_id is unique per call. This is an authored draft, not a
      // completion marker or an extra visible message. Network IO stays outside
      // this short transaction; the normal managed delivery lease owns sending.
      await tx`
        UPDATE messages SET metadata = jsonb_set(
          COALESCE(metadata, '{}'::jsonb), '{post_call_followup_narrative_v1}',
          ${tx.json({ schema_version: 1, call_id: call.call_id, text, payment_verified: paymentVerified ?? null, selected_course: selectedCourse ?? null, author: 'agent_a', canonical_prompt_version: STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION })}, TRUE
        )
        WHERE id = ${locked[0].source_turn_id}::uuid
      `;
      return text;
    });
  }

  async expireStaleAcceptedCalls(input: { timeout_seconds: number }): Promise<number> {
    const rows = await this.db<Array<{ id: string }>>`
      UPDATE call_sessions AS stale
      SET
        status = 'timed_out',
        completed_at = COALESCE(stale.completed_at, now()),
        error_code = COALESCE(stale.error_code, 'CALL_START_TIMEOUT')
      WHERE stale.status = 'provider_accepted'
        AND stale.provider_accepted_at IS NOT NULL
        -- A Retell GET may already be confirming a real start or end.
        AND (stale.retell_recheck_at IS NULL OR stale.retell_recheck_at <= now())
        AND stale.provider_accepted_at
          <= now() - make_interval(secs => ${input.timeout_seconds})
        AND NOT EXISTS (
          SELECT 1
          FROM call_events AS lifecycle
          WHERE lifecycle.call_id = stale.id
            AND lifecycle.event_type IN ('started', 'ended', 'analyzed')
        )
      RETURNING stale.id
    `;
    return rows.length;
  }

  async revalidateFollowup(input: {
    call_id: string;
    trace_id: string;
    expected_channel?: 'telegram' | 'whatsapp';
    expected_workspace_id?: string;
  }): Promise<{ do_not_contact: boolean; conversation_resumed?: boolean; route_changed?: boolean }> {
    await quarantinePilotEffectQueue(this.db,'followup');
    return this.db.begin(async (tx) => {
      const rows = await tx<Array<{
        contact_id: string;
        conversation_id: string;
        do_not_contact: boolean;
        conversation_resumed: boolean;
        route_changed: boolean;
        pilot_quarantined_at:Date|null;
      }>>`
        SELECT
          cs.contact_id, cs.pilot_quarantined_at,
          cs.conversation_id,
          (NOT EXISTS (SELECT 1 FROM conversations c
            JOIN workspace_contacts wc ON wc.contact_id = c.contact_id
              AND wc.workspace_id = cs.workspace_id AND wc.lifecycle_status = 'active'
            JOIN workspaces w ON w.id = cs.workspace_id AND w.status = 'active'
            WHERE c.id = cs.conversation_id AND c.contact_id = cs.contact_id
              AND (${input.expected_channel ?? null}::text IS NULL OR c.channel = ${input.expected_channel ?? null})
              AND (${input.expected_workspace_id ?? null}::uuid IS NULL OR cs.workspace_id = ${input.expected_workspace_id ?? null}::uuid)
          )) AS route_changed,
          (
            cs.result = 'no_contactar'
            OR EXISTS (
              SELECT 1 FROM call_events AS analysis_event
              WHERE analysis_event.call_id = cs.id
                AND analysis_event.event_type = 'analyzed'
                AND (
                  analysis_event.payload -> 'analysis' ->> 'pidio_no_contactar' = 'true'
                  OR analysis_event.payload -> 'analysis' ->> 'result' = 'no_contactar'
                  OR analysis_event.payload -> 'analysis' ->> 'resultado' = 'no_contactar'
                )
            )
            OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar')
          ) AS do_not_contact,
          (
            (((cs.retell_recovered_at IS NOT NULL AND cs.completed_at < now() - interval '15 minutes')
                OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
                  AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at)
                OR EXISTS (SELECT 1 FROM call_sessions newer WHERE newer.contact_id = cs.contact_id
                  AND newer.workspace_id = cs.workspace_id AND newer.requested_at > cs.requested_at)
              ) OR EXISTS (
              SELECT 1 FROM outbound_deliveries AS resumed_delivery
              JOIN messages AS resumed_message ON resumed_message.id = resumed_delivery.message_id
                AND resumed_message.conversation_id = cs.conversation_id
                AND resumed_message.contact_id = cs.contact_id
                AND resumed_message.direction = 'outbound'
              WHERE resumed_delivery.conversation_id = cs.conversation_id
                AND resumed_delivery.contact_id = cs.contact_id
                AND resumed_delivery.state IN ('submitted', 'delivered')
                AND resumed_delivery.idempotency_key <> 'post-call:' || cs.id::text
                AND resumed_message.created_at > COALESCE(cs.completed_at, cs.updated_at)
            ))
            AND NOT EXISTS (
              SELECT 1 FROM outbound_deliveries AS own_delivery
              WHERE own_delivery.conversation_id = cs.conversation_id
                AND own_delivery.contact_id = cs.contact_id
                AND own_delivery.idempotency_key = 'post-call:' || cs.id::text
                AND own_delivery.state IN ('submitted', 'delivered')
            )
          ) AS conversation_resumed
        FROM call_sessions AS cs
        WHERE cs.id = ${input.call_id}::uuid
        FOR UPDATE
      `;
      const call = rows[0];
      if (!call) throw new Error('CALL_NOT_FOUND');
      if (!call.do_not_contact){
        if(call.pilot_quarantined_at)throw new Error('PILOT_SCOPE_DENIED');
        return { do_not_contact: false, conversation_resumed: call.conversation_resumed, route_changed: call.route_changed };
      }

      await this.ensureDncPermission(tx, {
        call_id: input.call_id,
        contact_id: call.contact_id,
      });
      // The call lock is held while the canonical revocation and the
      // idempotent system-call-result marker are committed. The transaction
      // ends before the caller can reach sendOutbound.
      await synthesizeCallResultTurn({
        call_id: input.call_id,
        contact_id: call.contact_id,
        conversation_id: call.conversation_id,
        trace_id: input.trace_id,
      }, tx);
      return { do_not_contact: true };
    });
  }

  async explainFollowupExclusion(callId: string, graceSeconds: number): Promise<string> {
    const rows = await this.db<{ reason: string }[]>`
      SELECT CASE
        WHEN NOT cs.status = ANY(${TERMINAL_STATUSES}) THEN 'CALL_NOT_TERMINAL'
        WHEN EXISTS (SELECT 1 FROM channel_events ce WHERE ce.event_kind = 'system_call_result'
          AND ce.external_event_id = 'system:call_result:' || cs.id::text) THEN 'ALREADY_COMPLETED'
        WHEN COALESCE(cs.completed_at, cs.updated_at) >= now() - make_interval(secs => ${graceSeconds}) THEN 'ANALYSIS_GRACE'
        WHEN cs.pilot_quarantined_at IS NOT NULL THEN 'PILOT_SCOPE_DENIED'
        WHEN cs.workspace_id IS NULL THEN 'WORKSPACE_UNRESOLVED'
        WHEN NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = cs.conversation_id AND c.contact_id = cs.contact_id) THEN 'CONVERSATION_UNRESOLVED'
        WHEN NOT EXISTS (SELECT 1 FROM workspaces w JOIN workspace_contacts wc ON wc.workspace_id = w.id
          WHERE w.id = cs.workspace_id AND w.status = 'active' AND wc.contact_id = cs.contact_id
          AND wc.lifecycle_status = 'active') THEN 'MEMBERSHIP_INACTIVE'
        WHEN EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
          AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at) THEN 'NEW_INBOUND'
        WHEN EXISTS (SELECT 1 FROM call_sessions newer WHERE newer.contact_id = cs.contact_id
          AND newer.workspace_id = cs.workspace_id AND newer.requested_at > cs.requested_at) THEN 'NEW_CALL'
        WHEN EXISTS (SELECT 1 FROM outbound_deliveries d JOIN messages m ON m.id = d.message_id
          WHERE d.contact_id = cs.contact_id AND d.conversation_id = cs.conversation_id
          AND d.state IN ('submitted', 'delivered') AND d.idempotency_key <> 'post-call:' || cs.id::text
          AND m.created_at > COALESCE(cs.completed_at, cs.updated_at)) THEN 'CONVERSATION_ALREADY_RESUMED'
        WHEN cs.provider = 'retell' AND cs.status = 'completed' AND NOT EXISTS
          (SELECT 1 FROM call_events e WHERE e.call_id = cs.id AND e.event_type IN ('ended', 'analyzed')) THEN 'LIFECYCLE_EVIDENCE_MISSING'
        ELSE 'NOT_ELIGIBLE_AT_QUERY_SNAPSHOT' END AS reason FROM call_sessions cs WHERE cs.id = ${callId}::uuid
    `;
    return rows[0]?.reason ?? 'CALL_NOT_FOUND';
  }

  async listPendingFollowups(input: {
    limit: number;
    grace_seconds: number;
    call_id?: string;
  }): Promise<TerminalCallForFollowup[]> {
    await quarantinePilotEffectQueue(this.db,'followup');
    const rows = await this.db<Array<{
      id: string;
      contact_id: string;
      conversation_id: string;
      workspace_id: string | null;
      channel: 'telegram' | 'whatsapp';
      status: CallStatus;
      provider: 'telegram_sandbox' | 'retell';
      result: CallResult | null;
      reported_result: CallResult | null;
      analysis_status: 'pending' | 'completed' | 'failed';
      prompt_version: string;
      disconnection_reason: CallEndReason | null;
      provider_disconnection_reason: string | null;
      do_not_contact: boolean;
    }>>`
      SELECT cs.id, cs.contact_id, cs.conversation_id, cs.status, cs.result, cs.provider,
             (SELECT COALESCE(a.payload -> 'analysis' ->> 'result', a.payload -> 'analysis' ->> 'resultado')
               FROM call_events a WHERE a.call_id = cs.id AND a.event_type = 'analyzed'
                 AND COALESCE(a.payload -> 'analysis' ->> 'result', a.payload -> 'analysis' ->> 'resultado') IS NOT NULL
               ORDER BY CASE WHEN a.event_id LIKE 'retell:tool:%' THEN 0 WHEN a.event_id LIKE 'retell:webhook:%' THEN 1 ELSE 2 END,
                 COALESCE((a.payload ->> 'revision')::int, 0) DESC, a.event_id LIMIT 1) AS reported_result,
             cs.workspace_id, cs.analysis_status, cs.prompt_version, conversation.channel,
             ended.payload->>'disconnection_reason' AS disconnection_reason,
             ended.payload->>'provider_disconnection_reason' AS provider_disconnection_reason,
             EXISTS (
               SELECT 1 FROM call_events AS analysis_event
               WHERE analysis_event.call_id = cs.id
               AND analysis_event.event_type = 'analyzed'
               AND (
                 analysis_event.payload -> 'analysis' ->> 'pidio_no_contactar' = 'true'
                 OR analysis_event.payload -> 'analysis' ->> 'result' = 'no_contactar'
                 OR analysis_event.payload -> 'analysis' ->> 'resultado' = 'no_contactar'
               )
             )
             OR cs.result = 'no_contactar'
             OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar') AS do_not_contact
      FROM call_sessions AS cs
      JOIN conversations AS conversation
        ON conversation.id = cs.conversation_id
       AND conversation.contact_id = cs.contact_id
      LEFT JOIN LATERAL (
        SELECT event.payload
        FROM call_events AS event
        WHERE event.call_id = cs.id AND event.event_type = 'ended'
        ORDER BY event.sequence DESC, event.occurred_at DESC, event.id DESC
        LIMIT 1
      ) AS ended ON TRUE
      LEFT JOIN workspaces AS workspace
        ON workspace.id = cs.workspace_id
       AND workspace.status = 'active'
      LEFT JOIN workspace_contacts AS wc
        ON wc.workspace_id = cs.workspace_id
       AND wc.contact_id = cs.contact_id
       AND wc.lifecycle_status = 'active'
      WHERE cs.status = ANY(${TERMINAL_STATUSES})
        AND (${input.call_id ?? null}::uuid IS NULL OR cs.id = ${input.call_id ?? null}::uuid)
        -- Recomputing analysis legitimately touches updated_at; grace is
        -- measured from terminal completion so an append+projection commit
        -- cannot hide an already-completed call from the next sweep.
        AND COALESCE(cs.completed_at, cs.updated_at)
          < now() - make_interval(secs => ${input.grace_seconds})
        AND (
          EXISTS (
            SELECT 1 FROM call_events AS dnc_event
            WHERE dnc_event.call_id = cs.id
              AND dnc_event.event_type = 'analyzed'
              AND (
                dnc_event.payload -> 'analysis' ->> 'pidio_no_contactar' = 'true'
                OR dnc_event.payload -> 'analysis' ->> 'result' = 'no_contactar'
                OR dnc_event.payload -> 'analysis' ->> 'resultado' = 'no_contactar'
              )
            )
          OR cs.result = 'no_contactar'
          OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar')
          OR (cs.pilot_quarantined_at IS NULL AND cs.workspace_id IS NOT NULL AND workspace.id IS NOT NULL AND wc.contact_id IS NOT NULL)
        )
        AND (
          cs.provider <> 'retell'
          OR cs.status IN ('timed_out', 'no_answer', 'failed')
          OR (
            cs.status = 'completed'
            AND EXISTS (
              SELECT 1 FROM call_events AS ended_event
              WHERE ended_event.call_id = cs.id
                AND ended_event.provider = 'retell'
                AND ended_event.event_type = 'ended'
            )
          )
          OR EXISTS (
            SELECT 1 FROM call_events AS webhook_event
            WHERE webhook_event.call_id = cs.id
              AND webhook_event.provider = 'retell'
              AND webhook_event.event_id = 'retell:webhook:call_analyzed:' || cs.provider_call_id
          )
          OR EXISTS (
            SELECT 1 FROM call_events AS dnc_event
            WHERE dnc_event.call_id = cs.id
              AND dnc_event.event_type = 'analyzed'
              AND (
                dnc_event.payload -> 'analysis' ->> 'pidio_no_contactar' = 'true'
                OR dnc_event.payload -> 'analysis' ->> 'result' = 'no_contactar'
                OR dnc_event.payload -> 'analysis' ->> 'resultado' = 'no_contactar'
              )
            )
          OR cs.result = 'no_contactar'
          OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar')
        )
        AND NOT EXISTS (
          SELECT 1 FROM channel_events AS ce
          WHERE ce.event_kind = 'system_call_result'
            AND ce.external_event_id = 'system:call_result:' || cs.id::text
        )
        -- A later visible answer supersedes an unsent follow-up. An already
        -- accepted post-call delivery must still recover its completion marker.
        AND (
          (NOT ((cs.retell_recovered_at IS NOT NULL AND cs.completed_at < now() - interval '15 minutes')
                OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
                  AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at)
                OR EXISTS (SELECT 1 FROM call_sessions newer WHERE newer.contact_id = cs.contact_id
                  AND newer.workspace_id = cs.workspace_id AND newer.requested_at > cs.requested_at)
              ) AND NOT EXISTS (
            SELECT 1 FROM outbound_deliveries AS resumed_delivery
            JOIN messages AS resumed_message ON resumed_message.id = resumed_delivery.message_id
              AND resumed_message.conversation_id = cs.conversation_id
              AND resumed_message.contact_id = cs.contact_id
              AND resumed_message.direction = 'outbound'
            WHERE resumed_delivery.conversation_id = cs.conversation_id
              AND resumed_delivery.contact_id = cs.contact_id
              AND resumed_delivery.state IN ('submitted', 'delivered')
              AND resumed_delivery.idempotency_key <> 'post-call:' || cs.id::text
              AND resumed_message.created_at > COALESCE(cs.completed_at, cs.updated_at)
          ))
          OR EXISTS (
            SELECT 1 FROM outbound_deliveries AS own_delivery
            WHERE own_delivery.conversation_id = cs.conversation_id
              AND own_delivery.contact_id = cs.contact_id
              AND own_delivery.idempotency_key = 'post-call:' || cs.id::text
              AND own_delivery.state IN ('submitted', 'delivered')
          )
        )
      ORDER BY COALESCE(cs.completed_at, cs.updated_at) ASC
      LIMIT ${input.limit}
    `;
    return rows.map((row) => ({
      call_id: row.id,
      contact_id: row.contact_id,
      conversation_id: row.conversation_id,
      workspace_id: row.workspace_id,
      channel: row.channel,
      provider: row.provider,
      status: row.status,
      result: row.result,
      reported_result: row.reported_result,
      analysis_status: row.analysis_status,
      prompt_version: row.prompt_version,
      disconnection_reason: row.disconnection_reason,
      provider_disconnection_reason: row.provider_disconnection_reason,
      do_not_contact: row.do_not_contact,
    }));
  }

  async hasVerifiedPayment(contactId: string, workspaceId: string, callId: string, provider: 'telegram_sandbox' | 'retell'): Promise<boolean> {
    if (provider === 'retell') return hasRetellStripePayment(this.db, callId, { workspaceId, contactId });
    const rows = await this.db<Array<{ exists: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM payments
        WHERE contact_id = ${contactId}::uuid
          AND workspace_id = ${workspaceId}::uuid
          AND status = 'paid'
      ) AS exists
    `;
    return rows[0]?.exists ?? false;
  }

  async isContactBlocked(contactId: string, channel: 'telegram' | 'whatsapp'): Promise<boolean> {
    const rows = await this.db<Array<{ blocked: boolean }>>`
      SELECT (
        c.status = 'inactivo'
        OR c.lifecycle_status = 'blocked'
        OR c.lifecycle_status = 'deleted'
        OR c.deleted_at IS NOT NULL
        OR ccp.consent_status = 'revoked'
      ) AS blocked
      FROM contacts AS c
      LEFT JOIN contact_channel_permissions AS ccp
        ON ccp.contact_id = c.id AND ccp.channel = ${channel}
      WHERE c.id = ${contactId}::uuid
    `;
    return rows[0]?.blocked ?? true;
  }

  async revokeContact(input: {
    contact_id: string;
    call_id: string;
    trace_id: string;
  }): Promise<void> {
    await this.db.begin(async (tx) => {
      await this.ensureDncPermission(tx, input);
    });
  }

  private async ensureDncPermission(
    tx: postgres.TransactionSql,
    input: { call_id: string; contact_id: string },
  ): Promise<void> {
    // The event key is the durable identity. The first convergence may happen
    // during appendEvent, before a system_call_result marker exists, so a
    // replay must reuse its original NULL source_event_id rather than bind the
    // same key to a different marker later.
    const existing = await tx<Array<{ id: string }>>`
      SELECT id FROM consent_events
      WHERE event_key = ${`call:${input.call_id}:no_contactar`}
      LIMIT 1
    `;
    if (existing[0]) return;

    const events = await tx<Array<{ id: string }>>`
      SELECT id FROM channel_events
      WHERE event_kind = 'system_call_result'
        AND external_event_id = ${'system:call_result:' + input.call_id}
      LIMIT 1
    `;
    const eventId = events[0]?.id ?? null;
    await tx`
      SELECT * FROM record_contact_permission_event(
        ${`call:${input.call_id}:no_contactar`},
        ${input.contact_id}::uuid,
        'whatsapp',
        'revoked',
        'call_analysis_no_contactar',
        ${eventId}::uuid,
        ${tx.json({ call_id: input.call_id })},
        now()
      )
    `;
  }

  async markFollowupCompleted(input: {
    call_id: string;
    contact_id: string;
    conversation_id: string;
    trace_id: string;
  }): Promise<void> {
    await withSerializableTransactionOn(this.db, (db) => synthesizeCallResultTurn(input, db));
  }
}
