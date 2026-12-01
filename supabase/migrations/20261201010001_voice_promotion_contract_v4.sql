-- Agent B promotion contract v4. A voice call can seal an explicit package of
-- zero to three active bonus courses without impersonating WhatsApp evidence.
BEGIN;

CREATE TABLE public.voice_checkout_packages_v4 (
  id uuid PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES public.call_sessions(id),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  contact_id uuid NOT NULL REFERENCES public.contacts(id),
  conversation_id uuid NOT NULL REFERENCES public.conversations(id),
  paid_offering_id uuid NOT NULL REFERENCES public.offerings(id),
  promotion_id uuid REFERENCES public.promotions(id),
  bonus_offering_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  bonus_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
  package_signature text NOT NULL CHECK (package_signature ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(call_id, paid_offering_id, package_signature),
  CHECK (cardinality(bonus_offering_ids) = cardinality(bonus_codes)),
  CHECK (cardinality(bonus_codes) BETWEEN 0 AND 3),
  CHECK ((cardinality(bonus_codes)=0) = (promotion_id IS NULL))
);

ALTER TABLE public.voice_checkout_packages_v4 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.voice_checkout_packages_v4 FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.voice_checkout_packages_v4 TO service_role,orchestrator_role;
CREATE POLICY orchestrator_access ON public.voice_checkout_packages_v4 FOR ALL
  TO orchestrator_role USING(true) WITH CHECK(true);

CREATE FUNCTION public.guard_voice_checkout_package_v4() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE bonus_count integer;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Voice checkout packages are immutable'; END IF;
  IF cardinality(NEW.bonus_codes)<>cardinality(ARRAY(SELECT DISTINCT code FROM unnest(NEW.bonus_codes) code))
    OR cardinality(NEW.bonus_offering_ids)<>cardinality(ARRAY(SELECT DISTINCT id FROM unnest(NEW.bonus_offering_ids) id))
    OR EXISTS (
      SELECT 1 FROM unnest(NEW.bonus_offering_ids,NEW.bonus_codes) requested(offering_id,code)
      LEFT JOIN public.offerings offering ON offering.id=requested.offering_id
      WHERE offering.id IS NULL OR offering.workspace_id<>NEW.workspace_id OR offering.code<>requested.code
        OR offering.status<>'active' OR offering.offering_type<>'course' OR offering.id=NEW.paid_offering_id
    ) OR NOT EXISTS (
      SELECT 1 FROM public.offerings paid WHERE paid.id=NEW.paid_offering_id
        AND paid.workspace_id=NEW.workspace_id AND paid.status='active' AND paid.offering_type='course'
    ) OR NOT EXISTS (
      SELECT 1 FROM public.call_sessions call
      WHERE call.id=NEW.call_id AND call.workspace_id=NEW.workspace_id AND call.contact_id=NEW.contact_id
        AND call.conversation_id=NEW.conversation_id AND call.provider='retell'
        AND call.provider_call_id IS NOT NULL
        AND call.status IN ('provider_accepted','in_progress','completed')
    ) THEN RAISE EXCEPTION 'Invalid voice promotional package'; END IF;
  IF NEW.promotion_id IS NOT NULL THEN
    SELECT count(*)::integer INTO bonus_count FROM public.promotion_bonus_offerings configured
    WHERE configured.promotion_id=NEW.promotion_id
      AND configured.offering_id=ANY(NEW.bonus_offering_ids);
    IF bonus_count<>cardinality(NEW.bonus_offering_ids) OR NOT EXISTS (
      SELECT 1 FROM public.promotions promotion WHERE promotion.id=NEW.promotion_id
        AND promotion.workspace_id=NEW.workspace_id AND promotion.paid_offering_id=NEW.paid_offering_id
        AND promotion.active=false AND 'voice'=ANY(promotion.channels)
        AND promotion.promotion_code=('voice_v4_' || replace(NEW.id::text,'-',''))
    ) THEN RAISE EXCEPTION 'Invalid voice promotional package'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER voice_checkout_packages_v4_guard BEFORE INSERT OR UPDATE OR DELETE
ON public.voice_checkout_packages_v4 FOR EACH ROW EXECUTE FUNCTION public.guard_voice_checkout_package_v4();

ALTER TABLE public.payments
  ADD COLUMN voice_checkout_package_id uuid REFERENCES public.voice_checkout_packages_v4(id);

CREATE FUNCTION public.guard_payment_voice_package_v4() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.voice_checkout_package_id IS DISTINCT FROM OLD.voice_checkout_package_id THEN
    RAISE EXCEPTION 'Payment voice package is immutable';
  END IF;
  IF NEW.voice_checkout_package_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.voice_checkout_packages_v4 package
    WHERE package.id=NEW.voice_checkout_package_id AND package.workspace_id=NEW.workspace_id
      AND package.contact_id=NEW.contact_id AND package.conversation_id=NEW.source_conversation_id
      AND package.paid_offering_id=NEW.offering_id
  ) THEN RAISE EXCEPTION 'Payment voice package identity mismatch'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_voice_package_v4_guard BEFORE INSERT OR UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.guard_payment_voice_package_v4();

ALTER TABLE public.payment_intent_supersessions
  ADD COLUMN source_call_id uuid REFERENCES public.call_sessions(id),
  DROP CONSTRAINT payment_intent_supersessions_reason_check,
  DROP CONSTRAINT payment_supersession_revision_shape,
  DROP CONSTRAINT payment_supersession_source_xor;
ALTER TABLE public.payment_intent_supersessions
  ADD CONSTRAINT payment_intent_supersessions_reason_check CHECK (reason IN (
    'COURSE_CHANGED','PLAN_CHANGED','CONTACT_DATA_CHANGED','NEGOTIATION_REOPENED','VOICE_CHECKOUT_REVISED'
  )),
  ADD CONSTRAINT payment_supersession_source_xor CHECK (
    ((source_turn_id IS NOT NULL)::integer + (source_voice_selection_id IS NOT NULL)::integer
      + (source_call_id IS NOT NULL)::integer)=1
  ),
  ADD CONSTRAINT payment_supersession_revision_shape CHECK (
    (reason='COURSE_CHANGED' AND replacement_payment_id IS NULL)
    OR (reason='NEGOTIATION_REOPENED' AND replacement_payment_id IS NULL AND source_turn_id IS NOT NULL
      AND replacement_offering_id IS NOT DISTINCT FROM original_offering_id)
    OR (reason IN ('PLAN_CHANGED','CONTACT_DATA_CHANGED') AND replacement_payment_id IS NOT NULL
      AND replacement_payment_id<>payment_id AND source_turn_id IS NOT NULL
      AND replacement_offering_id IS NOT DISTINCT FROM original_offering_id)
    OR (reason='VOICE_CHECKOUT_REVISED' AND replacement_payment_id IS NOT NULL
      AND replacement_payment_id<>payment_id AND source_call_id IS NOT NULL
      AND source_turn_id IS NULL AND source_voice_selection_id IS NULL
      AND replacement_offering_id IS NOT DISTINCT FROM original_offering_id)
  );

DROP TRIGGER payment_intent_supersession_identity ON public.payment_intent_supersessions;
CREATE TRIGGER payment_intent_supersession_identity BEFORE INSERT ON public.payment_intent_supersessions
FOR EACH ROW WHEN (NEW.reason<>'VOICE_CHECKOUT_REVISED')
EXECUTE FUNCTION public.validate_payment_intent_supersession();

CREATE FUNCTION public.validate_voice_checkout_supersession_v4() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.payments previous
    JOIN public.payments replacement ON replacement.id=NEW.replacement_payment_id
    JOIN public.call_sessions call ON call.id=NEW.source_call_id
    JOIN public.voice_checkout_packages_v4 package ON package.id=replacement.voice_checkout_package_id
    WHERE previous.id=NEW.payment_id AND previous.workspace_id=NEW.workspace_id
      AND previous.contact_id=NEW.contact_id AND previous.offering_id=NEW.original_offering_id
      AND previous.source_conversation_id=NEW.conversation_id
      AND previous.status='reserved' AND previous.provider_session_id IS NULL AND previous.paid_at IS NULL
      AND replacement.workspace_id=previous.workspace_id AND replacement.contact_id=previous.contact_id
      AND replacement.offering_id=previous.offering_id AND replacement.source_conversation_id=previous.source_conversation_id
      AND replacement.status='reserved' AND replacement.provider_session_id IS NULL
      AND replacement.created_at>=previous.created_at AND replacement.bonus_snapshot_sealed_at IS NOT NULL
      AND call.workspace_id=NEW.workspace_id AND call.contact_id=NEW.contact_id
      AND call.conversation_id=NEW.conversation_id AND call.provider='retell'
      AND call.provider_call_id IS NOT NULL AND call.status IN ('provider_accepted','in_progress','completed')
      AND package.call_id=call.id AND package.workspace_id=NEW.workspace_id
      AND package.contact_id=NEW.contact_id AND package.conversation_id=NEW.conversation_id
      AND NOT EXISTS (SELECT 1 FROM public.payment_reconciliation_cases c WHERE c.payment_id=previous.id)
      AND NOT EXISTS (SELECT 1 FROM public.payment_events e WHERE e.payment_id=previous.id
        AND e.event_type IN ('checkout_completed_paid','async_payment_succeeded','checkout_completed_unpaid'))
      AND NOT EXISTS (SELECT 1 FROM public.payments paid WHERE paid.workspace_id=previous.workspace_id
        AND paid.contact_id=previous.contact_id AND paid.offering_id=previous.offering_id AND paid.status='paid')
  ) THEN RAISE EXCEPTION 'Voice checkout revision identity mismatch'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_voice_checkout_supersession_v4 BEFORE INSERT ON public.payment_intent_supersessions
FOR EACH ROW WHEN (NEW.reason='VOICE_CHECKOUT_REVISED')
EXECUTE FUNCTION public.validate_voice_checkout_supersession_v4();

CREATE FUNCTION public.validate_voice_checkout_revision_pair_v4() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.payments replacement
      WHERE replacement.id=NEW.replacement_payment_id AND replacement.voice_checkout_package_id IS NOT NULL)
    AND NOT EXISTS (
    SELECT 1 FROM public.payments replacement
    JOIN public.voice_checkout_packages_v4 package ON package.id=replacement.voice_checkout_package_id
    WHERE replacement.id=NEW.replacement_payment_id
      AND NOT EXISTS (
        (SELECT snapshot.offering_id FROM public.payment_bonus_offerings snapshot
          WHERE snapshot.payment_id=replacement.id
         EXCEPT SELECT unnest(package.bonus_offering_ids))
        UNION ALL
        (SELECT unnest(package.bonus_offering_ids)
         EXCEPT SELECT snapshot.offering_id FROM public.payment_bonus_offerings snapshot
          WHERE snapshot.payment_id=replacement.id)
      )
  ) THEN RAISE EXCEPTION 'Voice checkout revision pair mismatch'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER payment_voice_checkout_revision_pair_v4
AFTER INSERT ON public.payment_intent_supersessions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.reason IN ('VOICE_CHECKOUT_REVISED','PLAN_CHANGED','CONTACT_DATA_CHANGED'))
EXECUTE FUNCTION public.validate_voice_checkout_revision_pair_v4();

REVOKE ALL ON FUNCTION public.guard_voice_checkout_package_v4(),
  public.guard_payment_voice_package_v4(),public.validate_voice_checkout_supersession_v4(),
  public.validate_voice_checkout_revision_pair_v4() FROM PUBLIC,anon,authenticated;

COMMIT;
