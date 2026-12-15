BEGIN;
-- v3 (C-14, C-01): `calls_xendra_expired` also counts calls closed for lack of events (AMBIGUOUS_NO_EVENTS_EXPIRED), and
-- `effects_quarantined` counts paid-sale effects (payment, enrollment/alta job, post-sale notice) held by the pilot policy:
-- each one is a customer who paid and is waiting on a person. Same consumers, no change needed.
CREATE OR REPLACE FUNCTION studyx_private.ops_obligations(p_stale_minutes integer DEFAULT 10)
RETURNS TABLE(kind text, open_count integer, oldest_age_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 WITH turn AS (
  SELECT j.state,j.settlement_kind,j.last_reason_code,e.received_at,e.pilot_quarantined_at FROM studyx_private.whatsapp_inbox_jobs j
  JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
  WHERE e.kind='message' AND e.received_at>clock_timestamp()-interval '24 hours'),
 rows AS (
  SELECT 'turn_jobs_stale' k,count(*) n,min(received_at) ts FROM turn
   WHERE state IN ('pending','leased') AND pilot_quarantined_at IS NULL AND received_at<clock_timestamp()-make_interval(mins=>p_stale_minutes)
  UNION ALL SELECT 'turn_jobs_dead',count(*),min(received_at) FROM turn WHERE state='dead'
  UNION ALL SELECT 'turn_jobs_held',count(*),min(received_at) FROM turn WHERE state='held' AND settlement_kind IN ('held','failed_final')
  UNION ALL SELECT 'captures_quarantined',count(*),min(received_at) FROM studyx_private.whatsapp_webhook_inbox
   WHERE kind='message' AND pilot_quarantine_reason IN ('CONFIG_INVALID','PUBLIC_CAPTURE_DENIED') AND received_at>clock_timestamp()-interval '24 hours'
  UNION ALL SELECT 'system_jobs_dead_or_held',count(*),min(enqueued_at) FROM studyx_private.whatsapp_system_jobs
   WHERE state IN ('dead','held') AND coalesce(settled_at,enqueued_at)>clock_timestamp()-interval '24 hours'
  UNION ALL SELECT 'post_sale_ambiguous',count(*),min(created_at) FROM public.post_sale_notifications
   WHERE status='ambiguous' AND created_at>clock_timestamp()-interval '7 days'
  UNION ALL SELECT 'post_sale_needs_review',count(*),min(created_at) FROM public.post_sale_notifications
   WHERE status='needs_review' AND created_at>clock_timestamp()-interval '7 days'
  UNION ALL SELECT 'post_sale_needs_template',count(*),min(created_at) FROM public.post_sale_notifications
   WHERE status='needs_template' AND created_at>clock_timestamp()-interval '7 days'
  UNION ALL SELECT 'calls_xendra_expired',count(*),min(completed_at) FROM public.call_sessions
   WHERE error_code IN ('XENDRA_AMBIGUOUS_EXPIRED','AMBIGUOUS_NO_EVENTS_EXPIRED') AND completed_at>clock_timestamp()-interval '24 hours'
  UNION ALL SELECT 'turn_send_timeout',count(*),min(received_at) FROM turn WHERE last_reason_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'
  UNION ALL SELECT 'turn_transient_waiting',count(*),min(received_at) FROM turn
   WHERE state IN ('pending','leased') AND pilot_quarantined_at IS NULL
    AND last_reason_code IN ('ORCHESTRATOR_DATABASE_UNAVAILABLE','WHATSAPP_JOB_DEADLINE')
    AND received_at<clock_timestamp()-make_interval(mins=>p_stale_minutes)
  UNION ALL SELECT 'fulfillment_dead_letter',count(*),min(updated_at) FROM public.fulfillment_jobs
   WHERE status='dead_letter' AND updated_at>clock_timestamp()-interval '7 days'
  UNION ALL SELECT 'payments_checkout_stuck',count(*),min(updated_at) FROM public.payments
   WHERE status='creating_checkout' AND provider_session_id IS NOT NULL
    AND updated_at<clock_timestamp()-interval '5 minutes' AND updated_at>clock_timestamp()-interval '48 hours'
  UNION ALL SELECT 'effects_quarantined',count(*),min(held_at) FROM (
   SELECT pilot_quarantined_at held_at FROM public.fulfillment_jobs WHERE pilot_quarantined_at IS NOT NULL
    AND pilot_quarantine_reason IN ('PILOT_SCOPE_DENIED','CONFIG_INVALID') AND pilot_quarantined_at>clock_timestamp()-interval '7 days'
   UNION ALL SELECT pilot_quarantined_at FROM public.post_sale_notifications WHERE pilot_quarantined_at IS NOT NULL
    AND pilot_quarantine_reason IN ('PILOT_SCOPE_DENIED','CONFIG_INVALID') AND pilot_quarantined_at>clock_timestamp()-interval '7 days') q
  UNION ALL SELECT 'sends_uncertain',count(*),min(created_at) FROM studyx_private.whatsapp_send_intents
   WHERE phase='uncertain' AND created_at>clock_timestamp()-interval '48 hours')
 SELECT k,n::integer,CASE WHEN n>0 THEN ceil(extract(epoch FROM clock_timestamp()-ts))::integer END FROM rows
$$;
REVOKE ALL ON FUNCTION studyx_private.ops_obligations(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.ops_obligations(integer) TO orchestrator_role,service_role;

-- C-01: the audited release also frees paid-sale effects (payment, alta job, post-sale notice) held with the given reason.
-- Same dry-run default and signature; one more output column. Effects have no 24 h limit: an access notice stays valid.
-- Captures keep their 24 h limit. The reason is explicit, so PILOT_SCOPE_DENIED is released only when an operator names it.
DROP FUNCTION IF EXISTS studyx_private.whatsapp_release_quarantine(text,timestamptz,timestamptz,boolean,boolean);
CREATE FUNCTION studyx_private.whatsapp_release_quarantine(
  p_reason text, p_from timestamptz, p_to timestamptz, p_dry_run boolean DEFAULT true, p_as_public boolean DEFAULT false)
RETURNS TABLE(captures integer, jobs integer, applied boolean, effects integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE ids uuid[]; job_count integer; pay_ids uuid[]; ful_ids uuid[]; post_ids uuid[]; effect_count integer;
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
 SELECT coalesce(array_agg(x.id),ARRAY[]::uuid[]) INTO pay_ids FROM (SELECT p.id FROM public.payments p
  WHERE p.pilot_quarantined_at>=p_from AND p.pilot_quarantined_at<p_to AND p.pilot_quarantine_reason=p_reason ORDER BY p.id FOR UPDATE) x;
 SELECT coalesce(array_agg(x.id),ARRAY[]::uuid[]) INTO ful_ids FROM (SELECT f.id FROM public.fulfillment_jobs f
  WHERE f.pilot_quarantined_at>=p_from AND f.pilot_quarantined_at<p_to AND f.pilot_quarantine_reason=p_reason ORDER BY f.id FOR UPDATE) x;
 SELECT coalesce(array_agg(x.id),ARRAY[]::uuid[]) INTO post_ids FROM (SELECT n.id FROM public.post_sale_notifications n
  WHERE n.pilot_quarantined_at>=p_from AND n.pilot_quarantined_at<p_to AND n.pilot_quarantine_reason=p_reason ORDER BY n.id FOR UPDATE) x;
 effect_count:=cardinality(pay_ids)+cardinality(ful_ids)+cardinality(post_ids);
 IF NOT p_dry_run AND (cardinality(ids)>0 OR effect_count>0) THEN
  UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL,
   pilot_eligible_at=clock_timestamp(),public_capture=e.public_capture OR p_as_public WHERE e.id=ANY(ids);
  UPDATE studyx_private.whatsapp_inbox_jobs j SET state='pending',next_attempt_at=clock_timestamp(),lease_until=NULL,token=NULL,settlement_kind=NULL,settled_at=NULL
   WHERE j.capture_id=ANY(ids) AND j.state='held';
  UPDATE public.payments SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL WHERE id=ANY(pay_ids);
  UPDATE public.fulfillment_jobs SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL WHERE id=ANY(ful_ids);
  UPDATE public.post_sale_notifications SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL WHERE id=ANY(post_ids);
  PERFORM public.write_audit_log('ops','whatsapp.quarantine_released','whatsapp_webhook_inbox',NULL,
   jsonb_build_object('reason',p_reason,'from',p_from,'to',p_to,'captures',cardinality(ids),'jobs',job_count,'as_public',p_as_public,
    'payments',cardinality(pay_ids),'fulfillment_jobs',cardinality(ful_ids),'post_sale_notifications',cardinality(post_ids)));
 END IF;
 RETURN QUERY SELECT cardinality(ids),job_count,(NOT p_dry_run AND (cardinality(ids)>0 OR effect_count>0)),effect_count;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_release_quarantine(text,timestamptz,timestamptz,boolean,boolean) FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_release_quarantine(text,timestamptz,timestamptz,boolean,boolean) TO service_role;
COMMIT;
