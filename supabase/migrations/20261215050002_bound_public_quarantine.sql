-- The public-line quarantine ran on every claim and rescanned the whole capture history of the line (seq scan, ~40 ms at 50k rows).
-- It now looks only at what can still be processed: captures that have no job yet (partial index) and captures whose job is
-- still pending/leased and was received in the last 24 h (jobs_due partial index, primary-key join). Completed history is not
-- re-labelled: nothing would process it anyway. A policy change keeps applying to every capture that has not been processed.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS whatsapp_inbox_unjobbed_public ON studyx_private.whatsapp_webhook_inbox (workspace_id,business_account_id,phone_number_id)
 WHERE job_enqueued_at IS NULL AND pilot_quarantined_at IS NULL AND kind='message';

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_quarantine(w uuid,a text,p text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PUBLIC_CAPTURE_DENIED'
 WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.job_enqueued_at IS NULL AND e.pilot_quarantined_at IS NULL
 AND (NOT e.public_capture OR e.pilot_eligible_at IS NULL OR NOT coalesce(e.payload#>>'{message,from}' ~ '^[1-9][0-9]{7,14}$',false));
 UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PUBLIC_CAPTURE_DENIED'
 FROM studyx_private.whatsapp_inbox_jobs j
 WHERE j.capture_id=e.id AND j.state IN ('pending','leased') AND e.received_at>clock_timestamp()-interval '24 hours'
 AND e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message' AND e.pilot_quarantined_at IS NULL
 AND (NOT e.public_capture OR e.pilot_eligible_at IS NULL OR NOT coalesce(e.payload#>>'{message,from}' ~ '^[1-9][0-9]{7,14}$',false));
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='held',lease_until=NULL,token=NULL
 FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=j.capture_id AND e.workspace_id=w AND e.business_account_id=a
 AND e.phone_number_id=p AND e.pilot_quarantined_at IS NOT NULL AND j.state IN ('pending','leased');
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_public_quarantine(uuid,text,text) FROM PUBLIC,anon,authenticated,orchestrator_role;
COMMIT;
