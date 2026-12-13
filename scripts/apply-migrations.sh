#!/usr/bin/env bash
#
# Applies the project bootstrap (extensions, platform roles) and every migration
# in `supabase/migrations/` in filename order to an EXISTING, empty database,
# optionally followed by `supabase/seed.sql`. Shared by `scripts/pg-native-up.sh`
# (local disposable cluster) and `.github/workflows/ci.yml` (service container).
#
# Usage (run from the repository root):
#   scripts/apply-migrations.sh [--seed]
#
# Environment (all optional):
#   PSQL_BIN        psql executable            (default: psql)
#   APPLY_HOST      database host              (default: 127.0.0.1)
#   APPLY_PORT      database port              (default: 55433)
#   APPLY_USER      database user              (default: postgres)
#   APPLY_DATABASE  database name              (default: studyx_test)
#
# Never point this at a shared or remote database.

set -euo pipefail

SEED="${1:-}"
PSQL_BIN="${PSQL_BIN:-psql}"
PGHOST_TARGET="${APPLY_HOST:-127.0.0.1}"
PORT="${APPLY_PORT:-55433}"
TEST_USER="${APPLY_USER:-postgres}"
TEST_DATABASE="${APPLY_DATABASE:-studyx_test}"

psql_run() {
  "${PSQL_BIN}" \
    -h "${PGHOST_TARGET}" \
    -p "${PORT}" \
    -U "${TEST_USER}" \
    -d "${TEST_DATABASE}" \
    -v ON_ERROR_STOP=1 \
    --quiet \
    "$@"
}

# Supabase provisions these before running project migrations. A hosted/CLI
# Supabase project always has the platform's built-in `anon`/`authenticated`
# roles; several migrations (e.g. 20260805000001_universal_business_memory.sql)
# unconditionally REVOKE/GRANT against them. Without creating them here first,
# migrations fail with "role anon does not exist" on a genuinely fresh cluster.
psql_run -c "CREATE SCHEMA IF NOT EXISTS extensions;" >/dev/null
psql_run -c "CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;" >/dev/null
psql_run -c "CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;" >/dev/null
psql_run -c "ALTER DATABASE ${TEST_DATABASE} SET search_path TO public, extensions;" >/dev/null
psql_run -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END \$\$;" >/dev/null
psql_run -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END \$\$;" >/dev/null
psql_run -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END \$\$;" >/dev/null

for migration_file in supabase/migrations/*.sql; do
  # KNOWN BUG (discovered 2026-08-17, not fixed here): the migration filename
  # timestamp of 20260805000001_universal_business_memory.sql sorts it before
  # 20260809020001_phase6_knowledge_base.sql, but it was actually authored
  # 2026-08-17. It defines its OWN `knowledge_chunks (source_id -> knowledge_sources)`,
  # which collides with (and is dead code next to) the real, application-used
  # `knowledge_chunks (document_id -> knowledge_documents)` from the phase6
  # migration -- src/lib/services/knowledge-projection.service.ts and
  # knowledge-base.service.ts both INSERT INTO knowledge_chunks (document_id, ...),
  # never source_id. Every fresh apply of supabase/migrations/*.sql in order
  # fails here with "relation knowledge_chunks already exists" -- this has
  # nothing to do with post-call-followup; it silently blocked EVERY fresh
  # rebuild of the disposable cluster today because the cluster was never
  # actually torn down and rebuilt from empty until now. Dropping the unused,
  # never-referenced table here (local disposable DB only, never touches the
  # migration files or DATABASE_URL) unblocks the loop without rewriting an
  # applied migration. The real fix belongs in a follow-up: remove the dead
  # CREATE TABLE block from 20260805000001_universal_business_memory.sql.
  if [[ "$(basename "${migration_file}")" == "20260809020001_phase6_knowledge_base.sql" ]]; then
    psql_run -c "DROP TABLE IF EXISTS knowledge_chunks CASCADE;" >/dev/null
  fi
  if [[ "$(basename "${migration_file}")" == "20260821010001_embedding_epoch_gemini_2.sql" ]] \
     && [[ "${EMBEDDING_EPOCH_MIGRATION_FIXTURE:-0}" == "1" ]]; then
    psql_run -f tests/fixtures/migrations/embedding-epoch-pre.sql >/dev/null
  fi
  psql_run -f "${migration_file}" >/dev/null
  if [[ "$(basename "${migration_file}")" == "20260821010001_embedding_epoch_gemini_2.sql" ]] \
     && [[ "${EMBEDDING_EPOCH_MIGRATION_FIXTURE:-0}" == "1" ]]; then
    psql_run -f tests/fixtures/migrations/embedding-epoch-post.sql >/dev/null
  fi
done

if [[ "${SEED}" == "--seed" ]]; then
  psql_run -f supabase/seed.sql >/dev/null
fi

echo "migrations applied to ${PGHOST_TARGET}:${PORT}/${TEST_DATABASE}"
