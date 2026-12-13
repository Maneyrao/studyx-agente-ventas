-- Existing sales use their conversation id as the initial cycle. New and
-- restarted sales get a fresh id, so a late receipt can't reach a later sale.
ALTER TABLE public.conversation_sales_context_states_v1 ADD COLUMN call_offer_cycle_id uuid;
ALTER TABLE public.conversation_sales_context_states_v1 ALTER COLUMN call_offer_cycle_id SET DEFAULT gen_random_uuid();
ALTER TABLE public.outbound_deliveries
  ADD COLUMN call_offer_cycle_id uuid,
  ADD COLUMN call_offer_expects_reply boolean,
  ADD COLUMN call_offer_counted_at timestamptz;

-- Meta acceptance of the exact invitation part consumes one slot. The
-- delivery row is the idempotency record across submitted, read and retries.
CREATE FUNCTION public.record_direct_call_invitation() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
BEGIN
  WITH changed AS (
    UPDATE public.conversation_sales_context_states_v1 s
       SET call_offer_count=least(s.call_offer_count+1,2),
           call_offer_status=CASE WHEN s.source_turn_id=m.in_reply_to
             AND s.call_preference='unknown' AND s.call_offer_status IN ('not_offered','offered')
             THEN 'offered' ELSE s.call_offer_status END,
           awaiting_reply=CASE WHEN s.source_turn_id=m.in_reply_to AND NEW.call_offer_expects_reply
             AND s.call_preference='unknown' AND s.call_offer_status IN ('not_offered','offered')
             THEN 'call_or_chat' ELSE s.awaiting_reply END,
           version=s.version+1,updated_at=clock_timestamp()
      FROM public.messages m
     WHERE m.id=NEW.message_id AND m.direction='outbound' AND m.conversation_id=s.conversation_id
       AND m.contact_id=s.contact_id AND s.conversation_id=NEW.conversation_id AND s.contact_id=NEW.contact_id
       AND coalesce(s.call_offer_cycle_id,s.conversation_id)=NEW.call_offer_cycle_id
    RETURNING s.*
  )
  INSERT INTO public.conversation_sales_context_state_events_v1
    (workspace_id,conversation_id,contact_id,state_version,source_turn_id,selected_offering_code,selected_payment_plan,
     stage,call_preference,call_offer_status,call_offer_count,awaiting_reply,payment_reported_at,human_review_requested_at,consecutive_technical_fallbacks)
  SELECT workspace_id,conversation_id,contact_id,version,NULL,selected_offering_code,selected_payment_plan,
     stage,call_preference,call_offer_status,call_offer_count,awaiting_reply,payment_reported_at,human_review_requested_at,consecutive_technical_fallbacks
    FROM changed;
  NEW.call_offer_counted_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER record_direct_call_invitation BEFORE UPDATE OF state ON public.outbound_deliveries
  FOR EACH ROW WHEN (NEW.call_offer_cycle_id IS NOT NULL AND OLD.call_offer_counted_at IS NULL
    AND NEW.channel='whatsapp' AND NEW.provider='whatsapp_cloud' AND NEW.provider_message_id IS NOT NULL
    AND NEW.state IN ('submitted','delivered'))
  EXECUTE FUNCTION public.record_direct_call_invitation();

-- An unanswered invitation supplies no new reason for a second invitation.
-- This view is read at claim time and immediately before sending.
CREATE OR REPLACE VIEW public.agent_a_silence_due WITH (security_invoker=true) AS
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
  AND a.response_type IN ('social_reply','commercial_reply','clarification')
  -- A bonus decision may be classified as commercial_reply and still carry
  -- an invitation. Check the physical part which actually went out.
  AND NOT EXISTS (SELECT 1 FROM public.agent_decision_outbound_parts part
    JOIN public.outbound_deliveries sent ON sent.message_id=part.message_id
    WHERE part.decision_id=a.id AND sent.call_offer_counted_at IS NOT NULL)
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
