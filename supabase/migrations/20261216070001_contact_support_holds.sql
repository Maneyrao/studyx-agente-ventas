BEGIN;
-- A student with an open problem (access, campus, certificate, billing, course change, complaint) is not a sales
-- lead: while a hold is open no payment link, promotion, call offer, commercial follow-up or price check-in is
-- produced or sent for that contact. Post-sale access messages and Emma's normal replies are never blocked.
-- One open hold per contact. Closed by the customer's own words (quoted) or by an operator.
CREATE TABLE public.contact_support_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  kind text NOT NULL CHECK (kind IN ('access','campus','certificate','billing','course_change','complaint')),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  opened_turn_id uuid,
  source_message_id uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  source_quote text CHECK (source_quote IS NULL OR length(source_quote) <= 4096),
  resolved_at timestamptz,
  resolved_by text CHECK (resolved_by IN ('customer','operator')),
  resolved_turn_id uuid,
  resolved_source_message_id uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  resolved_operator_id text,
  resolved_operator_reason text,
  resolved_quote text CHECK (resolved_quote IS NULL OR length(resolved_quote) <= 4096),
  CHECK (status = 'open' OR (resolved_at IS NOT NULL AND resolved_by IS NOT NULL)),
  CHECK (resolved_by IS DISTINCT FROM 'operator' OR (resolved_operator_id IS NOT NULL AND resolved_operator_reason IS NOT NULL AND length(trim(resolved_operator_id))>0 AND length(trim(resolved_operator_reason))>0))
);
CREATE UNIQUE INDEX contact_support_holds_one_open_per_contact ON public.contact_support_holds (contact_id) WHERE status = 'open';
CREATE INDEX contact_support_holds_open_age_idx ON public.contact_support_holds (opened_at) WHERE status = 'open';
ALTER TABLE public.contact_support_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_support_holds FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.contact_support_holds TO service_role, orchestrator_role;
CREATE POLICY contact_support_holds_orchestrator ON public.contact_support_holds
  FOR ALL TO orchestrator_role USING (true) WITH CHECK (true);

-- Adds `support_hold_stale` (a student support hold still open after 3 days) to the obligation view.
-- NOTE: this replaces the whole function; any later redefinition must carry every row below.
-- Previously: post-sale review states, expired ambiguous calls, unconfirmed-send timeouts and stuck transient turn waits
-- to the obligation view. The cron and the readiness report read `kind` generically, so no consumer changes.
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
   WHERE error_code='XENDRA_AMBIGUOUS_EXPIRED' AND completed_at>clock_timestamp()-interval '24 hours'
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
  UNION ALL SELECT 'support_hold_stale',count(*),min(opened_at) FROM public.contact_support_holds
   WHERE status='open' AND opened_at<clock_timestamp()-interval '3 days'
  UNION ALL SELECT 'sends_uncertain',count(*),min(created_at) FROM studyx_private.whatsapp_send_intents
   WHERE phase='uncertain' AND created_at>clock_timestamp()-interval '48 hours')
 SELECT k,n::integer,CASE WHEN n>0 THEN ceil(extract(epoch FROM clock_timestamp()-ts))::integer END FROM rows
$$;
REVOKE ALL ON FUNCTION studyx_private.ops_obligations(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.ops_obligations(integer) TO orchestrator_role,service_role;
COMMIT;
