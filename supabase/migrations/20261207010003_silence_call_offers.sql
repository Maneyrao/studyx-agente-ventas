BEGIN;

-- A reminder is an invitation only. Its delivery, never its reservation, opens consent.
CREATE TABLE public.agent_a_silence_offers (
  decision_id uuid PRIMARY KEY REFERENCES public.agent_decisions(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  source_delivery_id uuid NOT NULL REFERENCES public.outbound_deliveries(id) ON DELETE CASCADE,
  lease_token uuid NOT NULL DEFAULT gen_random_uuid(),
  lease_until timestamptz NOT NULL DEFAULT now() + interval '75 seconds',
  route_snapshot jsonb NOT NULL,
  body text,
  delivery_id uuid UNIQUE REFERENCES public.outbound_deliveries(id) ON DELETE CASCADE,
  offered_at timestamptz,
  stopped_at timestamptz
);
ALTER TABLE public.agent_a_silence_offers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_a_silence_offers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.agent_a_silence_offers TO service_role, orchestrator_role;
CREATE POLICY silence_offer_worker ON public.agent_a_silence_offers FOR ALL TO orchestrator_role USING (true) WITH CHECK (true);
CREATE INDEX silence_offer_due_scan ON public.outbound_deliveries(submitted_at)
  WHERE provider IN ('botpress','whatsapp_cloud') AND channel='whatsapp' AND state IN ('submitted','delivered');

-- The latest submitted bubble starts the clock. No other customer turn, outbound
-- or pending work may supersede it, including an inbound that arrived mid-send.
CREATE VIEW public.agent_a_silence_due WITH (security_invoker=true) AS
SELECT a.id AS decision_id, d.id AS source_delivery_id, d.submitted_at, s.workspace_id,
  s.contact_id, s.conversation_id, s.call_offer_count, w.slug, target.bot_phone_number_id,
  target.destination, target.waba_id, target.route_snapshot, o.display_name AS course
FROM public.outbound_deliveries d
JOIN public.messages m ON m.id=d.message_id AND m.direction='outbound'
JOIN public.agent_decisions a ON a.turn_id=m.in_reply_to
JOIN public.messages inbound ON inbound.id=a.turn_id AND inbound.direction='inbound'
  AND inbound.conversation_id=d.conversation_id AND inbound.contact_id=d.contact_id
JOIN public.conversation_sales_context_states_v1 s ON s.conversation_id=d.conversation_id AND s.contact_id=d.contact_id
JOIN public.workspaces w ON w.id=s.workspace_id AND w.status='active'
JOIN public.workspace_contacts member ON member.workspace_id=w.id AND member.contact_id=s.contact_id AND member.lifecycle_status='active'
JOIN public.contacts c ON c.id=s.contact_id AND c.deleted_at IS NULL AND c.lifecycle_status='active' AND c.status='prospecto'
JOIN public.conversations conv ON conv.id=s.conversation_id AND conv.contact_id=c.id AND conv.status='open' AND conv.channel='whatsapp'
JOIN public.channel_threads th ON th.id=conv.channel_thread_id AND th.contact_id=c.id AND th.unusable_at IS NULL
-- Direct sends are anchored to the acknowledged attempt, even on a thread
-- inherited from Botpress. A later change of owner invalidates that attempt.
JOIN LATERAL (
  SELECT b.bot_phone_number_id, th.metadata->>'botpress_conversation_id' AS destination,
    NULL::text AS waba_id, studyx_private.followup_route_snapshot(conv.id) AS route_snapshot
  FROM public.channel_account_thread_bindings b
  WHERE d.provider='botpress' AND th.provider='botpress' AND b.canonical_thread_id=th.id
    AND b.contact_id=c.id AND b.workspace_id=w.id AND b.integration_id=th.integration_id
    AND NULLIF(th.metadata->>'botpress_conversation_id','') IS NOT NULL
    AND studyx_private.followup_route_snapshot(conv.id)->>'owner' IN ('legacy','botpress')
  UNION ALL
  SELECT si.phone_number_id,si.sender_id,si.waba_id,jsonb_build_object('owner','meta','revision',r.revision)
  FROM studyx_private.whatsapp_scoped_identities si
  JOIN studyx_private.whatsapp_routes r USING(workspace_id,waba_id,phone_number_id)
  JOIN studyx_private.whatsapp_direct_attempts att ON att.outbound_id=m.id AND att.workspace_id=si.workspace_id
    AND att.waba_id=si.waba_id AND att.phone_number_id=si.phone_number_id AND att.revision=r.revision
    AND att.provider_message_id=d.provider_message_id AND att.accepted_at IS NOT NULL AND att.failed_at IS NULL
    AND ltrim(att.destination,'+')=si.sender_id
  JOIN LATERAL (
    SELECT i.occurred_at,i.received_at FROM studyx_private.whatsapp_webhook_inbox i
    WHERE i.workspace_id=si.workspace_id AND i.business_account_id=si.waba_id AND i.phone_number_id=si.phone_number_id
      AND i.kind='message' AND i.payload#>>'{message,from}'=si.sender_id
      AND i.direct_batch_id=inbound.batch_id AND i.pilot_eligible_at IS NOT NULL AND i.pilot_quarantined_at IS NULL
    ORDER BY i.occurred_at DESC,i.received_at DESC LIMIT 1
  ) src ON src.occurred_at > now()-interval '24 hours'+interval '2 minutes' AND src.occurred_at<=now()
  WHERE d.provider='whatsapp_cloud' AND r.owner='meta' AND si.canonical_thread_id=th.id
    AND si.workspace_id=w.id AND si.contact_id=c.id AND ltrim(c.phone,'+')=si.sender_id
    AND d.integration_id=si.waba_id||':'||si.phone_number_id AND ltrim(d.destination,'+')=si.sender_id
    AND NOT EXISTS (
      SELECT 1 FROM studyx_private.whatsapp_webhook_inbox newer
      WHERE newer.workspace_id=si.workspace_id AND newer.business_account_id=si.waba_id
        AND newer.phone_number_id=si.phone_number_id AND newer.kind='message'
        AND newer.payload#>>'{message,from}'=si.sender_id AND newer.direct_batch_id IS DISTINCT FROM inbound.batch_id
        AND (newer.occurred_at,newer.received_at)>(src.occurred_at,src.received_at))
) target ON true
JOIN public.contact_channel_permissions p ON p.contact_id=c.id AND p.channel='whatsapp'
LEFT JOIN public.offerings o ON o.workspace_id=w.id AND o.code=s.selected_offering_code AND o.status='active'
WHERE d.channel='whatsapp' AND d.state IN ('submitted','delivered')
  AND d.submitted_at <= now()-interval '15 minutes' AND d.submitted_at > now()-interval '30 minutes'
  AND a.next_state='waiting_user' AND a.intent IN ('social','commercial')
  AND a.response_type IN ('social_reply','commercial_reply','clarification','call_offer')
  AND p.reply_window_expires_at > now()+interval '2 minutes'
  AND NOT EXISTS (SELECT 1 FROM public.contact_channel_permissions x WHERE x.contact_id=c.id AND x.consent_status='revoked')
  AND s.stage IN ('exploring','qualified','course_selected') AND s.selected_payment_plan IS NULL
  AND s.call_preference='unknown' AND s.call_offer_count<2 AND s.call_offer_status IN ('not_offered','offered')
  AND s.awaiting_reply IN ('none','course_choice','area_choice','call_or_chat')
  AND s.payment_reported_at IS NULL AND s.human_review_requested_at IS NULL
  AND s.payment_link_request->>'status' IS DISTINCT FROM 'pending'
  AND NOT EXISTS (SELECT 1 FROM public.payments pay WHERE pay.workspace_id=w.id AND pay.contact_id=c.id
    AND pay.status IN ('reserved','creating_checkout','creation_ambiguous','pending','paid'))
  AND NOT EXISTS (SELECT 1 FROM public.call_sessions cs WHERE cs.contact_id=c.id AND
    (cs.status IN ('requested','dispatching','provider_accepted','dispatch_ambiguous','in_progress') OR cs.requested_at>=inbound.created_at))
  AND NOT EXISTS (SELECT 1 FROM public.agent_a_chat_followups f WHERE f.contact_id=c.id AND f.state='scheduled')
  AND NOT EXISTS (SELECT 1 FROM public.retell_followup_requests r WHERE r.contact_id=c.id AND r.appointment_state='planned')
  AND NOT EXISTS (SELECT 1 FROM public.inbound_batches b WHERE b.contact_id=c.id AND b.state IN ('waiting','claimed'))
  AND NOT EXISTS (SELECT 1 FROM public.messages x LEFT JOIN public.outbound_deliveries dx ON dx.message_id=x.id
    WHERE x.contact_id=c.id AND x.id<>m.id AND (
      (x.direction='inbound' AND x.id<>inbound.id AND (x.batch_id IS NULL OR x.batch_id IS DISTINCT FROM inbound.batch_id)
        AND (x.created_at>inbound.created_at OR (x.conversation_id=conv.id AND x.conversation_seq>inbound.conversation_seq)))
      OR (x.direction='outbound' AND dx.idempotency_key IS DISTINCT FROM 'silence-call:'||a.id::text
        AND ((dx.submitted_at IS NULL AND x.created_at>d.submitted_at) OR (dx.submitted_at,dx.id)>(d.submitted_at,d.id)
          OR (x.in_reply_to=a.turn_id AND dx.state IN ('pending','leased','failed_retryable'))))
    ));
GRANT SELECT ON public.agent_a_silence_due TO orchestrator_role, service_role;

-- The normal turn and the timer contend on the same sales row. Only a
-- confirmed delivery consumes the slot. An unresolved provider submission keeps its slot until reconciliation.
ALTER TABLE public.conversation_sales_context_states_v1
  ADD COLUMN silence_offer_reservation uuid,
  ADD COLUMN silence_offer_until timestamptz;
CREATE FUNCTION public.guard_silence_slot() RETURNS trigger LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.silence_offer_until>clock_timestamp() AND NEW.silence_offer_reservation IS NOT NULL
      AND NEW.call_offer_count>OLD.call_offer_count AND NEW.call_offer_count>=2 THEN
    RAISE EXCEPTION 'CALL_OFFER_SLOT_RESERVED' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_silence_slot BEFORE UPDATE OF call_offer_count ON public.conversation_sales_context_states_v1
  FOR EACH ROW WHEN (OLD.silence_offer_reservation IS NOT NULL) EXECUTE FUNCTION public.guard_silence_slot();

-- The managed channel settles its delivery and records the invitation in
-- the same transaction. A retry, failed send or read receipt cannot spend a slot.
CREATE FUNCTION public.record_silence_call_offer() RETURNS trigger LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
DECLARE reminder agent_a_silence_offers%ROWTYPE;
BEGIN
  UPDATE agent_a_silence_offers f SET delivery_id=NEW.id, offered_at=NEW.submitted_at
  WHERE NEW.idempotency_key='silence-call:'||f.decision_id::text
    AND f.contact_id=NEW.contact_id AND f.conversation_id=NEW.conversation_id
    AND f.delivery_id IS NULL AND f.body IS NOT NULL AND NEW.provider_message_id IS NOT NULL
    AND (f.route_snapshot->>'owner'='meta')=(NEW.provider='whatsapp_cloud')
  RETURNING * INTO reminder;
  IF NOT FOUND THEN RETURN NEW; END IF;
  WITH changed AS (
    UPDATE conversation_sales_context_states_v1 s SET
      silence_offer_reservation=NULL, silence_offer_until=NULL,
      call_offer_count=s.call_offer_count+1,
      call_offer_status=CASE WHEN s.call_offer_status IN ('not_offered','offered') AND s.call_preference='unknown'
        THEN 'offered' ELSE s.call_offer_status END,
      awaiting_reply=CASE WHEN s.call_preference='unknown' AND s.call_offer_status IN ('not_offered','offered')
        AND s.awaiting_reply IN ('none','course_choice','area_choice','call_or_chat') THEN 'call_or_chat' ELSE s.awaiting_reply END,
      version=s.version+1, updated_at=now()
    WHERE s.workspace_id=reminder.workspace_id AND s.conversation_id=reminder.conversation_id AND s.contact_id=reminder.contact_id AND s.silence_offer_reservation=reminder.decision_id
    RETURNING s.*
  )
  INSERT INTO conversation_sales_context_state_events_v1
    (workspace_id,conversation_id,contact_id,state_version,source_turn_id,selected_offering_code,selected_payment_plan,
     stage,call_preference,call_offer_status,call_offer_count,awaiting_reply,payment_reported_at,human_review_requested_at,consecutive_technical_fallbacks)
  SELECT workspace_id,conversation_id,contact_id,version,NULL,selected_offering_code,selected_payment_plan,
    stage,call_preference,call_offer_status,call_offer_count,awaiting_reply,payment_reported_at,human_review_requested_at,consecutive_technical_fallbacks
  FROM changed;
  RETURN NEW;
END $$;
CREATE TRIGGER record_silence_call_offer AFTER UPDATE OF state ON public.outbound_deliveries
  FOR EACH ROW WHEN (NEW.idempotency_key LIKE 'silence-call:%' AND NEW.provider IN ('botpress','whatsapp_cloud') AND NEW.channel='whatsapp'
    AND NEW.state IN ('submitted','delivered') AND NEW.submitted_at IS NOT NULL)
  EXECUTE FUNCTION public.record_silence_call_offer();

-- Keep the original decision immutable. Its id anchors the FK for the reminder.
CREATE VIEW public.agent_a_voice_offers WITH (security_invoker=true) AS
  SELECT id,turn_id,created_at FROM public.agent_decisions WHERE response_type='call_offer'
  UNION ALL
  SELECT a.id,a.turn_id,f.offered_at FROM public.agent_a_silence_offers f
  JOIN public.agent_decisions a ON a.id=f.decision_id
  JOIN public.outbound_deliveries d ON d.id=f.delivery_id AND d.state IN ('submitted','delivered')
  WHERE f.offered_at IS NOT NULL;
GRANT SELECT ON public.agent_a_voice_offers TO orchestrator_role, service_role;
COMMIT;
