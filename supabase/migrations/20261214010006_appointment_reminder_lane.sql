-- A call appointment reminder handed to the per-chat WhatsApp system lane (STUDYX_LANE_APPOINTMENT_REMINDER) is 'queued':
-- composed and authorized by the cron, owned by the lane until its settler reports the final word.
BEGIN;
-- A queued reminder still counts as a planned appointment for the silence offers.
DO $$
DECLARE def text := pg_get_viewdef('public.agent_a_silence_due'::regclass); patched text;
BEGIN
 patched := replace(def, 'r.appointment_state = ''planned''::text', 'r.appointment_state = ANY (ARRAY[''planned''::text, ''queued''::text])');
 IF patched = def THEN RAISE EXCEPTION 'SILENCE_DUE_VIEW_PATTERN_MISSING'; END IF;
 EXECUTE 'CREATE OR REPLACE VIEW public.agent_a_silence_due WITH (security_invoker=true) AS ' || rtrim(patched, ';');
END $$;

ALTER TABLE public.retell_followup_requests DROP CONSTRAINT retell_followup_requests_appointment_state_check;
ALTER TABLE public.retell_followup_requests ADD CONSTRAINT retell_followup_requests_appointment_state_check
  CHECK (appointment_state IN ('legacy','planned','queued','reminded','reserved','expired','blocked','cancelled'));

-- Whoever cancels, expires, re-plans or quarantines a queued reminder (appointment cancelled/rescheduled, grace expiry,
-- pilot policy) also closes the lane job of that revision that has not started yet. A job already leased is stopped by
-- the handler's own re-check.
CREATE FUNCTION studyx_private.close_appointment_reminder_lane_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_system_jobs s SET state='completed', settled_at=clock_timestamp(),
   settlement_kind=CASE WHEN NEW.appointment_state='expired' THEN 'expired' ELSE 'superseded' END,
   last_reason_code=CASE WHEN NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL THEN 'PILOT_SCOPE_DENIED'
     WHEN NEW.appointment_state='expired' THEN 'WINDOW_EXPIRED' ELSE 'CALL_APPOINTMENT_CANCELLED' END,
   lease_until=NULL, token=NULL
 WHERE s.kind='appointment_reminder' AND s.ledger_id=NEW.id AND s.state IN ('pending','held')
   AND s.idempotency_key='call-appointment:'||OLD.id::text||':'||OLD.appointment_revision::text;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION studyx_private.close_appointment_reminder_lane_job() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER close_appointment_reminder_lane_job AFTER UPDATE ON public.retell_followup_requests
  FOR EACH ROW WHEN (OLD.appointment_state = 'queued' AND (NEW.appointment_state <> 'queued'
    OR NEW.appointment_revision <> OLD.appointment_revision
    OR (NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL)))
  EXECUTE FUNCTION studyx_private.close_appointment_reminder_lane_job();
COMMIT;
