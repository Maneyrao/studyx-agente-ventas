-- Two deployments (WhatsApp lines) share one database and workspace. Background workers must only
-- touch rows of their own line. Additive: new helper + new overloads; the old signatures are untouched.
--
-- Rule (whatsapp_line_owns): a row belongs to a deployment when the row's contact/conversation has a
-- Meta-owned route on p_phone_number_id. A row with NO Meta route belongs to the deployment that owns
-- legacy routes (p_owns_legacy). A row without a conversation whose contact lives on several lines is
-- ambiguous and also goes to the legacy owner, so two deployments never both claim it. p_phone_number_id NULL means "no line filter" (single-line deployment).
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_line_owns(p_workspace uuid, p_contact uuid, p_conversation uuid, p_phone_number_id text, p_owns_legacy boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT p_phone_number_id IS NULL OR COALESCE((
    SELECT CASE WHEN p_conversation IS NULL AND count(DISTINCT r.phone_number_id) > 1 THEN COALESCE(p_owns_legacy, true)
      ELSE bool_or(r.phone_number_id = p_phone_number_id) END
    FROM studyx_private.whatsapp_scoped_identities si
    JOIN studyx_private.whatsapp_routes r ON r.workspace_id = si.workspace_id AND r.waba_id = si.waba_id
      AND r.phone_number_id = si.phone_number_id AND r.owner = 'meta'
    WHERE si.workspace_id = p_workspace AND si.contact_id = p_contact
      AND (p_conversation IS NULL OR si.canonical_thread_id = (SELECT c.channel_thread_id FROM public.conversations c WHERE c.id = p_conversation))
  ), COALESCE(p_owns_legacy, true))
$$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION studyx_private.whatsapp_line_owns(uuid,uuid,uuid,text,boolean) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION studyx_private.whatsapp_line_owns(uuid,uuid,uuid,text,boolean) FROM authenticated;
  END IF;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_line_owns(uuid,uuid,uuid,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_line_owns(uuid,uuid,uuid,text,boolean) TO orchestrator_role;

-- Line-scoped enrollment claim (same body as 20261207010002 plus the own-line predicate).
CREATE OR REPLACE FUNCTION public.claim_central_enrollment_jobs(p_worker text, p_environment text, p_paid_after timestamp with time zone, p_payment_id uuid,
  p_lease_seconds integer, p_phone_number_id text, p_owns_legacy boolean)
 RETURNS SETOF fulfillment_jobs
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH exhausted AS (
    UPDATE public.fulfillment_jobs j SET status = 'dead_letter', lease_until = NULL, leased_by = NULL,
      last_error_code = 'max_attempts_exhausted'
    FROM public.payments p WHERE p.id = j.payment_id AND p.environment = p_environment AND p.provider = 'stripe' AND p.plan_code IS NOT NULL
      AND p.paid_at >= p_paid_after AND (p_payment_id IS NULL OR p.id = p_payment_id)
      AND (p_phone_number_id IS NULL OR studyx_private.whatsapp_line_owns(p.workspace_id, p.contact_id, p.source_conversation_id, p_phone_number_id, p_owns_legacy))
      AND j.pilot_quarantined_at IS NULL AND j.status IN ('pending', 'failed_retryable', 'leased') AND j.attempt_count >= LEAST(j.max_attempts, 3)
      AND (j.status <> 'leased' OR j.lease_until IS NULL OR j.lease_until <= now())
  ), candidates AS (
    SELECT j.id FROM public.fulfillment_jobs j JOIN public.payments p ON p.id = j.payment_id
    WHERE p.environment = p_environment AND p.provider = 'stripe' AND p.plan_code IS NOT NULL AND p.paid_at >= p_paid_after
      AND (p_payment_id IS NULL OR p.id = p_payment_id)
      AND (p_phone_number_id IS NULL OR studyx_private.whatsapp_line_owns(p.workspace_id, p.contact_id, p.source_conversation_id, p_phone_number_id, p_owns_legacy))
      AND j.pilot_quarantined_at IS NULL AND j.status IN ('pending', 'failed_retryable', 'leased') AND j.available_at <= now()
      AND (j.status <> 'leased' OR j.lease_until IS NULL OR j.lease_until <= now())
      AND j.attempt_count < LEAST(j.max_attempts, 3)
    ORDER BY j.available_at, j.created_at, j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1
  ) UPDATE public.fulfillment_jobs j SET status = 'leased', leased_by = p_worker,
      lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 60), 900)),
      attempt_count = j.attempt_count + 1
    FROM candidates c WHERE j.id = c.id RETURNING j.*;
$function$;

-- Line-scoped sheet projection claim. Lead rows resolve the contact from the key; payment rows via the payment.
CREATE OR REPLACE FUNCTION public.claim_sheet_projection_rows(p_worker_id text, p_limit integer, p_lease_seconds integer, p_phone_number_id text, p_owns_legacy boolean)
 RETURNS SETOF sheet_projection_rows
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH exhausted AS (
    UPDATE public.sheet_projection_rows AS stale
    SET
      state = 'dead_letter',
      lease_until = NULL,
      leased_by = NULL,
      error_code = COALESCE(stale.error_code, 'MAX_ATTEMPTS_EXHAUSTED')
    WHERE stale.pilot_quarantined_at IS NULL AND stale.state = 'leased'
      AND (stale.lease_until IS NULL OR stale.lease_until <= now())
      AND stale.attempt_count >= stale.max_attempts
      AND (p_phone_number_id IS NULL OR CASE stale.projection_type
        WHEN 'lead' THEN CASE WHEN split_part(stale.projection_key, ':', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN studyx_private.whatsapp_line_owns(stale.workspace_id, split_part(stale.projection_key, ':', 3)::uuid, NULL, p_phone_number_id, p_owns_legacy)
          ELSE COALESCE(p_owns_legacy, true) END
        ELSE COALESCE((SELECT studyx_private.whatsapp_line_owns(pay.workspace_id, pay.contact_id, pay.source_conversation_id, p_phone_number_id, p_owns_legacy)
          FROM public.payments pay WHERE pay.id = CASE WHEN split_part(stale.projection_key, ':', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN split_part(stale.projection_key, ':', 3)::uuid END), COALESCE(p_owns_legacy, true)) END)
    RETURNING stale.id
  ), candidates AS (
    SELECT spr.id
    FROM public.sheet_projection_rows AS spr
    WHERE spr.pilot_quarantined_at IS NULL AND spr.state IN ('pending', 'leased', 'failed_retryable')
      AND spr.available_at <= now()
      AND (
        spr.state <> 'leased'
        OR spr.lease_until IS NULL
        OR spr.lease_until <= now()
      )
      AND spr.attempt_count < spr.max_attempts
      AND (p_phone_number_id IS NULL OR CASE spr.projection_type
        WHEN 'lead' THEN CASE WHEN split_part(spr.projection_key, ':', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN studyx_private.whatsapp_line_owns(spr.workspace_id, split_part(spr.projection_key, ':', 3)::uuid, NULL, p_phone_number_id, p_owns_legacy)
          ELSE COALESCE(p_owns_legacy, true) END
        ELSE COALESCE((SELECT studyx_private.whatsapp_line_owns(pay.workspace_id, pay.contact_id, pay.source_conversation_id, p_phone_number_id, p_owns_legacy)
          FROM public.payments pay WHERE pay.id = CASE WHEN split_part(spr.projection_key, ':', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN split_part(spr.projection_key, ':', 3)::uuid END), COALESCE(p_owns_legacy, true)) END)
    ORDER BY spr.available_at, spr.created_at, spr.id
    FOR UPDATE SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
  )
  UPDATE public.sheet_projection_rows AS spr
  SET
    state = 'leased',
    leased_by = p_worker_id,
    lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 5), 900)),
    attempt_count = spr.attempt_count + 1
  FROM candidates AS c
  WHERE spr.id = c.id
  RETURNING spr.*;
$function$;

-- Line-scoped stale batch sweep: Meta-only, so only the line matters (p_phone_number_id NULL = any line).
CREATE OR REPLACE FUNCTION public.sweep_stale_whatsapp_batches(p_workspace uuid, p_limit integer, p_phone_number_id text)
RETURNS TABLE (batch_id uuid, action text)
LANGUAGE plpgsql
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
        WHERE si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id AND si.workspace_id = p_workspace
          AND (p_phone_number_id IS NULL OR r.phone_number_id = p_phone_number_id))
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
      WHERE si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id AND si.workspace_id = p_workspace
        AND (p_phone_number_id IS NULL OR r.phone_number_id = p_phone_number_id))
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

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.claim_central_enrollment_jobs(text,text,timestamptz,uuid,integer,text,boolean),
      public.claim_sheet_projection_rows(text,integer,integer,text,boolean),
      public.sweep_stale_whatsapp_batches(uuid,integer,text) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.claim_central_enrollment_jobs(text,text,timestamptz,uuid,integer,text,boolean),
      public.claim_sheet_projection_rows(text,integer,integer,text,boolean),
      public.sweep_stale_whatsapp_batches(uuid,integer,text) FROM authenticated;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.claim_central_enrollment_jobs(text,text,timestamptz,uuid,integer,text,boolean),
  public.claim_sheet_projection_rows(text,integer,integer,text,boolean),
  public.sweep_stale_whatsapp_batches(uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_central_enrollment_jobs(text,text,timestamptz,uuid,integer,text,boolean),
  public.claim_sheet_projection_rows(text,integer,integer,text,boolean),
  public.sweep_stale_whatsapp_batches(uuid,integer,text) TO orchestrator_role;
