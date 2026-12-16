-- Hotfix 2026-12-17: "newer" and "earlier" between inbound messages is ARRIVAL order, not the phone clock.
-- A customer's phone delivered three messages hours late and out of order; the one that arrived last was judged
-- older (its phone clock was earlier), suppressed/held and left out of every reply.
--
-- Only two existing functions change, with the same signature, return contract and grants as production today:
--   1. public.agent_intervention_inbound_v1(uuid): the walk back from the turn's own batch to the unanswered
--      messages is ordered and windowed by (created_at, conversation_seq) (persist order = arrival) instead of
--      message_occurrence_v1. The output keeps the same columns (occurred_at is still message_occurrence_v1); batches are
--      listed in arrival order and messages inside one batch by the phone clock (message_occurrence_v1). Answered/30-minute/20-message rules are unchanged.
--   2. public.schedule_inbound_batch_recovery(uuid,uuid,text,text): the 'superseded' branch compares by
--      (created_at, conversation_seq). Rest of the body is byte-identical to 20261023010007.
-- Safe to apply before or after the TypeScript deploy: old code keeps working (it never depended on the old order
-- for correctness, only for who counted as newer), new code needs this for races inside the 10-minute trust window.
BEGIN;

CREATE OR REPLACE FUNCTION public.agent_intervention_inbound_v1(p_turn_id uuid)
RETURNS TABLE (id uuid, content text, conversation_seq bigint, batch_id uuid, metadata jsonb,
  created_at timestamptz, occurred_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  WITH turn AS (
    SELECT m.conversation_id, m.contact_id, m.batch_id, m.id
    FROM public.messages m WHERE m.id = p_turn_id AND m.direction = 'inbound'
  ), own AS (
    SELECT m.id, m.created_at AS at, m.conversation_seq AS seq
    FROM public.messages m JOIN turn t ON t.conversation_id = m.conversation_id
      AND t.contact_id = m.contact_id AND m.direction = 'inbound'
      AND (m.id = t.id OR (t.batch_id IS NOT NULL AND m.batch_id = t.batch_id))
  ), upper_bound AS (
    SELECT o.at, o.seq FROM own o ORDER BY o.at DESC, o.seq DESC LIMIT 1
  ), earlier AS (
    SELECT m.id, m.created_at AS at, m.conversation_seq AS seq,
      EXISTS (
        SELECT 1 FROM public.agent_decisions d JOIN public.messages dm ON dm.id = d.turn_id
        WHERE (dm.id = m.id OR (m.batch_id IS NOT NULL AND dm.batch_id = m.batch_id))
          AND NOT (d.decision_kind = 'suppress' AND d.reason_code = 'SUPERSEDED_BY_NEWER_INBOUND')
      ) AS answered
    FROM public.messages m JOIN turn t ON t.conversation_id = m.conversation_id AND t.contact_id = m.contact_id
    CROSS JOIN upper_bound u
    WHERE m.direction = 'inbound'
      AND m.id NOT IN (SELECT own.id FROM own)
      AND (m.created_at, m.conversation_seq) < (u.at, u.seq)
      AND m.created_at >= u.at - interval '30 minutes'
  ), last_answered AS (
    SELECT e.at, e.seq FROM earlier e WHERE e.answered ORDER BY e.at DESC, e.seq DESC LIMIT 1
  ), picked AS (
    SELECT e.id FROM earlier e LEFT JOIN last_answered l ON true
    WHERE NOT e.answered AND (l.at IS NULL OR (e.at, e.seq) > (l.at, l.seq))
    ORDER BY e.at DESC, e.seq DESC
    LIMIT 20
  )
  SELECT x.id, x.content, x.conversation_seq, x.batch_id, x.metadata, x.created_at,
    public.message_occurrence_v1(x.metadata, x.created_at)
  FROM public.messages x WHERE x.id IN (SELECT picked.id FROM picked UNION SELECT own.id FROM own)
  ORDER BY min(x.created_at) OVER (PARTITION BY coalesce(x.batch_id, x.id)), coalesce(x.batch_id, x.id),
    public.message_occurrence_v1(x.metadata, x.created_at), x.conversation_seq, x.id
$$;


CREATE OR REPLACE FUNCTION schedule_inbound_batch_recovery(
  p_batch_id uuid,
  p_claim_token uuid,
  p_reason_code text,
  p_workspace_slug text
)
RETURNS TABLE(outcome text, attempt integer, delay_ms integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  b inbound_batches%ROWTYPE;
  prior inbound_batch_recoveries%ROWTYPE;
  next_attempt integer;
  result text;
  delay integer;
  conversation uuid;
BEGIN
  IF p_reason_code !~ '^[A-Z0-9_]{1,128}$' THEN RAISE EXCEPTION 'INVALID_RECOVERY_REASON'; END IF;
  SELECT conversation_id INTO conversation FROM inbound_batches WHERE id = p_batch_id;
  -- Same order as inbound batching: conversation, then batch.
  PERFORM 1 FROM conversations WHERE id = conversation FOR UPDATE;
  SELECT * INTO b FROM inbound_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM workspace_contacts membership
    JOIN workspaces workspace ON workspace.id = membership.workspace_id
    WHERE membership.contact_id = b.contact_id AND workspace.slug = p_workspace_slug
      AND workspace.status = 'active'
  ) THEN
    RETURN QUERY SELECT 'not_owner'::text, 0, 0; RETURN;
  END IF;
  SELECT * INTO prior FROM inbound_batch_recoveries r
    WHERE r.batch_id = p_batch_id AND r.claim_token = p_claim_token;
  IF FOUND THEN
    RETURN QUERY SELECT prior.outcome, prior.attempt, prior.delay_ms;
    RETURN;
  END IF;
  IF b.id IS NULL OR b.state <> 'claimed' OR b.claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN QUERY SELECT 'not_owner'::text, 0, 0; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM agent_decisions WHERE turn_id = b.representative_turn_id) THEN
    RETURN QUERY SELECT 'already_decided'::text, 0, 0; RETURN;
  END IF;
  SELECT COALESCE(MAX(r.attempt), 0) + 1 INTO next_attempt
    FROM inbound_batch_recoveries r WHERE r.batch_id = p_batch_id;

  IF next_attempt > 3 THEN
    UPDATE inbound_batches SET
      state = 'abandoned',
      claim_token = NULL,
      claimed_by = NULL,
      claimed_at = NULL,
      lease_until = NULL,
      last_error_code = CASE
        WHEN b.last_error_code = 'AGENT_A_MANUAL_REPLAY_PENDING'
          THEN 'AGENT_A_MANUAL_REPLAY_FAILED'
        ELSE 'AGENT_A_RECOVERY_EXHAUSTED'
      END,
      completed_at = now(),
      version = version + 1,
      updated_at = now()
      WHERE id = b.id;
    INSERT INTO conversation_sales_context_states_v1
      (workspace_id, conversation_id, contact_id, stage, human_review_requested_at, source_turn_id)
    SELECT membership.workspace_id, b.conversation_id, b.contact_id, 'exploring', now(), b.representative_turn_id
      FROM workspace_contacts membership JOIN workspaces workspace ON workspace.id = membership.workspace_id
      WHERE membership.contact_id = b.contact_id AND workspace.status = 'active'
        AND workspace.slug = p_workspace_slug
    ON CONFLICT (workspace_id, conversation_id) DO UPDATE
      SET human_review_requested_at = COALESCE(conversation_sales_context_states_v1.human_review_requested_at, now()),
          version = conversation_sales_context_states_v1.version + 1, updated_at = now();
    PERFORM append_audit_event_atomic(
      'orchestrator',
      'inbound_batch.manual_replay_failed',
      'inbound_batch',
      b.id,
      jsonb_build_object('reason_code', p_reason_code, 'prior_attempts', 3),
      'inbound-batch-manual-replay-failed:' || b.id::text,
      NULL,
      NULL,
      NULL
    );
    RETURN QUERY SELECT 'exhausted'::text, 3, 0;
    RETURN;
  END IF;

  result := CASE
    WHEN EXISTS (SELECT 1 FROM messages newer
      WHERE newer.conversation_id = conversation AND newer.direction = 'inbound'
      AND newer.batch_id IS DISTINCT FROM b.id
      AND (newer.created_at, newer.conversation_seq) > (
        SELECT current.created_at, current.conversation_seq
        FROM messages current WHERE current.batch_id = b.id
        ORDER BY current.created_at DESC, current.conversation_seq DESC LIMIT 1)) THEN 'superseded'
    WHEN next_attempt >= 3 OR EXISTS (SELECT 1 FROM inbound_batch_recoveries r
      WHERE r.batch_id = b.id AND r.created_at < now() - interval '2 minutes') THEN 'exhausted'
    ELSE 'scheduled' END;
  delay := CASE WHEN result <> 'scheduled' THEN 0 WHEN next_attempt = 1 THEN 2000 ELSE 10000 END;
  INSERT INTO inbound_batch_recoveries(batch_id, claim_token, attempt, reason_code, outcome, delay_ms)
    VALUES (b.id, p_claim_token, next_attempt, p_reason_code, result, delay);
  UPDATE inbound_batches SET
    state = CASE WHEN result = 'scheduled' THEN 'waiting' ELSE 'abandoned' END,
    due_at = now() + delay * interval '1 millisecond',
    hard_deadline_at = now() + (delay + 1000) * interval '1 millisecond',
    claim_token = NULL, claimed_by = NULL, claimed_at = NULL, lease_until = NULL,
    last_error_code = CASE WHEN result = 'exhausted' THEN 'AGENT_A_RECOVERY_EXHAUSTED'
      WHEN result = 'superseded' THEN 'SUPERSEDED_BY_NEWER_INBOUND' ELSE p_reason_code END,
    completed_at = CASE WHEN result = 'scheduled' THEN NULL ELSE now() END,
    version = version + 1, updated_at = now()
    WHERE id = b.id;
  IF result = 'exhausted' THEN
    INSERT INTO conversation_sales_context_states_v1
      (workspace_id, conversation_id, contact_id, stage, human_review_requested_at, source_turn_id)
    SELECT membership.workspace_id, b.conversation_id, b.contact_id, 'exploring', now(), b.representative_turn_id
      FROM workspace_contacts membership JOIN workspaces workspace ON workspace.id = membership.workspace_id
      WHERE membership.contact_id = b.contact_id AND workspace.status = 'active'
        AND workspace.slug = p_workspace_slug
    ON CONFLICT (workspace_id, conversation_id) DO UPDATE
      SET human_review_requested_at = COALESCE(conversation_sales_context_states_v1.human_review_requested_at, now()),
          version = conversation_sales_context_states_v1.version + 1, updated_at = now();
  END IF;
  RETURN QUERY SELECT result, next_attempt, delay;
END $$;

REVOKE ALL ON FUNCTION schedule_inbound_batch_recovery(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION schedule_inbound_batch_recovery(uuid, uuid, text, text)
  TO orchestrator_role;

REVOKE ALL ON FUNCTION public.agent_intervention_inbound_v1(uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orchestrator_role') THEN
    GRANT EXECUTE ON FUNCTION public.agent_intervention_inbound_v1(uuid) TO orchestrator_role;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.agent_intervention_inbound_v1(uuid) TO service_role;
  END IF;
END $$;

COMMIT;
