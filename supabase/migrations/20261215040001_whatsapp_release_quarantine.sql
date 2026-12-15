BEGIN;
-- Audited, reversible release of captures quarantined by reason (C-01).
-- Dry run by default. Only inbound message captures younger than 24 h; only the capture row and its held turn job are touched.
-- Post-sale, fulfillment and every other effect stay out of scope on purpose.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_release_quarantine(
  p_reason text, p_from timestamptz, p_to timestamptz, p_dry_run boolean DEFAULT true, p_as_public boolean DEFAULT false)
RETURNS TABLE(captures integer, jobs integer, applied boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE ids uuid[]; job_count integer;
BEGIN
 IF p_reason IS NULL OR btrim(p_reason)='' OR p_from IS NULL OR p_to IS NULL OR p_from>=p_to THEN
  RAISE EXCEPTION 'RELEASE_QUARANTINE_INVALID_ARGUMENTS';
 END IF;
 SELECT coalesce(array_agg(c.id),ARRAY[]::uuid[]) INTO ids FROM (
  SELECT e.id FROM studyx_private.whatsapp_webhook_inbox e
  WHERE e.kind='message' AND e.pilot_quarantined_at IS NOT NULL AND e.pilot_quarantine_reason=p_reason
   AND e.received_at>=p_from AND e.received_at<p_to AND e.received_at>clock_timestamp()-interval '24 hours'
  ORDER BY e.id FOR UPDATE) c;
 SELECT count(*)::integer INTO job_count FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=ANY(ids) AND j.state='held';
 IF NOT p_dry_run AND cardinality(ids)>0 THEN
  UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL,
   pilot_eligible_at=clock_timestamp(),public_capture=e.public_capture OR p_as_public WHERE e.id=ANY(ids);
  UPDATE studyx_private.whatsapp_inbox_jobs j SET state='pending',next_attempt_at=clock_timestamp(),lease_until=NULL,token=NULL,settlement_kind=NULL,settled_at=NULL
   WHERE j.capture_id=ANY(ids) AND j.state='held';
  PERFORM public.write_audit_log('ops','whatsapp.quarantine_released','whatsapp_webhook_inbox',NULL,
   jsonb_build_object('reason',p_reason,'from',p_from,'to',p_to,'captures',cardinality(ids),'jobs',job_count,'as_public',p_as_public));
 END IF;
 RETURN QUERY SELECT cardinality(ids),job_count,(NOT p_dry_run AND cardinality(ids)>0);
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_release_quarantine(text,timestamptz,timestamptz,boolean,boolean) FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_release_quarantine(text,timestamptz,timestamptz,boolean,boolean) TO service_role;
COMMIT;
