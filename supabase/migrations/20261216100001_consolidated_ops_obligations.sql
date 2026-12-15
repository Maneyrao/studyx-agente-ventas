-- Final cumulative obligations: retain every package 1-2, support and manual-payment signal.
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
  UNION ALL SELECT 'support_hold_stale',count(*),min(opened_at) FROM public.contact_support_holds
   WHERE status='open' AND opened_at<clock_timestamp()-interval '3 days'
  UNION ALL SELECT 'zelle_notifications_needs_review',count(*),min(reported_at) FROM public.zelle_payment_claims
   WHERE status='customer_reported' AND notified_at IS NULL AND (notify_attempts>=8
     OR first_notify_attempt_at<clock_timestamp()-interval '23 hours'
     OR reported_at<clock_timestamp()-make_interval(mins=>p_stale_minutes))
  UNION ALL SELECT 'zelle_telegram_uncertain',count(*),min(telegram_started_at) FROM public.zelle_payment_claims
   WHERE telegram_state='uncertain' OR (telegram_state='submitting' AND telegram_started_at<clock_timestamp()-interval '2 minutes')
  UNION ALL SELECT 'zelle_reconciliation',count(*),min(reconciliation_required_at) FROM public.zelle_payment_claims
   WHERE reconciliation_required_at IS NOT NULL
  UNION ALL SELECT 'sends_uncertain',count(*),min(created_at) FROM studyx_private.whatsapp_send_intents
   WHERE phase='uncertain' AND created_at>clock_timestamp()-interval '48 hours')
 SELECT k,n::integer,CASE WHEN n>0 THEN ceil(extract(epoch FROM clock_timestamp()-ts))::integer END FROM rows
$$;
REVOKE ALL ON FUNCTION studyx_private.ops_obligations(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.ops_obligations(integer) TO orchestrator_role,service_role;

COMMIT;
