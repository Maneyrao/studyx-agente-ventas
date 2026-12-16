-- One row per direct WhatsApp turn attempt: stage durations, outcome and the machine codes of every rejection or failure.
-- Strictly additive (shared database): a new table and a new purge function; no existing object is touched.
-- No PII: no contact id, no phone, no customer or model text; the job token is stored only as a SHA-256 hash.
CREATE TABLE IF NOT EXISTS studyx_private.turn_attempt_diagnostics (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  capture_id uuid,
  batch_id uuid,
  turn_id uuid,
  inbox_attempt integer,
  job_token_hash text,
  outcome text NOT NULL CHECK (outcome ~ '^[a-z_]{1,40}$'),
  reason_code text CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_:]{0,119}$'),
  stage_ms jsonb NOT NULL DEFAULT '{}'::jsonb,
  rejection_codes text[] NOT NULL DEFAULT '{}',
  rejection_subjects text[] NOT NULL DEFAULT '{}',
  failure_codes text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS turn_attempt_diagnostics_created_at ON studyx_private.turn_attempt_diagnostics (created_at);
CREATE INDEX IF NOT EXISTS turn_attempt_diagnostics_capture ON studyx_private.turn_attempt_diagnostics (capture_id, created_at);
ALTER TABLE studyx_private.turn_attempt_diagnostics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.turn_attempt_diagnostics FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON studyx_private.turn_attempt_diagnostics TO orchestrator_role;
CREATE POLICY turn_attempt_diagnostics_orchestrator ON studyx_private.turn_attempt_diagnostics FOR ALL TO orchestrator_role USING (true) WITH CHECK (true);

-- Bounded retention: called by the whatsapp-recovery cron. Deletes at most p_limit rows older than p_days days.
CREATE OR REPLACE FUNCTION studyx_private.turn_attempt_diagnostics_purge(p_days integer DEFAULT 30, p_limit integer DEFAULT 5000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  DELETE FROM studyx_private.turn_attempt_diagnostics WHERE id IN (
    SELECT id FROM studyx_private.turn_attempt_diagnostics
    WHERE created_at < clock_timestamp() - make_interval(days => greatest(p_days, 1)) ORDER BY id LIMIT greatest(p_limit, 1));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE EXECUTE ON FUNCTION studyx_private.turn_attempt_diagnostics_purge(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION studyx_private.turn_attempt_diagnostics_purge(integer, integer) TO orchestrator_role, service_role;
