-- Zelle manual payments (owner 2026-12-15): a customer without a card may pay a
-- ONE-TIME USD 360 by Zelle to info@studyxacademia.com. A person verifies the
-- credit in the bank and confirms; a customer's receipt NEVER enables enrollment.
--
-- NOT strictly additive: payments_provider_check is replaced by a wider one and
-- three trigger functions get their `provider = 'stripe'` filter widened to
-- ('stripe','zelle'). Every existing row keeps satisfying all of them.
--
-- PRICE COUPLING: payments_zelle_shape hard-codes amount = 360 on purpose (a
-- Zelle row can never carry another amount). If the one-time price ever
-- changes, a new migration MUST replace this CHECK together with
-- PAYMENT_PLAN_PRESENTATIONS.one_time and ZELLE_AMOUNT_USD in code.

BEGIN;

ALTER TABLE public.payments DROP CONSTRAINT payments_provider_check;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_provider_check CHECK (provider IN ('fake', 'stripe', 'zelle')),
  ADD CONSTRAINT payments_zelle_shape CHECK (
    provider <> 'zelle' OR (plan_code = 'one_time' AND amount = 360 AND currency = 'USD'
      AND checkout_mode = 'payment')
  );

-- One claim per Zelle payment. `customer_reported` is only a signal for the
-- operator: nothing here ever changes payments.status.
CREATE TABLE public.zelle_payment_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id),
  status text NOT NULL DEFAULT 'awaiting_transfer'
    CHECK (status IN ('awaiting_transfer', 'customer_reported', 'confirmed', 'rejected')),
  reported_at timestamptz,
  -- Single notification per payment. notify_lease_until serializes senders; a
  -- crash between a delivered e-mail and notified_at can repeat ONE send
  -- (at-least-once), never lose it.
  notified_at timestamptz,
  notify_lease_until timestamptz,
  notify_attempts integer NOT NULL DEFAULT 0 CHECK (notify_attempts >= 0),
  last_notify_error text,
  confirmed_by text,
  confirmed_at timestamptz,
  bank_reference text UNIQUE,
  rejected_at timestamptz,
  rejection_note text,
  reconciliation_required_at timestamptz,
  reconciliation_reason text,
  audit jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'confirmed' OR (confirmed_at IS NOT NULL AND bank_reference IS NOT NULL)),
  CHECK (status <> 'rejected' OR rejected_at IS NOT NULL)
);
CREATE INDEX zelle_payment_claims_pending_notify_idx ON public.zelle_payment_claims (reported_at)
  WHERE status = 'customer_reported' AND notified_at IS NULL;

-- Confirmation links: only the sha256 of the token is stored.
CREATE TABLE public.zelle_confirmation_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX zelle_confirmation_tokens_payment_idx ON public.zelle_confirmation_tokens (payment_id);

ALTER TABLE public.zelle_payment_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zelle_confirmation_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.zelle_payment_claims, public.zelle_confirmation_tokens FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON public.zelle_payment_claims, public.zelle_confirmation_tokens FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON public.zelle_payment_claims, public.zelle_confirmation_tokens TO orchestrator_role;
CREATE POLICY orchestrator_access ON public.zelle_payment_claims FOR ALL TO orchestrator_role
  USING (true) WITH CHECK (true);
CREATE POLICY orchestrator_access ON public.zelle_confirmation_tokens FOR ALL TO orchestrator_role
  USING (true) WITH CHECK (true);

-- A trusted paid event may now come from Zelle as well as Stripe.
CREATE OR REPLACE FUNCTION public.validate_payment_reconciliation_case() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.status='resolved' OR ROW(NEW.id,NEW.payment_id,NEW.supersession_id,NEW.payment_event_id,NEW.case_type,NEW.opened_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.payment_id,OLD.supersession_id,OLD.payment_event_id,OLD.case_type,OLD.opened_at)) THEN
    RAISE EXCEPTION 'Payment reconciliation evidence is immutable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payments p
    JOIN public.payment_intent_supersessions s ON s.payment_id=p.id AND s.id=NEW.supersession_id
    JOIN public.payment_events e ON e.payment_id=p.id AND e.id=NEW.payment_event_id
    WHERE p.id=NEW.payment_id AND e.provider IN ('stripe','zelle')
      AND e.event_type IN ('checkout_completed_paid','async_payment_succeeded')) THEN
    RAISE EXCEPTION 'Payment reconciliation evidence mismatch';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.queue_post_sale_payment() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status = 'paid' AND OLD.status <> 'paid' AND NEW.provider IN ('stripe','zelle')
     AND NEW.plan_code IS NOT NULL THEN
    INSERT INTO public.post_sale_notifications(payment_id, kind)
      VALUES (NEW.id, 'payment_received') ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

-- A superseded payment pair may now cross providers (Stripe <-> Zelle): a
-- provider switch is a PLAN_CHANGED revision with the same sealed gifts.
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
          AND r.registration_email IS DISTINCT FROM p.registration_email))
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

-- Enrollment claims (both overloads) accept Zelle. The live definitions are
-- rewritten in place so any later body change is preserved; the migration
-- fails loudly if the expected filter is not found.
DO $$
DECLARE
  fn regprocedure;
  def text;
  patched text;
BEGIN
  FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'claim_central_enrollment_jobs'
  LOOP
    def := pg_get_functiondef(fn);
    patched := replace(def, 'p.provider = ''stripe''', 'p.provider IN (''stripe'', ''zelle'')');
    IF patched = def THEN
      RAISE EXCEPTION 'claim_central_enrollment_jobs % has no provider filter to widen', fn;
    END IF;
    EXECUTE patched;
  END LOOP;
END $$;

COMMIT;
