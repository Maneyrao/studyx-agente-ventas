-- Preserve the exact provider request across retries without storing a bearer token.
ALTER TABLE public.zelle_payment_claims
  ADD COLUMN notify_payload jsonb,
  ADD COLUMN notify_token_id uuid REFERENCES public.zelle_confirmation_tokens(id),
  ADD COLUMN first_notify_attempt_at timestamptz,
  ADD COLUMN provider_email_id text,
  ADD COLUMN telegram_state text NOT NULL DEFAULT 'pending'
    CHECK (telegram_state IN ('pending','submitting','sent','uncertain')),
  ADD COLUMN telegram_started_at timestamptz;
COMMENT ON COLUMN public.zelle_payment_claims.notify_payload IS
  'Immutable email fields, with {{ZELLE_TOKEN}} placeholder; bearer reconstructed with HMAC and never stored in clear';
