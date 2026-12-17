import { redactModelSecrets } from '@/lib/security/redact-model-secrets';
import { createHash } from 'node:crypto';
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
import { resolveOwnedWhatsAppRoute } from '@/features/messaging/adapters/whatsapp-owned-outbound';
import type { SendOutboundMessageInput } from '@/features/messaging/application/send-outbound-message';
import { hasRetellStripePayment, loadRetellActionReceipts } from './retell-action-receipts';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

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
      history: history.reverse().map(turn => ({ ...turn, text: redactModelSecrets(turn.text) })),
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

  async recordFollowupReview(call: TerminalCallForFollowup, input: {
    reason: 'PAYMENT_STATE_CHANGED' | 'NARRATIVE_PAYMENT_STATE_UNKNOWN' | 'FOLLOWUP_SCHEDULE_CHANGED' | 'NARRATIVE_SCHEDULE_STATE_UNKNOWN'; trace_id: string;
  }): Promise<boolean> {
    return this.db.begin(async tx => {
      const [locked] = await tx<{ source_turn_id: string; result: CallResult | null }[]>`SELECT source_turn_id,result FROM call_sessions
        WHERE id=${call.call_id}::uuid AND contact_id=${call.contact_id}::uuid
          AND conversation_id=${call.conversation_id}::uuid AND workspace_id=${call.workspace_id}::uuid FOR UPDATE`;
      if (!locked) throw new Error('FOLLOWUP_CONTEXT_UNRESOLVED');
      const [accepted] = await tx`SELECT 1 FROM outbound_deliveries WHERE idempotency_key=${`post-call:${call.call_id}`}
        AND contact_id=${call.contact_id}::uuid AND conversation_id=${call.conversation_id}::uuid
        AND state IN ('submitted','delivered') LIMIT 1`;
      if (accepted || locked.result === 'no_contactar') return false;
      const [snapshot] = await tx<{ payment: string | null; schedule: string | null; current_schedule: string }[]>`SELECT
        source.metadata->'post_call_followup_narrative_v1'->>'payment_verified' AS payment,
        source.metadata->'post_call_followup_narrative_v1'->>'followup_schedule_version' AS schedule,
        COALESCE((SELECT md5(jsonb_build_array(f.id,f.channel,extract(epoch FROM f.scheduled_at),f.needs_resolution,
          f.appointment_revision,f.appointment_state)::text) FROM retell_followup_requests f
          WHERE f.call_id=${call.call_id}::uuid AND f.workspace_id=${call.workspace_id}::uuid
            AND f.contact_id=${call.contact_id}::uuid),'none') AS current_schedule
        FROM messages source WHERE source.id=${locked.source_turn_id}::uuid`;
      if (input.reason === 'NARRATIVE_PAYMENT_STATE_UNKNOWN' && ['true','false'].includes(snapshot.payment ?? '')) return false;
      if (input.reason === 'NARRATIVE_SCHEDULE_STATE_UNKNOWN' && snapshot.schedule !== null) return false;
      if (input.reason === 'FOLLOWUP_SCHEDULE_CHANGED' && snapshot.schedule === snapshot.current_schedule) return false;
      if (input.reason === 'PAYMENT_STATE_CHANGED') {
        const paid = call.provider === 'retell'
          ? await hasRetellStripePayment(tx, call.call_id, { workspaceId: call.workspace_id!, contactId: call.contact_id })
          : (await tx<{ paid: boolean }[]>`SELECT EXISTS(SELECT 1 FROM payments WHERE contact_id=${call.contact_id}::uuid
              AND workspace_id=${call.workspace_id}::uuid AND status='paid') AS paid`)[0].paid;
        if ((snapshot.payment === 'true' && paid) || (snapshot.payment === 'false' && !paid)) return false;
      }
      const text = await this.readNarrativeOn(tx, call);
      if (text === null) return false;
      // This is future-copy review, never a physical result. It does not alter
      // an uncertain outbox row, send intent, token or provider receipt.
      const updated = await tx`UPDATE messages SET metadata=jsonb_set(coalesce(metadata,'{}'::jsonb),
        '{post_call_followup_disposition_v1}', ${tx.json({ schema_version: 1, call_id: call.call_id,
          draft_content_hash: createHash('sha256').update(text).digest('hex'), state: 'review_required',
          reason: input.reason, trace_id: input.trace_id, recorded_at: new Date().toISOString() })}, true)
        WHERE id=${locked.source_turn_id}::uuid
          AND metadata->'post_call_followup_disposition_v1'->>'call_id' IS DISTINCT FROM ${call.call_id} RETURNING id`;
      return updated.length > 0;
    });
  }

  async reconcileAcceptedFollowup(call: TerminalCallForFollowup, traceId: string): Promise<'accepted' | 'revoked' | 'not_accepted'> {
    return this.db.begin(async tx => {
      const [current] = await tx<{ do_not_contact: boolean }[]>`SELECT
        (cs.result='no_contactar' OR EXISTS(SELECT 1 FROM call_events e WHERE e.call_id=cs.id AND e.event_type='analyzed'
          AND (e.payload->'analysis'->>'pidio_no_contactar'='true' OR ('no_contactar' IN (e.payload->'analysis'->>'result', e.payload->'analysis'->>'resultado')
            AND e.event_id NOT LIKE 'retell:tool:%' AND e.event_id NOT LIKE 'retell:partial:%')))
          OR EXISTS(SELECT 1 FROM consent_events WHERE event_key='call:'||cs.id::text||':no_contactar')) AS do_not_contact
        FROM call_sessions cs WHERE cs.id=${call.call_id}::uuid AND cs.contact_id=${call.contact_id}::uuid
          AND cs.conversation_id=${call.conversation_id}::uuid AND cs.workspace_id IS NOT DISTINCT FROM ${call.workspace_id}::uuid
        FOR UPDATE`;
      if (!current) throw new Error('FOLLOWUP_CONTEXT_UNRESOLVED');
      const [accepted] = await tx`SELECT 1 FROM outbound_deliveries WHERE idempotency_key=${`post-call:${call.call_id}`}
        AND contact_id=${call.contact_id}::uuid AND conversation_id=${call.conversation_id}::uuid
        AND state IN ('submitted','delivered') LIMIT 1`;
      if (!accepted) return 'not_accepted';
      if (current.do_not_contact) await this.ensureDncPermission(tx, { call_id: call.call_id, contact_id: call.contact_id });
      // Marker synthesis only writes the existing system event/message/audit.
      // Omit followup facts: this recovers a receipt, not a reconstructed sale.
      await synthesizeCallResultTurn({ call_id: call.call_id, contact_id: call.contact_id,
        conversation_id: call.conversation_id, trace_id: traceId }, tx);
      return current.do_not_contact ? 'revoked' : 'accepted';
    });
  }

  async hasAcceptedFollowup(call: TerminalCallForFollowup): Promise<boolean> {
    const rows = await this.db<{ accepted: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM outbound_deliveries WHERE
        idempotency_key = ${`post-call:${call.call_id}`} AND contact_id = ${call.contact_id}::uuid
        AND conversation_id = ${call.conversation_id}::uuid AND state IN ('submitted', 'delivered')) AS accepted
    `;
    return rows[0].accepted;
  }

  async readFollowupNarrativeSchedule(call: TerminalCallForFollowup): Promise<string | null> {
    const [row] = await this.db<{ version: string | null }[]>`SELECT
      source.metadata->'post_call_followup_narrative_v1'->>'followup_schedule_version' AS version
      FROM call_sessions cs JOIN messages source ON source.id=cs.source_turn_id
      WHERE cs.id=${call.call_id}::uuid AND cs.contact_id=${call.contact_id}::uuid
        AND cs.workspace_id=${call.workspace_id}::uuid AND cs.conversation_id=${call.conversation_id}::uuid
        AND source.metadata->'post_call_followup_narrative_v1'->>'call_id'=cs.id::text`;
    return row?.version ?? null;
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
          ${tx.json({ schema_version: 1, call_id: call.call_id, text, followup_schedule_version: call.followup_schedule_version ?? null, payment_verified: paymentVerified ?? null, selected_course: selectedCourse ?? null, author: 'agent_a', canonical_prompt_version: STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION })}, TRUE
        )
        WHERE id = ${locked[0].source_turn_id}::uuid
      `;
      return text;
    });
  }

  async expireStaleAcceptedCalls(input: { timeout_seconds: number; contact_id?: string }): Promise<number> {
    const rows = await this.db<Array<{ id: string }>>`
      UPDATE call_sessions AS stale
      SET
        status = 'timed_out',
        completed_at = COALESCE(stale.completed_at, now()),
        error_code = COALESCE(stale.error_code, 'CALL_START_TIMEOUT')
      WHERE stale.status = 'provider_accepted'
        AND (${input.contact_id ?? null}::uuid IS NULL OR stale.contact_id = ${input.contact_id ?? null}::uuid)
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

  // Meta message timestamps denote [t,t+1s), not invented millisecond order.
  // A newly received overlapping interval blocks copy conservatively; exact
  // source IDs, status events and proven historical captures never supersede it.
  private async capturedInboundOrderOn(db: DbClient, callId: string): Promise<'after' | 'ambiguous' | null> {
    const [row] = await db<{ ordering: 'after' | 'ambiguous' | null }[]>`SELECT CASE
      WHEN bool_or(captured.occurred_at>cs.completed_at) THEN 'after'
      WHEN count(*)>0 THEN 'ambiguous' ELSE NULL END AS ordering
      FROM call_sessions cs JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
      JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
        AND si.contact_id=c.contact_id AND si.workspace_id=cs.workspace_id
      JOIN studyx_private.whatsapp_webhook_inbox captured ON captured.workspace_id=si.workspace_id
        AND captured.business_account_id=si.waba_id AND captured.phone_number_id=si.phone_number_id
        AND captured.payload#>>'{message,from}'=si.sender_id
      WHERE cs.id=${callId}::uuid AND captured.kind='message' AND captured.pilot_quarantined_at IS NULL
        AND captured.pilot_eligible_at IS NOT NULL AND captured.received_at>cs.completed_at
        AND captured.occurred_at+interval '1 second'>cs.completed_at AND captured.occurred_at<=clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM messages origin JOIN channel_events e ON e.id=origin.source_event_id
          WHERE origin.id IN (cs.source_turn_id,cs.consent_source_message_id)
            AND origin.conversation_id=cs.conversation_id AND origin.contact_id=cs.contact_id
            AND e.provider='whatsapp_cloud' AND e.integration_id=si.waba_id||':'||si.phone_number_id
            AND e.channel_thread_id=si.canonical_thread_id AND e.external_message_id=captured.message_id)`;
    return row.ordering;
  }

  async revalidateFollowup(input: {
    call_id: string;
    trace_id: string;
    expected_channel?: 'telegram' | 'whatsapp';
    expected_workspace_id?: string;
    expected_followup_schedule_version?: string;
  }): Promise<{ do_not_contact: boolean; conversation_resumed?: boolean; route_changed?: boolean; schedule_changed?: boolean; inbound_order_ambiguous?: boolean }> {
    await quarantinePilotEffectQueue(this.db,'followup');
    return this.db.begin(async (tx) => {
      const rows = await tx<Array<{
        contact_id: string;
        conversation_id: string;
        do_not_contact: boolean;
        conversation_resumed: boolean;
        route_changed: boolean;
        schedule_changed: boolean;
        pilot_quarantined_at:Date|null;
      }>>`
        SELECT
          cs.contact_id, cs.pilot_quarantined_at,
          cs.conversation_id,
          (COALESCE((SELECT md5(jsonb_build_array(f.id, f.channel, extract(epoch FROM f.scheduled_at), f.needs_resolution,
            f.appointment_revision, f.appointment_state)::text) FROM retell_followup_requests f
            WHERE f.call_id=cs.id AND f.workspace_id=cs.workspace_id AND f.contact_id=cs.contact_id), 'none') IS DISTINCT FROM ${input.expected_followup_schedule_version ?? null}::text AND ${input.expected_followup_schedule_version ?? null}::text IS NOT NULL) AS schedule_changed,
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
                  OR ('no_contactar' IN (analysis_event.payload->'analysis'->>'result', analysis_event.payload->'analysis'->>'resultado')
                  AND analysis_event.event_id NOT LIKE 'retell:tool:%' AND analysis_event.event_id NOT LIKE 'retell:partial:%')
                )
            )
            OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar')
          ) AS do_not_contact,
          (
            (((cs.retell_recovered_at IS NOT NULL AND cs.completed_at < now() - interval '15 minutes')
                OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
                  AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at)
                OR EXISTS (SELECT 1 FROM conversations captured_conversation
                  JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=captured_conversation.channel_thread_id
                    AND si.contact_id=captured_conversation.contact_id AND si.workspace_id=cs.workspace_id
                  JOIN studyx_private.whatsapp_webhook_inbox captured ON captured.workspace_id=si.workspace_id
                    AND captured.business_account_id=si.waba_id AND captured.phone_number_id=si.phone_number_id
                    AND captured.payload#>>'{message,from}'=si.sender_id
                  WHERE captured_conversation.id=cs.conversation_id AND captured_conversation.contact_id=cs.contact_id
                    AND captured.kind='message' AND captured.pilot_quarantined_at IS NULL
                    AND captured.pilot_eligible_at IS NOT NULL AND captured.received_at>cs.completed_at AND captured.occurred_at+interval '1 second'>cs.completed_at
                    AND NOT EXISTS (SELECT 1 FROM messages origin JOIN channel_events origin_event ON origin_event.id=origin.source_event_id
                      WHERE origin.id IN (cs.source_turn_id,cs.consent_source_message_id)
                        AND origin.conversation_id=cs.conversation_id AND origin.contact_id=cs.contact_id
                        AND origin_event.provider='whatsapp_cloud' AND origin_event.integration_id=si.waba_id||':'||si.phone_number_id
                        AND origin_event.channel_thread_id=si.canonical_thread_id
                        AND origin_event.external_message_id=captured.message_id)
                    AND captured.occurred_at<=clock_timestamp())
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
        return { do_not_contact: false, conversation_resumed: call.conversation_resumed, route_changed: call.route_changed, schedule_changed: call.schedule_changed,
          inbound_order_ambiguous: call.conversation_resumed && await this.capturedInboundOrderOn(tx, input.call_id) === 'ambiguous' };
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
        WHEN EXISTS (SELECT 1 FROM messages source WHERE source.id=cs.source_turn_id
          AND source.metadata->'post_call_followup_disposition_v1'->>'call_id'=cs.id::text
          AND source.metadata->'post_call_followup_disposition_v1'->>'state'='review_required') THEN 'NARRATIVE_REVIEW_REQUIRED'
        WHEN cs.pilot_quarantined_at IS NOT NULL THEN 'PILOT_SCOPE_DENIED'
        WHEN cs.workspace_id IS NULL THEN 'WORKSPACE_UNRESOLVED'
        WHEN NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = cs.conversation_id AND c.contact_id = cs.contact_id) THEN 'CONVERSATION_UNRESOLVED'
        WHEN NOT EXISTS (SELECT 1 FROM workspaces w JOIN workspace_contacts wc ON wc.workspace_id = w.id
          WHERE w.id = cs.workspace_id AND w.status = 'active' AND wc.contact_id = cs.contact_id
          AND wc.lifecycle_status = 'active') THEN 'MEMBERSHIP_INACTIVE'
        WHEN EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
          AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at) THEN 'NEW_INBOUND'
        WHEN EXISTS (SELECT 1 FROM conversations c JOIN studyx_private.whatsapp_scoped_identities si
          ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id AND si.workspace_id=cs.workspace_id
          JOIN studyx_private.whatsapp_webhook_inbox captured ON captured.workspace_id=si.workspace_id
            AND captured.business_account_id=si.waba_id AND captured.phone_number_id=si.phone_number_id
            AND captured.payload#>>'{message,from}'=si.sender_id
          WHERE c.id=cs.conversation_id AND c.contact_id=cs.contact_id AND captured.kind='message'
            AND captured.pilot_quarantined_at IS NULL AND captured.pilot_eligible_at IS NOT NULL
            AND captured.received_at>cs.completed_at AND captured.occurred_at+interval '1 second'>cs.completed_at AND NOT EXISTS (SELECT 1 FROM messages origin JOIN channel_events origin_event ON origin_event.id=origin.source_event_id
                      WHERE origin.id IN (cs.source_turn_id,cs.consent_source_message_id)
                        AND origin.conversation_id=cs.conversation_id AND origin.contact_id=cs.contact_id
                        AND origin_event.provider='whatsapp_cloud' AND origin_event.integration_id=si.waba_id||':'||si.phone_number_id
                        AND origin_event.channel_thread_id=si.canonical_thread_id
                        AND origin_event.external_message_id=captured.message_id)
                    AND captured.occurred_at<=clock_timestamp()) THEN 'NEW_CAPTURED_INBOUND'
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
    const reason = rows[0]?.reason ?? 'CALL_NOT_FOUND';
    return reason === 'NEW_CAPTURED_INBOUND' && await this.capturedInboundOrderOn(this.db, callId) === 'ambiguous'
      ? 'INBOUND_ORDER_AMBIGUOUS' : reason;
  }

  async listPendingFollowups(input: {
    limit: number;
    grace_seconds: number;
    call_id?: string;
  }): Promise<TerminalCallForFollowup[]> {
    await quarantinePilotEffectQueue(this.db,'followup');
    const line = loadDeploymentLine();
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
      followup_schedule_version: string;
      analysis_status: 'pending' | 'completed' | 'failed';
      prompt_version: string;
      disconnection_reason: CallEndReason | null;
      provider_disconnection_reason: string | null;
      do_not_contact: boolean;
      do_not_contact_unresolved: 'pending' | 'expired' | null;
    }>>`
      SELECT cs.id, cs.contact_id, cs.conversation_id, cs.status, cs.result, cs.provider,
             (SELECT COALESCE(a.payload -> 'analysis' ->> 'result', a.payload -> 'analysis' ->> 'resultado')
               FROM call_events a WHERE a.call_id = cs.id AND a.event_type = 'analyzed'
                 AND COALESCE(a.payload -> 'analysis' ->> 'result', a.payload -> 'analysis' ->> 'resultado') IS NOT NULL
                 -- An in-call no_contactar label without the explicit flag is a claim, not a report of the call.
                 AND NOT ((a.event_id LIKE 'retell:tool:%' OR a.event_id LIKE 'retell:partial:%')
                   AND 'no_contactar' IN (a.payload->'analysis'->>'result', a.payload->'analysis'->>'resultado')
                   AND a.payload->'analysis'->>'pidio_no_contactar' IS DISTINCT FROM 'true')
               ORDER BY CASE WHEN a.event_id LIKE 'retell:tool:%' THEN 0 WHEN a.event_id LIKE 'retell:webhook:%' THEN 1 ELSE 2 END,
                 COALESCE((a.payload ->> 'revision')::int, 0) DESC, a.event_id LIMIT 1) AS reported_result,
             COALESCE((SELECT md5(jsonb_build_array(f.id, f.channel, extract(epoch FROM f.scheduled_at), f.needs_resolution,
            f.appointment_revision, f.appointment_state)::text) FROM retell_followup_requests f
            WHERE f.call_id=cs.id AND f.workspace_id=cs.workspace_id AND f.contact_id=cs.contact_id), 'none') AS followup_schedule_version,
             cs.workspace_id, cs.analysis_status, cs.prompt_version, conversation.channel,
             ended.payload->>'disconnection_reason' AS disconnection_reason,
             ended.payload->>'provider_disconnection_reason' AS provider_disconnection_reason,
             EXISTS (
               SELECT 1 FROM call_events AS analysis_event
               WHERE analysis_event.call_id = cs.id
               AND analysis_event.event_type = 'analyzed'
               AND (
                 analysis_event.payload -> 'analysis' ->> 'pidio_no_contactar' = 'true'
                 OR ('no_contactar' IN (analysis_event.payload->'analysis'->>'result', analysis_event.payload->'analysis'->>'resultado')
                 AND analysis_event.event_id NOT LIKE 'retell:tool:%' AND analysis_event.event_id NOT LIKE 'retell:partial:%')
               )
             )
             OR cs.result = 'no_contactar'
             OR EXISTS (SELECT 1 FROM consent_events WHERE event_key = 'call:' || cs.id::text || ':no_contactar') AS do_not_contact,
             -- Mirrors resolveCallDoNotContact: an in-call claim stays unresolved until a
             -- final analysis explicitly says the customer did not ask. Past the Retell
             -- recovery window it is due for a bounded close without sending.
             CASE WHEN EXISTS (SELECT 1 FROM call_events claim WHERE claim.call_id = cs.id AND claim.event_type = 'analyzed'
                   AND (claim.event_id LIKE 'retell:tool:%' OR claim.event_id LIKE 'retell:partial:%')
                   AND 'no_contactar' IN (claim.payload->'analysis'->>'result', claim.payload->'analysis'->>'resultado')
                   AND claim.payload->'analysis'->>'pidio_no_contactar' IS DISTINCT FROM 'true')
               AND NOT EXISTS (SELECT 1 FROM call_events settled WHERE settled.call_id = cs.id AND settled.event_type = 'analyzed'
                   AND settled.event_id NOT LIKE 'retell:tool:%' AND settled.event_id NOT LIKE 'retell:partial:%'
                   AND settled.payload->'analysis'->>'pidio_no_contactar' = 'false')
             THEN CASE WHEN COALESCE(cs.completed_at, cs.updated_at) < now() - interval '15 minutes'
               THEN 'expired' ELSE 'pending' END END AS do_not_contact_unresolved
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
        AND studyx_private.whatsapp_line_owns(cs.workspace_id,cs.contact_id,cs.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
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
                OR ('no_contactar' IN (dnc_event.payload->'analysis'->>'result', dnc_event.payload->'analysis'->>'resultado')
                AND dnc_event.event_id NOT LIKE 'retell:tool:%' AND dnc_event.event_id NOT LIKE 'retell:partial:%')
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
                OR ('no_contactar' IN (dnc_event.payload->'analysis'->>'result', dnc_event.payload->'analysis'->>'resultado')
                AND dnc_event.event_id NOT LIKE 'retell:tool:%' AND dnc_event.event_id NOT LIKE 'retell:partial:%')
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
        -- Follow-ups that failed three times are exhausted for every sweep.
        AND cs.post_call_followup_attempts < 3
        -- Parked on the WhatsApp system job lane: its settler owns the row until it releases it.
        AND cs.post_call_followup_queued_at IS NULL
        -- Review dispositions remove permanently stale drafts from the bounded
        -- oldest-first scan. Real acceptance still recovers the missing marker;
        -- late DNC must always execute even when the draft was suppressed.
        AND (
          NOT EXISTS (SELECT 1 FROM messages source WHERE source.id=cs.source_turn_id
            AND source.metadata->'post_call_followup_disposition_v1'->>'call_id'=cs.id::text
            AND source.metadata->'post_call_followup_disposition_v1'->>'state'='review_required')
          OR EXISTS (SELECT 1 FROM outbound_deliveries accepted WHERE accepted.idempotency_key='post-call:'||cs.id::text
            AND accepted.contact_id=cs.contact_id AND accepted.conversation_id=cs.conversation_id
            AND accepted.state IN ('submitted','delivered'))
          OR cs.result='no_contactar'
          OR EXISTS (SELECT 1 FROM call_events dnc WHERE dnc.call_id=cs.id AND dnc.event_type='analyzed'
            AND (dnc.payload->'analysis'->>'pidio_no_contactar'='true'
              OR ('no_contactar' IN (dnc.payload->'analysis'->>'result', dnc.payload->'analysis'->>'resultado') AND dnc.event_id NOT LIKE 'retell:tool:%' AND dnc.event_id NOT LIKE 'retell:partial:%')))
          OR EXISTS (SELECT 1 FROM consent_events WHERE event_key='call:'||cs.id::text||':no_contactar')
        )
        -- A later visible answer supersedes an unsent follow-up. An already
        -- accepted post-call delivery must still recover its completion marker.
        AND (
          (NOT ((cs.retell_recovered_at IS NOT NULL AND cs.completed_at < now() - interval '15 minutes')
                OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cs.conversation_id
                  AND m.contact_id = cs.contact_id AND m.direction = 'inbound' AND (cs.retell_recovered_at IS NOT NULL OR m.id <> cs.source_turn_id) AND m.created_at > cs.completed_at)
                OR EXISTS (SELECT 1 FROM conversations captured_conversation
                  JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=captured_conversation.channel_thread_id
                    AND si.contact_id=captured_conversation.contact_id AND si.workspace_id=cs.workspace_id
                  JOIN studyx_private.whatsapp_webhook_inbox captured ON captured.workspace_id=si.workspace_id
                    AND captured.business_account_id=si.waba_id AND captured.phone_number_id=si.phone_number_id
                    AND captured.payload#>>'{message,from}'=si.sender_id
                  WHERE captured_conversation.id=cs.conversation_id AND captured_conversation.contact_id=cs.contact_id
                    AND captured.kind='message' AND captured.pilot_quarantined_at IS NULL
                    AND captured.pilot_eligible_at IS NOT NULL AND captured.received_at>cs.completed_at AND captured.occurred_at+interval '1 second'>cs.completed_at
                    AND NOT EXISTS (SELECT 1 FROM messages origin JOIN channel_events origin_event ON origin_event.id=origin.source_event_id
                      WHERE origin.id IN (cs.source_turn_id,cs.consent_source_message_id)
                        AND origin.conversation_id=cs.conversation_id AND origin.contact_id=cs.contact_id
                        AND origin_event.provider='whatsapp_cloud' AND origin_event.integration_id=si.waba_id||':'||si.phone_number_id
                        AND origin_event.channel_thread_id=si.canonical_thread_id
                        AND origin_event.external_message_id=captured.message_id)
                    AND captured.occurred_at<=clock_timestamp())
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
          OR cs.result='no_contactar'
          OR EXISTS (SELECT 1 FROM call_events dnc WHERE dnc.call_id=cs.id AND dnc.event_type='analyzed'
            AND (dnc.payload->'analysis'->>'pidio_no_contactar'='true'
              OR ('no_contactar' IN (dnc.payload->'analysis'->>'result', dnc.payload->'analysis'->>'resultado') AND dnc.event_id NOT LIKE 'retell:tool:%' AND dnc.event_id NOT LIKE 'retell:partial:%')))
          OR EXISTS (SELECT 1 FROM consent_events WHERE event_key='call:'||cs.id::text||':no_contactar')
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
      followup_schedule_version: row.followup_schedule_version,
      analysis_status: row.analysis_status,
      prompt_version: row.prompt_version,
      disconnection_reason: row.disconnection_reason,
      provider_disconnection_reason: row.provider_disconnection_reason,
      do_not_contact: row.do_not_contact,
      do_not_contact_unresolved: row.do_not_contact_unresolved,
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

  /**
   * 'queued': the row is parked and the job exists (both in one transaction, only if the guarded claim won).
   * 'not_lane': the route is not Meta-owned, the caller keeps the old path. 'skipped': the row is not claimable
   * (already parked, quarantined, exhausted or completed): nothing is sent and nothing is enqueued.
   * The job expires 24 h after the call ended: after that a follow-up no longer makes sense.
   */
  async enqueueLaneFollowup(input: Parameters<NonNullable<PostCallFollowupStore['enqueueLaneFollowup']>>[0]): Promise<'queued' | 'not_lane' | 'skipped'> {
    const { call } = input;
    if (!call.workspace_id) return 'not_lane';
    const route = await resolveOwnedWhatsAppRoute(this.db, { workspaceId: call.workspace_id, contactId: call.contact_id,
      conversationId: call.conversation_id } as SendOutboundMessageInput);
    if (!route || route === 'hold' || route.owner !== 'meta') return 'not_lane';
    const payload = { call, content: input.content, authorized_egress: input.authorizedEgress, brief: input.brief,
      narrative_schedule: input.narrative_schedule, narrative_payment: input.narrative_payment, trace_id: input.trace_id };
    return this.db.begin(async (tx) => {
      const claimed = await tx`
        UPDATE call_sessions SET post_call_followup_queued_at = now()
        WHERE id = ${call.call_id}::uuid AND post_call_followup_queued_at IS NULL AND pilot_quarantined_at IS NULL
          AND post_call_followup_attempts < 3
          AND NOT EXISTS (SELECT 1 FROM channel_events ce WHERE ce.event_kind = 'system_call_result'
            AND ce.external_event_id = 'system:call_result:' || call_sessions.id::text)
        RETURNING id`;
      if (claimed.length === 0) return 'skipped' as const;
      await tx`
        SELECT studyx_private.whatsapp_system_enqueue(${call.workspace_id!}::uuid, ${route.scope.wabaId}, ${route.scope.phoneNumberId},
          ${call.contact_id}::uuid, 'post_call', ${call.call_id}::uuid, ${`post-call:${call.call_id}`}, ${tx.json(payload as never)},
          ${tx.json({ owner: 'meta' })}, ${(input.composed_after ?? new Date()).toISOString()}::timestamptz, 'none', NULL,
          (SELECT COALESCE(completed_at, updated_at) + interval '24 hours' FROM call_sessions WHERE id = ${call.call_id}::uuid))`;
      return 'queued' as const;
    });
  }

  /** True while the ledger row still wants the lane's send: parked and not quarantined. */
  async isLaneFollowupLive(callId: string): Promise<boolean> {
    const rows = await this.db`SELECT 1 FROM call_sessions WHERE id = ${callId}::uuid AND post_call_followup_queued_at IS NOT NULL
      AND pilot_quarantined_at IS NULL`;
    return rows.length > 0;
  }

  /** The lane's word on a parked follow-up. Releasing hands the row back to the sweep. */
  async recordLaneOutcome(input: { call_id: string; reason: string; release: boolean }): Promise<void> {
    await this.db`
      UPDATE call_sessions
      SET post_call_followup_last_error = ${input.reason},
          post_call_followup_queued_at = CASE WHEN ${input.release} THEN NULL ELSE post_call_followup_queued_at END
      WHERE id = ${input.call_id}::uuid AND pilot_quarantined_at IS NULL`;
  }

  /** recordFollowupFailure for a parked row: same attempt accounting, never touches a quarantined row. */
  async recordLaneFailure(input: { call_id: string; error_code: string }): Promise<void> {
    await this.db`
      UPDATE call_sessions
      SET post_call_followup_attempts = post_call_followup_attempts + 1,
          post_call_followup_last_error = ${input.error_code},
          -- A parked row stays with the lane: scheduling a sweep retry here would let another consumer pick it up.
          post_call_followup_next_at = CASE WHEN post_call_followup_queued_at IS NOT NULL THEN post_call_followup_next_at
            ELSE CASE post_call_followup_attempts WHEN 0 THEN now() + interval '3 minutes'
              WHEN 1 THEN now() + interval '10 minutes' ELSE NULL END END
      WHERE id = ${input.call_id}::uuid AND pilot_quarantined_at IS NULL`;
  }

  async recordFollowupFailure(input: {
    call_id: string;
    error_code: string;
  }): Promise<{ attempts: number }> {
    const [row] = await this.db<Array<{ attempts: number }>>`
      UPDATE call_sessions
      SET post_call_followup_attempts = post_call_followup_attempts + 1,
          post_call_followup_last_error = ${input.error_code},
          post_call_followup_next_at = CASE post_call_followup_attempts
            WHEN 0 THEN now() + interval '3 minutes'
            WHEN 1 THEN now() + interval '10 minutes'
            ELSE NULL
          END
      WHERE id = ${input.call_id}::uuid
      RETURNING post_call_followup_attempts AS attempts
    `;
    return { attempts: row?.attempts ?? 0 };
  }

  async recordFollowupDeferral(input: {
    call_id: string;
    reason: string;
  }): Promise<void> {
    await this.db`
      UPDATE call_sessions
      SET post_call_followup_last_error = ${input.reason},
          post_call_followup_next_at = now() + interval '2 minutes'
      WHERE id = ${input.call_id}::uuid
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
