-- Read-only detector (X-02): counts derived rows that may already contain the initial Central password.
-- Usage (never put the value in this file or in shell history you keep):
--   psql "$DETECT_DATABASE_URL" -v pw="$CENTRAL_CARGA_INITIAL_PASSWORD" -f scripts/detect-model-secret-leaks.sql
-- Prints counts only, never the matched text.
BEGIN READ ONLY;
SELECT 'contacts.summary' AS source, count(*) AS rows_with_secret
  FROM contacts WHERE position(:'pw' in coalesce(summary, '')) > 0
UNION ALL
SELECT 'selected_memories.value_normalized', count(*)
  FROM selected_memories WHERE position(:'pw' in coalesce(value_normalized, '')) > 0;
ROLLBACK;
