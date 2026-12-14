-- A post-call follow-up handed to the WhatsApp system job lane is parked on its ledger row so the sweep does not
-- claim it again. The lane's settler records the outcome; only an owner change releases it back to the sweep.
BEGIN;
ALTER TABLE call_sessions ADD COLUMN IF NOT EXISTS post_call_followup_queued_at timestamptz;

-- Every path that pilot-quarantines a call (the quarantine sweep, future ones) must also retire the queued
-- follow-up, or the lane would still send it. Settled terminally here so no sibling has to remember.
-- (A terminal call status is immutable, so a cancel can never reach a queued row.)
CREATE FUNCTION studyx_private.post_call_lane_retire() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_system_jobs s SET state='dead', settlement_kind='failed_final',
   last_reason_code='PILOT_SCOPE_DENIED',
   settled_at=clock_timestamp(), lease_until=NULL, token=NULL
  WHERE s.kind='post_call' AND s.ledger_id=NEW.id AND s.state IN ('pending','held');
 RETURN NEW;
END $$;
CREATE TRIGGER post_call_lane_retire BEFORE UPDATE OF pilot_quarantined_at ON call_sessions
 FOR EACH ROW WHEN (NEW.post_call_followup_queued_at IS NOT NULL
   AND NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL)
 EXECUTE FUNCTION studyx_private.post_call_lane_retire();
COMMIT;
