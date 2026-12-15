BEGIN;
-- Open operational obligations, read straight from the queues. One row per kind, always present (count 0 = clean).
-- Uses only columns and states that exist today. Windows keep the scan on recent rows.
CREATE OR REPLACE FUNCTION studyx_private.ops_obligations(p_stale_minutes integer DEFAULT 10)
RETURNS TABLE(kind text, open_count integer, oldest_age_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 WITH turn AS (
  SELECT j.state,j.settlement_kind,e.received_at,e.pilot_quarantined_at FROM studyx_private.whatsapp_inbox_jobs j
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
  UNION ALL SELECT 'fulfillment_dead_letter',count(*),min(updated_at) FROM public.fulfillment_jobs
   WHERE status='dead_letter' AND updated_at>clock_timestamp()-interval '7 days'
  UNION ALL SELECT 'payments_checkout_stuck',count(*),min(updated_at) FROM public.payments
   WHERE status='creating_checkout' AND provider_session_id IS NOT NULL
    AND updated_at<clock_timestamp()-interval '5 minutes' AND updated_at>clock_timestamp()-interval '48 hours'
  UNION ALL SELECT 'sends_uncertain',count(*),min(created_at) FROM studyx_private.whatsapp_send_intents
   WHERE phase='uncertain' AND created_at>clock_timestamp()-interval '48 hours')
 SELECT k,n::integer,CASE WHEN n>0 THEN ceil(extract(epoch FROM clock_timestamp()-ts))::integer END FROM rows
$$;
REVOKE ALL ON FUNCTION studyx_private.ops_obligations(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.ops_obligations(integer) TO orchestrator_role,service_role;

-- Cron heartbeat (C-34) and alert dedupe (C-03).
CREATE TABLE IF NOT EXISTS studyx_private.cron_runs (
 name text PRIMARY KEY,
 last_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 run_count bigint NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS studyx_private.ops_alerts_sent (
 alert_key text PRIMARY KEY,
 last_sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 send_count integer NOT NULL DEFAULT 1);
GRANT SELECT,INSERT,UPDATE ON studyx_private.cron_runs,studyx_private.ops_alerts_sent TO orchestrator_role,service_role;
COMMIT;
