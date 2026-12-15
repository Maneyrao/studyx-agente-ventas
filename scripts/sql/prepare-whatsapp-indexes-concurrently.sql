-- Run with psql -X -v ON_ERROR_STOP=1 -f ... BEFORE pending December migrations.
-- Standalone autocommit only: never wrap in BEGIN or a migration-runner transaction.
-- This prepares names used by 20261215030001/050002 so their historical
-- CREATE INDEX IF NOT EXISTS statements skip the blocking index builds.
\set ON_ERROR_STOP on
SET lock_timeout='5s';
SET statement_timeout='15min';
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN IF NOT EXISTS job_enqueued_at timestamptz;
-- A cancelled CONCURRENTLY build can leave an invalid named index. Only repair
-- these exact indexes on the expected table, never unrelated objects.
SELECT format('DROP INDEX CONCURRENTLY %s', i.indexrelid::regclass)
FROM pg_index i WHERE i.indrelid='studyx_private.whatsapp_webhook_inbox'::regclass
 AND i.indexrelid IN (to_regclass('studyx_private.whatsapp_inbox_unjobbed'),
   to_regclass('studyx_private.whatsapp_inbox_unjobbed_public'),to_regclass('studyx_private.whatsapp_inbox_direct_batch_id'))
 AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS whatsapp_inbox_unjobbed
 ON studyx_private.whatsapp_webhook_inbox(workspace_id,business_account_id,phone_number_id)
 WHERE job_enqueued_at IS NULL AND pilot_quarantined_at IS NULL AND preview_batch_id IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS whatsapp_inbox_unjobbed_public
 ON studyx_private.whatsapp_webhook_inbox(workspace_id,business_account_id,phone_number_id)
 WHERE job_enqueued_at IS NULL AND pilot_quarantined_at IS NULL AND kind='message';
CREATE INDEX CONCURRENTLY IF NOT EXISTS whatsapp_inbox_direct_batch_id
 ON studyx_private.whatsapp_webhook_inbox(direct_batch_id) WHERE direct_batch_id IS NOT NULL;
DO $$
DECLARE item record;
BEGIN
 FOR item IN SELECT * FROM (VALUES
 ('studyx_private.whatsapp_inbox_unjobbed','(workspace_id, business_account_id, phone_number_id)'),
 ('studyx_private.whatsapp_inbox_unjobbed_public','(workspace_id, business_account_id, phone_number_id)'),
 ('studyx_private.whatsapp_inbox_direct_batch_id','(direct_batch_id)')) v(name,columns) LOOP
   IF NOT EXISTS(SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass(item.name)
     AND i.indrelid='studyx_private.whatsapp_webhook_inbox'::regclass AND i.indisvalid AND i.indisready
     AND position(item.columns in pg_get_indexdef(i.indexrelid))>0) THEN
     RAISE EXCEPTION 'Index definition/validity mismatch: %; review manually before migrations',item.name;
   END IF;
 END LOOP;
END $$;
RESET lock_timeout;
RESET statement_timeout;
