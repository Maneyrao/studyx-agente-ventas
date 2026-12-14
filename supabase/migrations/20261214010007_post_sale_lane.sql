-- A post-sale notification handed to the WhatsApp system job lane is parked as 'queued': dispatchNotifications
-- and the narrative lease reclaim only look at pending/dispatched/processing, so a queued row is never claimed twice.
BEGIN;
ALTER TABLE public.post_sale_notifications DROP CONSTRAINT post_sale_notifications_status_check;
ALTER TABLE public.post_sale_notifications ADD CONSTRAINT post_sale_notifications_status_check
  CHECK (status IN ('pending', 'dispatched', 'processing', 'queued', 'sent', 'ambiguous', 'dead_letter', 'cancelled'));

-- Every writer that cancels, supersedes, dead-letters or pilot-quarantines a queued notification must also retire its
-- job, or the lane would still send it. Settled terminally here so no sibling has to remember.
CREATE FUNCTION studyx_private.post_sale_lane_retire() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_system_jobs s SET state='dead', settlement_kind='failed_final',
   last_reason_code=CASE WHEN NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL
     THEN 'PILOT_SCOPE_DENIED' ELSE 'POST_SALE_LEDGER_NOT_QUEUED' END,
   settled_at=clock_timestamp(), lease_until=NULL, token=NULL
  WHERE s.kind='post_sale' AND s.ledger_id=NEW.id AND s.state IN ('pending','held');
 RETURN NEW;
END $$;
CREATE TRIGGER post_sale_lane_retire BEFORE UPDATE OF status, pilot_quarantined_at ON public.post_sale_notifications
 FOR EACH ROW WHEN (OLD.status='queued' AND (NEW.status IN ('cancelled','dead_letter')
   OR (NEW.pilot_quarantined_at IS NOT NULL AND OLD.pilot_quarantined_at IS NULL)))
 EXECUTE FUNCTION studyx_private.post_sale_lane_retire();

-- A queued row whose job ended without the settler putting it back (job dead after repeated failures) must not stay
-- stuck: a credentials message is never dropped, it returns to pending and is recomposed.
CREATE FUNCTION studyx_private.post_sale_lane_reclaim() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE reclaimed integer;
BEGIN
 UPDATE public.post_sale_notifications n SET status='pending', claim_token=NULL, lease_until=NULL, prepared_narrative=NULL,
   available_at=now(), dispatch_attempts=greatest(n.dispatch_attempts-1,0), last_error_code='LANE_JOB_ENDED'
  WHERE n.status='queued' AND n.pilot_quarantined_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_system_jobs s
     WHERE s.kind='post_sale' AND s.ledger_id=n.id AND s.state IN ('pending','leased','held'));
 GET DIAGNOSTICS reclaimed = ROW_COUNT;
 RETURN reclaimed;
END $$;
REVOKE ALL ON FUNCTION studyx_private.post_sale_lane_reclaim() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.post_sale_lane_reclaim() TO orchestrator_role,service_role;
COMMIT;
