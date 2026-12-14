-- A failed turn must not leave its batch fenced for the whole 120 s lease: the retry of the same capture
-- gets a new job token, hence a new claimed_by, and cannot take back its own live claim. Expire the lease
-- immediately, only for the exact claimer and only while no decision was committed for the batch.
CREATE OR REPLACE FUNCTION public.release_inbound_batch_claim(p_batch_id uuid, p_claimed_by text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE inbound_batches AS b
  SET lease_until = now(),
      version     = b.version + 1,
      updated_at  = now()
  WHERE b.id = p_batch_id
    AND b.state = 'claimed'
    AND b.claimed_by = p_claimed_by
    AND b.lease_until > now()
    AND NOT EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id);
  RETURN FOUND;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.release_inbound_batch_claim(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_inbound_batch_claim(uuid, text) TO orchestrator_role, service_role;
