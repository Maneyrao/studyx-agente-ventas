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
  'studyx_private.whatsapp_inbox_settle_result(uuid,uuid,boolean,integer,boolean,uuid,text,text)',
  'studyx_private.whatsapp_direct_claim_owner_alive(text)',
  'studyx_private.turn_attempt_diagnostics_purge(integer,integer)',
  'public.claim_inbound_batch_v2(uuid,text,integer)',
  'studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)',
  'studyx_private.whatsapp_abandon_stale_uncertain(uuid,text,text,uuid)',
  'studyx_private.whatsapp_uncertain_send_count(uuid,text,text)',
  'studyx_private.whatsapp_timeout_uncertain_sends(uuid,text,text)',
  'studyx_private.whatsapp_release_quarantine(text,timestamp with time zone,timestamp with time zone,boolean,boolean)',
  'studyx_private.ops_obligations(integer)',
  'studyx_private.post_sale_reconcile_ambiguous(interval)',
  'public.payment_requires_reconciliation_v1(uuid)',
] as const;
export const REQUIRED_SCHEMA_TABLES = [
  'public.contact_support_holds',
  'studyx_private.turn_attempt_diagnostics',
  'public.zelle_payment_claims',
  'public.zelle_confirmation_tokens',
  'studyx_private.whatsapp_system_jobs',
  'studyx_private.whatsapp_send_intents',
  'studyx_private.cron_runs',
  'studyx_private.ops_alerts_sent',
  'studyx_private.payment_projection_sweep_attempts',
] as const;
/** Columns added by migrations whose functions would still "exist" without them (C-04). */
export const REQUIRED_SCHEMA_COLUMNS = [
  { table: 'public.contact_support_holds', column: 'resolved_operator_reason', migration: '20261216070001' },
  { table: 'public.zelle_payment_claims', column: 'notify_payload', migration: '20261216090002' },
  { table: 'public.zelle_payment_claims', column: 'telegram_state', migration: '20261216090002' },
  { table: 'studyx_private.whatsapp_webhook_inbox', column: 'job_enqueued_at', migration: '20261215030001' },
] as const;
/** Indexes the claim depends on for its cost; an INVALID index (failed CONCURRENTLY build) counts as missing. */
export const REQUIRED_SCHEMA_INDEXES = [
  { name: 'studyx_private.whatsapp_inbox_direct_batch_id', migration: '20261216080004' },
  { name: 'studyx_private.whatsapp_inbox_unjobbed', migration: '20261215030001' },
  { name: 'studyx_private.whatsapp_inbox_unjobbed_public', migration: '20261215050002' },
] as const;
/**
 * Functions redefined in place (same signature) by a later migration: existence proves nothing, so the stored
 * definition must contain a token only the new version has.
 */
export const REQUIRED_FUNCTION_MARKERS = [
  { signature: 'public.agent_intervention_inbound_v1(uuid)', marker: 'm.created_at AS at, m.conversation_seq AS seq', migration: '20261217030001' },
  { signature: 'public.schedule_inbound_batch_recovery(uuid,uuid,text,text)', marker: 'ORDER BY current.created_at DESC, current.conversation_seq DESC', migration: '20261217030001' },
  { signature: 'public.validate_payment_checkout_revision()', marker: 'r.registration_name IS DISTINCT FROM p.registration_name', migration: '20261216110001' },
  { signature: 'studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text)', marker: 'e.public_capture OR e.pilot_eligible_at', migration: '20261216080005' },
  { signature: 'studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text)', marker: 'job_enqueued_at', migration: '20261216080005' },
  { signature: 'studyx_private.ops_obligations(integer)', marker: 'support_hold_stale', migration: '20261216100001' },
  { signature: 'studyx_private.ops_obligations(integer)', marker: 'zelle_notifications_needs_review', migration: '20261216100001' },
  { signature: 'studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text)', marker: "j.state IN ('pending','leased')", migration: '20261216080005' },
  { signature: 'studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text,text,integer)', marker: 'job_enqueued_at', migration: '20261215030001' },
  { signature: 'studyx_private.whatsapp_inbox_settle_result(uuid,uuid,boolean,integer,boolean,uuid,text,text)', marker: 'WHATSAPP_JOB_DEADLINE', migration: '20261215030002' },
  { signature: 'studyx_private.whatsapp_abandon_stale_uncertain(uuid,text,text,uuid)', marker: "last_reason_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'", migration: '20261215030002' },
  { signature: 'studyx_private.whatsapp_public_quarantine(uuid,text,text)', marker: 'job_enqueued_at', migration: '20261215050002' },
  { signature: 'studyx_private.whatsapp_release_quarantine(text,timestamp with time zone,timestamp with time zone,boolean,boolean)', marker: 'fulfillment_jobs', migration: '20261216080001' },
  { signature: 'studyx_private.ops_obligations(integer)', marker: 'effects_quarantined', migration: '20261216080001' },
] as const;
