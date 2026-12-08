-- One deferred acceptance per existing package. This is an effect journal, not another queue.
ALTER TABLE public.promotion_offers
  ADD COLUMN pending_acceptance_turn_id uuid REFERENCES public.messages(id),
  ADD COLUMN pending_acceptance_offer_version integer CHECK (pending_acceptance_offer_version >= 1),
  ADD COLUMN pending_acceptance_scope jsonb,
  ADD COLUMN pending_acceptance_created_at timestamptz,
  ADD CONSTRAINT pending_acceptance_complete CHECK (num_nonnulls(pending_acceptance_turn_id,
    pending_acceptance_offer_version,pending_acceptance_scope,pending_acceptance_created_at) IN (0,4)),
  ADD CONSTRAINT pending_acceptance_scope_object CHECK (pending_acceptance_scope IS NULL OR
    (jsonb_typeof(pending_acceptance_scope)='object' AND pending_acceptance_scope ?&
      ARRAY['workspaceId','wabaId','phoneNumberId','revision','participantPhoneE164']));

-- Only acceptance uses the narrow exception. Append/escalation keeps the prior delivered-and-replied rule.
CREATE OR REPLACE FUNCTION public.assert_direct_bonus_acceptance_turn(p_offer_id uuid,p_turn_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE o public.promotion_offers; t public.messages;
BEGIN
  BEGIN
    PERFORM public.assert_direct_bonus_later_turn(p_offer_id,p_turn_id);
    RETURN;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'Customer turn must be later than confirmed delivery' THEN RAISE; END IF;
  END;
  SELECT * INTO o FROM public.promotion_offers WHERE id=p_offer_id;
  SELECT * INTO t FROM public.messages WHERE id=p_turn_id;
  IF o.pending_acceptance_turn_id IS DISTINCT FROM p_turn_id
    OR o.pending_acceptance_offer_version IS DISTINCT FROM o.offer_version
    OR o.pending_acceptance_created_at IS NULL OR o.pending_acceptance_scope IS NULL
    OR o.pending_acceptance_scope->>'workspaceId' IS DISTINCT FROM o.workspace_id::text
    OR NOT EXISTS (
      SELECT 1 FROM studyx_private.whatsapp_routes r
      JOIN public.conversations c ON c.id=o.conversation_id AND c.contact_id=o.contact_id AND c.status='open'
      JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
        AND si.contact_id=o.contact_id AND si.workspace_id=o.workspace_id
        AND si.waba_id=r.waba_id AND si.phone_number_id=r.phone_number_id
      WHERE r.workspace_id=o.workspace_id AND r.owner='meta'
        AND r.waba_id=o.pending_acceptance_scope->>'wabaId'
        AND r.phone_number_id=o.pending_acceptance_scope->>'phoneNumberId'
        AND r.revision::text=o.pending_acceptance_scope->>'revision'
        AND '+'||si.sender_id=o.pending_acceptance_scope->>'participantPhoneE164'
        AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
          WHERE capture.workspace_id=r.workspace_id AND capture.business_account_id=r.waba_id AND capture.phone_number_id=r.phone_number_id
            AND capture.kind='message' AND capture.direct_batch_id=t.batch_id
            AND capture.message_id=(SELECT event.external_message_id FROM public.channel_events event WHERE event.id=t.source_event_id AND event.provider='whatsapp_cloud' AND event.integration_id=r.waba_id||':'||r.phone_number_id)
            AND capture.payload#>>'{message,from}'=si.sender_id
            AND capture.pilot_eligible_at IS NOT NULL AND capture.pilot_quarantined_at IS NULL))
    OR EXISTS (
      SELECT 1 FROM public.promotion_offer_bonus_offerings b
      LEFT JOIN public.outbound_deliveries d ON d.message_id=b.offered_outbound_message_id
      LEFT JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=d.message_id AND a.attempt=d.attempt_count
      WHERE b.offer_id=o.id AND (d.state IS DISTINCT FROM 'delivered' OR d.delivered_at IS DISTINCT FROM b.delivered_at
        OR d.provider IS DISTINCT FROM 'whatsapp_cloud' OR d.submitted_at IS NULL
        OR (SELECT min(capture.received_at) FROM studyx_private.whatsapp_webhook_inbox capture
          JOIN public.channel_events event ON event.id=t.source_event_id AND event.external_message_id=capture.message_id
          WHERE capture.workspace_id=o.workspace_id AND capture.business_account_id=o.pending_acceptance_scope->>'wabaId'
            AND capture.phone_number_id=o.pending_acceptance_scope->>'phoneNumberId' AND capture.kind='message'
            AND capture.direct_batch_id=t.batch_id AND '+'||(capture.payload#>>'{message,from}')=o.pending_acceptance_scope->>'participantPhoneE164')<=d.submitted_at
        OR a.accepted_at IS NULL OR a.provider_message_id IS DISTINCT FROM d.provider_message_id
        OR a.workspace_id IS DISTINCT FROM o.workspace_id
        OR a.waba_id IS DISTINCT FROM o.pending_acceptance_scope->>'wabaId'
        OR a.phone_number_id IS DISTINCT FROM o.pending_acceptance_scope->>'phoneNumberId'
        OR a.revision::text IS DISTINCT FROM o.pending_acceptance_scope->>'revision'))
  THEN RAISE EXCEPTION 'Customer turn must be later than confirmed delivery'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_direct_bonus_acceptance_turn(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.assert_direct_bonus_acceptance_turn(uuid,uuid) TO orchestrator_role,service_role;

CREATE OR REPLACE FUNCTION public.accept_direct_course_bonus(p_offer_id uuid,p_inbound_id uuid,p_expected_offer_version integer)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE o public.promotion_offers;
BEGIN
  SELECT * INTO o FROM public.promotion_offers WHERE id=p_offer_id FOR UPDATE;
  IF o.id IS NULL OR o.package_mode<>'direct' THEN RAISE EXCEPTION 'Direct bonus offer required'; END IF;
  IF p_expected_offer_version IS DISTINCT FROM o.offer_version THEN RAISE EXCEPTION 'Direct bonus version mismatch'; END IF;
  IF o.status<>'offered' THEN RAISE EXCEPTION 'Direct bonus cycle is closed or sealed'; END IF;
  PERFORM public.assert_direct_bonus_acceptance_turn(o.id,p_inbound_id);
  UPDATE public.promotion_offers SET status='accepted',accepted_at=now(),bonus_snapshot_sealed_at=now(),accepted_source_turn_id=p_inbound_id WHERE id=o.id;
  RETURN o.offer_version;
END $$;
CREATE OR REPLACE FUNCTION public.guard_direct_bonus_offer()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE b public.promotion_offer_bonus_offerings;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.package_mode='direct' AND (NEW.offer_version<>0 OR NEW.status<>'pending_review' OR NEW.bonus_snapshot_sealed_at IS NOT NULL
      OR NEW.accepted_at IS NOT NULL OR NEW.payment_id IS NOT NULL) THEN RAISE EXCEPTION 'Direct cycle must start empty'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.predecessor_offer_id IS DISTINCT FROM OLD.predecessor_offer_id THEN RAISE EXCEPTION 'Promotion predecessor is immutable'; END IF;
  IF NEW.package_mode IS DISTINCT FROM OLD.package_mode OR NEW.promotion_cycle_id IS DISTINCT FROM OLD.promotion_cycle_id THEN RAISE EXCEPTION 'Promotion cycle identity is immutable'; END IF;
  IF OLD.package_mode<>'direct' THEN RETURN NEW; END IF;
  IF NEW.workspace_id<>OLD.workspace_id OR NEW.contact_id<>OLD.contact_id OR NEW.conversation_id<>OLD.conversation_id
    OR NEW.promotion_id<>OLD.promotion_id OR NEW.paid_offering_id<>OLD.paid_offering_id THEN RAISE EXCEPTION 'Direct cycle identity is immutable'; END IF;
  IF OLD.status IN ('accepted','attached') AND NEW.status='cancelled' THEN
    IF NEW.cancel_reason NOT IN ('CUSTOMER_CHANGED_COURSE','NEGOTIATION_REOPENED')
      OR NEW.offer_version<>OLD.offer_version
      OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
      OR NEW.accepted_source_turn_id IS DISTINCT FROM OLD.accepted_source_turn_id
      OR NEW.bonus_snapshot_sealed_at IS DISTINCT FROM OLD.bonus_snapshot_sealed_at
      OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
      OR NEW.offered_at IS DISTINCT FROM OLD.offered_at
      OR NEW.offered_outbound_message_id IS DISTINCT FROM OLD.offered_outbound_message_id
      OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
      OR OLD.payment_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.payment_intent_supersessions s JOIN public.payments p ON p.id=s.payment_id
        WHERE s.payment_id=OLD.payment_id AND s.reason=CASE NEW.cancel_reason WHEN 'NEGOTIATION_REOPENED' THEN 'NEGOTIATION_REOPENED' ELSE 'COURSE_CHANGED' END AND p.status NOT IN ('paid','refunded'))
    THEN RAISE EXCEPTION 'Accepted direct obligations are immutable'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('accepted','attached') AND (NEW.status NOT IN ('accepted','attached') OR NEW.offer_version<>OLD.offer_version
    OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at OR NEW.accepted_source_turn_id IS DISTINCT FROM OLD.accepted_source_turn_id
    OR NEW.bonus_snapshot_sealed_at IS DISTINCT FROM OLD.bonus_snapshot_sealed_at
    OR (OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id AND NOT (
      OLD.status='attached' AND NEW.status='attached' AND EXISTS (
        SELECT 1 FROM public.payment_intent_supersessions s WHERE s.payment_id=OLD.payment_id
          AND s.replacement_payment_id=NEW.payment_id AND s.reason IN ('PLAN_CHANGED','CONTACT_DATA_CHANGED'))))) THEN RAISE EXCEPTION 'Accepted direct obligations are immutable'; END IF;
  IF OLD.status IN ('cancelled','expired') AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Closed direct cycle is immutable'; END IF;
  SELECT * INTO b FROM public.promotion_offer_bonus_offerings WHERE offer_id=OLD.id ORDER BY offer_version DESC LIMIT 1;
  IF NEW.offer_version IS DISTINCT FROM COALESCE(b.offer_version,0)
    OR (b.id IS NOT NULL AND (NEW.offered_outbound_message_id IS DISTINCT FROM b.offered_outbound_message_id OR NEW.offered_at IS DISTINCT FROM b.offered_at)) THEN
    RAISE EXCEPTION 'Direct bonus version metadata mismatch';
  END IF;
  IF NEW.status='accepted' AND OLD.status<>'accepted' THEN
    IF OLD.status<>'offered' OR b.id IS NULL OR NEW.accepted_at IS NULL OR NEW.bonus_snapshot_sealed_at IS NULL
      OR (OLD.expires_at IS NOT NULL AND OLD.expires_at<=now()) THEN RAISE EXCEPTION 'Direct acceptance requires an open delivered package'; END IF;
    PERFORM public.assert_direct_bonus_acceptance_turn(OLD.id,NEW.accepted_source_turn_id);
  ELSIF OLD.status NOT IN ('accepted','attached') AND (NEW.bonus_snapshot_sealed_at IS NOT NULL OR NEW.accepted_at IS NOT NULL
    OR NEW.accepted_source_turn_id IS NOT NULL OR NEW.status='attached' OR NEW.payment_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Direct package seals only on acceptance';
  END IF;
  RETURN NEW;
END $$;
