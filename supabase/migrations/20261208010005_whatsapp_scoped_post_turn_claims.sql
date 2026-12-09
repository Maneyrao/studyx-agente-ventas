-- Scoped opt-in overloads; existing three-argument cron calls stay unchanged.
CREATE OR REPLACE FUNCTION public.claim_sheet_projection_rows(p_worker_id text,p_limit integer,p_lease_seconds integer,p_scope jsonb)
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
    WHERE stale.pilot_quarantined_at IS NULL AND stale.workspace_id=(p_scope->>'workspace_id')::uuid AND stale.projection_type='lead' AND stale.projection_key='lead:'||(p_scope->>'workspace_id')||':'||(p_scope->>'contact_id') AND stale.updated_at>=(p_scope->>'created_after')::timestamptz AND stale.state = 'leased'
      AND (stale.lease_until IS NULL OR stale.lease_until <= now())
      AND stale.attempt_count >= stale.max_attempts
    RETURNING stale.id
  ), candidates AS (
    SELECT spr.id
    FROM public.sheet_projection_rows AS spr
    WHERE spr.pilot_quarantined_at IS NULL AND spr.workspace_id=(p_scope->>'workspace_id')::uuid AND spr.projection_type='lead' AND spr.projection_key='lead:'||(p_scope->>'workspace_id')||':'||(p_scope->>'contact_id') AND spr.updated_at>=(p_scope->>'created_after')::timestamptz AND spr.state IN ('pending', 'leased', 'failed_retryable')
      AND spr.available_at <= now()
      AND (
        spr.state <> 'leased'
        OR spr.lease_until IS NULL
        OR spr.lease_until <= now()
      )
      AND spr.attempt_count < spr.max_attempts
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
CREATE OR REPLACE FUNCTION public.claim_memory_embeddings(
  p_worker_id     text,
  p_limit         integer,
  p_lease_seconds integer,
  p_scope jsonb
)
RETURNS TABLE (
  memory_id   uuid,
  contact_id  uuid,
  value_text  text,
  attempts    integer,
  max_attempts integer,
  leased_by   text,
  lease_until timestamptz
)
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  WITH exhausted_candidates AS (
    SELECT sm.id
    FROM public.selected_memories AS sm
    WHERE sm.contact_id=(p_scope->>'contact_id')::uuid AND sm.created_at>=(p_scope->>'created_after')::timestamptz AND EXISTS(SELECT 1 FROM public.messages source JOIN public.workspace_contacts membership ON membership.contact_id=source.contact_id AND membership.workspace_id=(p_scope->>'workspace_id')::uuid WHERE source.id=sm.source_message_id AND source.batch_id=(p_scope->>'batch_id')::uuid AND source.contact_id=sm.contact_id) AND sm.embedding_attempts >= sm.embedding_max_attempts
      AND (
        sm.embedding_state IN ('pending', 'failed_retryable')
        OR (sm.embedding_state = 'leased' AND sm.lease_until <= now())
      )
    ORDER BY sm.embedding_updated_at NULLS FIRST, sm.created_at, sm.id
    FOR UPDATE SKIP LOCKED
    LIMIT 100
  ), exhausted AS (
    UPDATE public.selected_memories AS stale
    SET embedding_state = 'dead_letter',
        lease_until = NULL,
        leased_by = NULL,
        embedding_last_error = COALESCE(stale.embedding_last_error, 'MAX_ATTEMPTS_EXHAUSTED'),
        embedding_updated_at = now()
    FROM exhausted_candidates AS ec
    WHERE stale.id = ec.id
    RETURNING stale.id
  ), candidates AS (
    SELECT sm.id
    FROM public.selected_memories AS sm
    WHERE sm.contact_id=(p_scope->>'contact_id')::uuid AND sm.created_at>=(p_scope->>'created_after')::timestamptz AND EXISTS(SELECT 1 FROM public.messages source JOIN public.workspace_contacts membership ON membership.contact_id=source.contact_id AND membership.workspace_id=(p_scope->>'workspace_id')::uuid WHERE source.id=sm.source_message_id AND source.batch_id=(p_scope->>'batch_id')::uuid AND source.contact_id=sm.contact_id) AND sm.status IN ('accepted', 'active')
      AND sm.embedding_state IN ('pending', 'leased', 'failed_retryable')
      AND sm.embedding_available_at <= now()
      AND (
        sm.embedding_state <> 'leased'
        OR sm.lease_until <= now()
      )
      AND sm.embedding_attempts < sm.embedding_max_attempts
    ORDER BY sm.embedding_available_at, sm.created_at, sm.id
    FOR UPDATE SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 20)
  )
  UPDATE public.selected_memories AS sm
  SET embedding_state = 'leased',
      leased_by = p_worker_id,
      lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 5), 300)),
      embedding_attempts = sm.embedding_attempts + 1,
      embedding_updated_at = now()
  FROM candidates AS c
  WHERE sm.id = c.id
  RETURNING sm.id, sm.contact_id, sm.value_normalized, sm.embedding_attempts,
            sm.embedding_max_attempts, sm.leased_by, sm.lease_until;
$$;
REVOKE ALL ON FUNCTION public.claim_sheet_projection_rows(text,integer,integer,jsonb),public.claim_memory_embeddings(text,integer,integer,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_sheet_projection_rows(text,integer,integer,jsonb),public.claim_memory_embeddings(text,integer,integer,jsonb) TO orchestrator_role,service_role;
