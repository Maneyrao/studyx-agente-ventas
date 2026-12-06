-- Apply manually to the dedicated test database only. Never part of migrations.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'studyx_whatsapp_preview' THEN RAISE EXCEPTION 'META_TEST_DB_REQUIRED'; END IF;
END $$;

CREATE TABLE IF NOT EXISTS studyx_private.meta_test_batches (
  batch_id uuid PRIMARY KEY REFERENCES public.inbound_batches(id),
  capture_id uuid NOT NULL REFERENCES studyx_private.whatsapp_webhook_inbox(id),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','working','done','held')),
  lease_token uuid,
  available_at timestamptz NOT NULL DEFAULT now(),
  failures integer NOT NULL DEFAULT 0,
  last_reason text
);
CREATE TABLE IF NOT EXISTS studyx_private.meta_test_ingested (
  capture_id uuid PRIMARY KEY REFERENCES studyx_private.whatsapp_webhook_inbox(id),
  batch_id uuid REFERENCES studyx_private.meta_test_batches(batch_id),
  last_reason text
);
CREATE INDEX IF NOT EXISTS meta_test_ready_batches ON studyx_private.meta_test_batches(available_at)
  WHERE state IN ('pending','working');
ALTER TABLE studyx_private.meta_test_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE studyx_private.meta_test_ingested ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_test_local ON studyx_private.meta_test_batches;
CREATE POLICY meta_test_local ON studyx_private.meta_test_batches TO orchestrator_role
  USING (current_database() = 'studyx_whatsapp_preview') WITH CHECK (current_database() = 'studyx_whatsapp_preview');
DROP POLICY IF EXISTS meta_test_local ON studyx_private.meta_test_ingested;
CREATE POLICY meta_test_local ON studyx_private.meta_test_ingested TO orchestrator_role
  USING (current_database() = 'studyx_whatsapp_preview') WITH CHECK (current_database() = 'studyx_whatsapp_preview');
GRANT SELECT, INSERT, UPDATE ON studyx_private.meta_test_batches, studyx_private.meta_test_ingested TO orchestrator_role;
REVOKE ALL ON studyx_private.meta_test_batches, studyx_private.meta_test_ingested FROM PUBLIC, anon, authenticated;
COMMIT;
