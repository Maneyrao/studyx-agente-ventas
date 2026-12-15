-- C-02: only unprocessed captures are policy candidates. A running lease is
-- never revoked; its worker still owns the effects. Preserve completed history.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_quarantine(w uuid,a text,p text,participant text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_webhook_inbox e
 SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_PARTICIPANT_DENIED'
 WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.job_enqueued_at IS NULL AND e.pilot_quarantined_at IS NULL
 AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=e.id
   AND j.state='leased' AND j.lease_until>clock_timestamp())
 AND (e.pilot_eligible_at IS NULL OR participant IS NULL OR participant !~ '^[1-9][0-9]{7,14}$'
   OR e.payload#>>'{message,from}' IS DISTINCT FROM participant);
 UPDATE studyx_private.whatsapp_webhook_inbox e
 SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_PARTICIPANT_DENIED'
 FROM studyx_private.whatsapp_inbox_jobs j
 WHERE j.capture_id=e.id AND (j.state='pending' OR (j.state='leased' AND j.lease_until<=clock_timestamp()))
 AND e.received_at>clock_timestamp()-interval '24 hours'
 AND e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.pilot_quarantined_at IS NULL
 AND (e.pilot_eligible_at IS NULL OR participant IS NULL OR participant !~ '^[1-9][0-9]{7,14}$'
   OR e.payload#>>'{message,from}' IS DISTINCT FROM participant);
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='held',lease_until=NULL,token=NULL
 FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=j.capture_id AND e.workspace_id=w
 AND e.business_account_id=a AND e.phone_number_id=p AND e.pilot_quarantined_at IS NOT NULL
 AND (j.state='pending' OR (j.state='leased' AND j.lease_until<=clock_timestamp()));
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text) FROM PUBLIC,anon,authenticated,orchestrator_role;
COMMIT;
