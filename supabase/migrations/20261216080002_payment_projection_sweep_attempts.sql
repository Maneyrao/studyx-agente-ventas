BEGIN;
-- C-22: the projection sweep (LIMIT 20, oldest first) was starved by 20 payments that always fail. Per-payment attempt
-- state lets it rotate: never-tried first, then the least recently tried, with an exponential backoff per row.
CREATE TABLE IF NOT EXISTS studyx_private.payment_projection_sweep_attempts (
 payment_id uuid PRIMARY KEY REFERENCES public.payments(id),
 attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
 last_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp());
GRANT SELECT,INSERT,UPDATE,DELETE ON studyx_private.payment_projection_sweep_attempts TO orchestrator_role,service_role;
COMMIT;
