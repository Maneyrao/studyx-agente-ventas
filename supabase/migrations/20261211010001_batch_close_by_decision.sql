-- A claimed inbound batch must always terminate. Two additive functions; nothing existing is replaced.
--
-- 1. complete_inbound_batch_by_decision: idempotent close that uses the persisted decision as proof
--    instead of the claim token. A decision exists only after a claimed turn committed, so closing is
--    safe from any job of the batch, including after a lease was lost or the first close failed.
-- 2. sweep_stale_whatsapp_batches: bounded sweep for Meta direct batches whose lease expired and whose
--    capture jobs are all terminal.

CREATE OR REPLACE FUNCTION public.complete_inbound_batch_by_decision(p_batch_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_state text;
BEGIN
  UPDATE inbound_batches AS b
  SET state        = 'completed',
      completed_at = now(),
      lease_until  = NULL,
      version      = b.version + 1,
      updated_at   = now()
  WHERE b.id = p_batch_id
    AND b.state = 'claimed'
    AND EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id);
  IF FOUND THEN RETURN 'completed'; END IF;
  SELECT state INTO v_state FROM inbound_batches WHERE id = p_batch_id;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  RETURN CASE WHEN v_state = 'completed' THEN 'duplicate' ELSE 'no_decision' END;
END;
$$;

CREATE OR REPLACE FUNCTION public.sweep_stale_whatsapp_batches(p_workspace uuid, p_limit integer DEFAULT 50)
RETURNS TABLE (batch_id uuid, action text)
LANGUAGE plpgsql
-- DEFINER: it must read studyx_private routes/identities/jobs, which the caller role cannot select.
-- Only actionable batches (a decision exists, or a newer batch of the conversation is decided) are
-- selected, locked and counted against p_limit, so batches nobody will finish can never starve them.
-- Stuck batches are reported separately and untouched, capped at 1000 rows.
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH stale AS (
    SELECT b.id,
      EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id) AS has_decision
    FROM inbound_batches b
    JOIN conversations c ON c.id = b.conversation_id AND c.contact_id = b.contact_id
    WHERE b.state = 'claimed' AND b.lease_until <= now()
      AND EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si
        JOIN studyx_private.whatsapp_routes r ON r.workspace_id = si.workspace_id AND r.waba_id = si.waba_id
          AND r.phone_number_id = si.phone_number_id AND r.owner = 'meta'
        WHERE si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id AND si.workspace_id = p_workspace)
      AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
        JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id = e.id
        WHERE e.direct_batch_id = b.id AND j.state IN ('pending', 'leased'))
      AND (EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id)
        OR EXISTS (SELECT 1 FROM inbound_batches n
          JOIN messages nm ON nm.batch_id = n.id JOIN agent_decisions nd ON nd.turn_id = nm.id
          WHERE n.conversation_id = b.conversation_id AND n.created_at > b.created_at))
    ORDER BY b.lease_until
    LIMIT GREATEST(1, p_limit)
    FOR UPDATE OF b SKIP LOCKED
  ), completed AS (
    UPDATE inbound_batches AS b
    SET state = 'completed', completed_at = now(), lease_until = NULL, version = b.version + 1, updated_at = now()
    FROM stale WHERE b.id = stale.id AND stale.has_decision
    RETURNING b.id
  ), abandoned AS (
    UPDATE inbound_batches AS b
    SET state = 'abandoned', completed_at = now(), lease_until = NULL, last_error_code = 'SUPERSEDED_STALE_CLAIM',
        version = b.version + 1, updated_at = now()
    FROM stale WHERE b.id = stale.id AND NOT stale.has_decision
    RETURNING b.id
  )
  SELECT c.id, 'completed'::text FROM completed c
  UNION ALL SELECT a.id, 'abandoned'::text FROM abandoned a;

  RETURN QUERY
  SELECT b.id, 'stuck'::text
  FROM inbound_batches b
  JOIN conversations c ON c.id = b.conversation_id AND c.contact_id = b.contact_id
  WHERE b.state = 'claimed' AND b.lease_until <= now()
    AND EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si
      JOIN studyx_private.whatsapp_routes r ON r.workspace_id = si.workspace_id AND r.waba_id = si.waba_id
        AND r.phone_number_id = si.phone_number_id AND r.owner = 'meta'
      WHERE si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id AND si.workspace_id = p_workspace)
    AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
      JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id = e.id
      WHERE e.direct_batch_id = b.id AND j.state IN ('pending', 'leased'))
    AND NOT EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id)
    AND NOT EXISTS (SELECT 1 FROM inbound_batches n
      JOIN messages nm ON nm.batch_id = n.id JOIN agent_decisions nd ON nd.turn_id = nm.id
      WHERE n.conversation_id = b.conversation_id AND n.created_at > b.created_at)
  ORDER BY b.lease_until
  LIMIT 1000;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_inbound_batch_by_decision(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.sweep_stale_whatsapp_batches(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_inbound_batch_by_decision(uuid) TO orchestrator_role;
GRANT EXECUTE ON FUNCTION public.sweep_stale_whatsapp_batches(uuid, integer) TO orchestrator_role;
