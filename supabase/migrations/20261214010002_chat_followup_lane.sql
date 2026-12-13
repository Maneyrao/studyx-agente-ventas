-- A follow-up handed to the per-chat WhatsApp system lane (STUDYX_LANE_CHAT_FOLLOWUP) is 'queued':
-- composed and authorized by the cron, owned by the lane until its settler reports the final word.
BEGIN;
ALTER TABLE public.agent_a_chat_followups DROP CONSTRAINT agent_a_chat_followups_state_check;
ALTER TABLE public.agent_a_chat_followups ADD CONSTRAINT agent_a_chat_followups_state_check
  CHECK (state IN ('offered','scheduled','queued','sent','cancelled','expired','blocked'));

-- Whoever cancels, expires or quarantines a queued follow-up (customer cancel, supersede, grace expiry, pilot policy)
-- also closes the lane job that has not started yet. A job already leased is stopped by the handler's own re-check.
CREATE FUNCTION studyx_private.close_chat_followup_lane_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_system_jobs s SET state='completed', settled_at=clock_timestamp(),
   settlement_kind=CASE WHEN NEW.state='expired' THEN 'expired' ELSE 'superseded' END,
   last_reason_code=CASE WHEN NEW.pilot_quarantined_at IS NOT NULL THEN 'PILOT_SCOPE_DENIED'
     WHEN NEW.state='expired' THEN 'TIME_EXPIRED' ELSE 'CHAT_FOLLOWUP_CANCELLED' END,
   lease_until=NULL, token=NULL
 WHERE s.kind='chat_followup' AND s.ledger_id=NEW.id AND s.state IN ('pending','held');
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION studyx_private.close_chat_followup_lane_job() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER close_chat_followup_lane_job AFTER UPDATE ON public.agent_a_chat_followups
  FOR EACH ROW WHEN (OLD.state = 'queued' AND (NEW.state IN ('cancelled','expired','blocked')
    OR (NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL)))
  EXECUTE FUNCTION studyx_private.close_chat_followup_lane_job();
COMMIT;
