-- Standalone/autocommit migration (CREATE INDEX CONCURRENTLY cannot run in BEGIN).
-- Before upgrading production run scripts/sql/prepare-whatsapp-indexes-concurrently.sql,
-- which also repairs interrupted invalid builds and avoids blocking historical builds.
SET lock_timeout='5s';
SET statement_timeout='15min';
CREATE INDEX CONCURRENTLY IF NOT EXISTS whatsapp_inbox_direct_batch_id
 ON studyx_private.whatsapp_webhook_inbox(direct_batch_id) WHERE direct_batch_id IS NOT NULL;
RESET lock_timeout;
RESET statement_timeout;
