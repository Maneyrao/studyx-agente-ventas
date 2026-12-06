-- Installed explicitly on the disposable test database, never as a production migration.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'studyx_whatsapp_preview' THEN
    RAISE EXCEPTION 'META_TEST_REQUIRES_ISOLATED_DATABASE';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS studyx_private.meta_test_deliveries (
  outbound_id uuid PRIMARY KEY REFERENCES public.outbound_deliveries(message_id),
  attempt integer NOT NULL CHECK (attempt > 0),
  trace_id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
  business_account_id text NOT NULL CHECK (business_account_id ~ '^[0-9]{1,32}$'),
  phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{1,32}$'),
  destination text NOT NULL CHECK (destination ~ '^[+][1-9][0-9]{7,14}$'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provider_message_id text,
  accepted_at timestamptz,
  sent_at timestamptz,
  failed_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  error_code text,
  CHECK ((accepted_at IS NULL) = (provider_message_id IS NULL)),
  CHECK ((sent_at IS NULL AND delivered_at IS NULL AND read_at IS NULL) OR accepted_at IS NOT NULL),
  UNIQUE (workspace_id, business_account_id, phone_number_id, provider_message_id)
);
ALTER TABLE studyx_private.meta_test_deliveries
  ADD COLUMN IF NOT EXISTS request_count smallint NOT NULL DEFAULT 1 CHECK (request_count BETWEEN 1 AND 3),
  ADD COLUMN IF NOT EXISTS retry_available_at timestamptz;
ALTER TABLE studyx_private.meta_test_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.meta_test_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON studyx_private.meta_test_deliveries TO orchestrator_role;
DROP POLICY IF EXISTS meta_test_local ON studyx_private.meta_test_deliveries;
CREATE POLICY meta_test_local ON studyx_private.meta_test_deliveries TO orchestrator_role
  USING (current_database() = 'studyx_whatsapp_preview') WITH CHECK (current_database() = 'studyx_whatsapp_preview');
COMMIT;
