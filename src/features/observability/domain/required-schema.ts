/**
 * Static schema gate (C-04): objects the running code calls that a missed migration would leave absent.
 * Checked in readiness with to_regprocedure/to_regclass. Add an entry when code starts depending on a new object.
 */
export const REQUIRED_SCHEMA_FUNCTIONS = [
  'studyx_private.whatsapp_capture_fence(uuid,text,text,boolean)',
  'studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text)',
  'studyx_private.whatsapp_public_quarantine(uuid,text,text)',
  'studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text,text,integer)',
  'studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text,boolean,integer)',
  'studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text,boolean,integer)',
  'studyx_private.whatsapp_system_settle(uuid,uuid,text,text,text,timestamp with time zone)',
  'studyx_private.whatsapp_system_job_stats(uuid,text,text)',
  'studyx_private.whatsapp_uncertain_send_count(uuid,text,text)',
  'studyx_private.whatsapp_timeout_uncertain_sends(uuid,text,text)',
  'studyx_private.whatsapp_release_quarantine(text,timestamp with time zone,timestamp with time zone,boolean,boolean)',
  'studyx_private.ops_obligations(integer)',
  'studyx_private.post_sale_reconcile_ambiguous(interval)',
  'public.payment_requires_reconciliation_v1(uuid)',
] as const;
export const REQUIRED_SCHEMA_TABLES = [
  'studyx_private.whatsapp_system_jobs',
  'studyx_private.whatsapp_send_intents',
  'studyx_private.cron_runs',
  'studyx_private.ops_alerts_sent',
] as const;
