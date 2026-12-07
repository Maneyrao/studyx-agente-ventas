-- READ ONLY. Supply the three verified identifiers with psql -v. No phone,
-- message body or recipient identifier is returned. No consumer is invoked.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
WITH target AS (
  SELECT workspace_id, waba_id, phone_number_id, owner, revision
  FROM studyx_private.whatsapp_routes
  WHERE workspace_id = :'workspace_id'::uuid
    AND waba_id = :'waba_id' AND phone_number_id = :'phone_number_id'
), threads AS (
  SELECT c.id AS conversation_id, c.contact_id, si.workspace_id, si.sender_id
  FROM public.conversations c
  JOIN studyx_private.whatsapp_scoped_identities si
    ON si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id
  JOIN target t ON t.workspace_id=si.workspace_id AND t.waba_id=si.waba_id AND t.phone_number_id=si.phone_number_id
), work AS (
  SELECT 'course_bonus' AS kind, o.workspace_id, o.contact_id, o.conversation_id,
    f.status::text AS state, f.due_at AS due_at, f.whatsapp_route AS snapshot,
    f.delivered_message_id AS delivery_id, f.lease_until, f.pilot_quarantined_at
  FROM public.course_bonus_followups f JOIN public.promotion_offers o ON o.id=f.offer_id
  UNION ALL SELECT 'chat', f.workspace_id, f.contact_id, f.conversation_id,
    f.state::text, f.scheduled_at, f.whatsapp_route, f.delivery_id, f.lease_until, f.pilot_quarantined_at
  FROM public.agent_a_chat_followups f
  UNION ALL SELECT 'appointment', f.workspace_id, f.contact_id, c.conversation_id,
    f.appointment_state::text, f.scheduled_at, f.whatsapp_route, f.reminder_delivery_id, f.reminder_lease_until, f.pilot_quarantined_at
  FROM public.retell_followup_requests f JOIN public.call_sessions c ON c.id=f.call_id
  UNION ALL SELECT 'post_call', c.workspace_id, c.contact_id, c.conversation_id,
    c.status::text, c.completed_at, c.whatsapp_route, NULL::uuid, c.dispatch_lease_until, c.pilot_quarantined_at
  FROM public.call_sessions c
), facts AS (
  SELECT w.kind, t.workspace_id, r.owner AS current_owner, r.revision AS current_revision,
    coalesce(w.snapshot->>'owner','legacy') AS job_owner, w.snapshot->>'revision' AS job_revision, w.state,
    CASE WHEN w.due_at IS NULL THEN 'unscheduled' WHEN w.due_at<=now() THEN 'due' ELSE 'future' END AS due_bucket,
    coalesce(last_inbound.at>now()-interval '24 hours',false) AS window_open,
    w.lease_until>now() AS lease_active, w.pilot_quarantined_at IS NOT NULL AS quarantined,
    EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents i
      WHERE i.workspace_id=r.workspace_id AND i.waba_id=r.waba_id AND i.phone_number_id=r.phone_number_id
      AND i.contact_id=w.contact_id AND i.phase IN ('sending','uncertain'))
      OR EXISTS(SELECT 1 FROM public.outbound_deliveries d WHERE d.message_id=w.delivery_id
        AND d.physical_send_state='started' AND d.provider_message_id IS NULL) AS send_uncertain
  FROM work w JOIN threads t ON t.conversation_id=w.conversation_id AND t.contact_id=w.contact_id
  CROSS JOIN target r
  -- Only captured customer WhatsApps open this diagnostic window. Absence
  -- means unverified/closed; a voice event must never open a Meta window.
  LEFT JOIN LATERAL (SELECT max(e.occurred_at) AS at FROM studyx_private.whatsapp_webhook_inbox e
    WHERE e.workspace_id=r.workspace_id AND e.business_account_id=r.waba_id
      AND e.phone_number_id=r.phone_number_id AND e.kind='message'
      AND e.payload#>>'{message,from}'=t.sender_id) last_inbound ON true
)
SELECT kind, workspace_id, current_owner, current_revision, job_owner, job_revision, state,
  due_bucket, window_open, coalesce(lease_active,false) AS lease_active, quarantined, send_uncertain, count(*) AS jobs
FROM facts GROUP BY kind, workspace_id, current_owner, current_revision, job_owner, job_revision, state,
  due_bucket, window_open, coalesce(lease_active,false), quarantined, send_uncertain
ORDER BY kind, state, due_bucket;
SELECT e.kind, coalesce(j.state,'not_queued') AS job_state,
  e.pilot_quarantined_at IS NOT NULL AS quarantined, count(*) AS events,
  coalesce(sum(j.attempts),0) AS attempts
FROM studyx_private.whatsapp_webhook_inbox e
LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=e.id
WHERE e.workspace_id=:'workspace_id'::uuid AND e.business_account_id=:'waba_id'
  AND e.phone_number_id=:'phone_number_id'
GROUP BY e.kind, coalesce(j.state,'not_queued'), e.pilot_quarantined_at IS NOT NULL;
ROLLBACK;
