-- A confirmed name correction changes the immutable registration snapshot
-- just like a confirmed email correction. Preserve provider/package fences.
CREATE OR REPLACE FUNCTION public.validate_payment_checkout_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.payments p JOIN public.payments r ON r.id=NEW.replacement_payment_id
    WHERE p.id=NEW.payment_id AND r.id<>p.id
      AND r.workspace_id=p.workspace_id AND r.contact_id=p.contact_id
      AND public.sale_family_root_v1(r.workspace_id,r.contact_id,r.source_conversation_id)
        IS NOT DISTINCT FROM public.sale_family_root_v1(p.workspace_id,p.contact_id,p.source_conversation_id)
      AND r.offering_id=p.offering_id
      AND r.environment=p.environment
      AND (r.provider=p.provider OR (r.provider IN ('stripe','zelle') AND p.provider IN ('stripe','zelle')))
      AND ROW(r.promotion_offer_id,r.promotion_cycle_id,r.accepted_offer_version)
        IS NOT DISTINCT FROM ROW(p.promotion_offer_id,p.promotion_cycle_id,p.accepted_offer_version)
      AND r.created_at>=p.created_at AND r.bonus_snapshot_sealed_at IS NOT NULL
      AND r.status='reserved' AND r.provider_session_id IS NULL
      AND ((NEW.reason='PLAN_CHANGED' AND (r.plan_code IS DISTINCT FROM p.plan_code OR r.provider IS DISTINCT FROM p.provider))
        OR (NEW.reason='CONTACT_DATA_CHANGED' AND r.plan_code IS NOT DISTINCT FROM p.plan_code
          AND (r.registration_email IS DISTINCT FROM p.registration_email
            OR r.registration_name IS DISTINCT FROM p.registration_name)))
      AND NOT EXISTS (
        (SELECT offering_id,promotion_id,position FROM public.payment_bonus_offerings WHERE payment_id=p.id
         EXCEPT SELECT offering_id,promotion_id,position FROM public.payment_bonus_offerings WHERE payment_id=r.id)
        UNION ALL
        (SELECT offering_id,promotion_id,position FROM public.payment_bonus_offerings WHERE payment_id=r.id
         EXCEPT SELECT offering_id,promotion_id,position FROM public.payment_bonus_offerings WHERE payment_id=p.id))
      AND (p.promotion_offer_id IS NULL OR EXISTS (SELECT 1 FROM public.promotion_offers o
        WHERE o.id=p.promotion_offer_id AND o.status='attached' AND o.payment_id=r.id))
  ) THEN RAISE EXCEPTION 'Payment checkout revision pair mismatch'; END IF;
  RETURN NULL;
END $$;
