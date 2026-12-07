ALTER TABLE public.post_sale_notifications
  ADD COLUMN claimed_owner text CHECK (claimed_owner IN ('meta','botpress')),
  ADD COLUMN claimed_route_revision bigint,
  ADD COLUMN prepared_narrative jsonb;
ALTER TABLE public.post_sale_notifications ADD CONSTRAINT post_sale_claim_route_pair
  CHECK ((claimed_owner IS NULL) = (claimed_route_revision IS NULL));
