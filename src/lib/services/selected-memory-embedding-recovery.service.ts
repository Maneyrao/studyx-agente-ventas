import type { DbClient } from '@/lib/db/types';

/**
 * Operator recovery for selected memories that went to `dead_letter` only
 * because the embedding key was missing (a configuration fault, never a
 * property of the memory). Narrow on purpose: one workspace, one contact,
 * only `GEMINI_EMBED_API_KEY_MISSING`, never rows without that error, never
 * rows that already have a vector. Simulation is the default.
 *
 * Reversible without a schema change: the revived row keeps its prior state in
 * `embedding_last_error` as `REVIVED:<attempts>:<original error>`, so
 * `revertRevivedMemoryEmbeddings` can restore it exactly while it has not been
 * claimed. Idempotent: a revived row is no longer `dead_letter`.
 */
export const CONFIG_ERROR = 'GEMINI_EMBED_API_KEY_MISSING';
const MARKER = 'REVIVED:';

export interface MemoryRecoveryScope {
  readonly workspaceId: string;
  readonly contactId: string;
  /** Default true: report the candidates and change nothing. */
  readonly dryRun?: boolean;
  /** Default 50, hard cap 200. */
  readonly limit?: number;
}

export interface MemoryRecoveryResult {
  readonly mode: 'dry_run' | 'applied';
  readonly memory_ids: readonly string[];
}

function bound(limit: number | undefined): number {
  return Math.min(Math.max(Math.trunc(limit ?? 50), 1), 200);
}

export async function reviveConfigDeadLetterMemoryEmbeddings(
  db: DbClient,
  scope: MemoryRecoveryScope,
): Promise<MemoryRecoveryResult> {
  const limit = bound(scope.limit);
  if (scope.dryRun !== false) {
    const rows = await db<Array<{ id: string }>>`
      SELECT sm.id FROM selected_memories sm
      WHERE sm.contact_id = ${scope.contactId}::uuid
        AND EXISTS (SELECT 1 FROM workspace_contacts wc
                    WHERE wc.contact_id = sm.contact_id AND wc.workspace_id = ${scope.workspaceId}::uuid)
        AND sm.embedding_state = 'dead_letter' AND sm.embedding IS NULL
        AND sm.status IN ('accepted', 'active')
        AND sm.embedding_last_error LIKE ${'%' + CONFIG_ERROR + '%'}
        AND sm.embedding_last_error NOT LIKE ${MARKER + '%'}
      ORDER BY sm.created_at, sm.id LIMIT ${limit}`;
    return { mode: 'dry_run', memory_ids: rows.map((row) => row.id) };
  }
  const rows = await db<Array<{ id: string }>>`
    WITH picked AS (
      SELECT sm.id FROM selected_memories sm
      WHERE sm.contact_id = ${scope.contactId}::uuid
        AND EXISTS (SELECT 1 FROM workspace_contacts wc
                    WHERE wc.contact_id = sm.contact_id AND wc.workspace_id = ${scope.workspaceId}::uuid)
        AND sm.embedding_state = 'dead_letter' AND sm.embedding IS NULL
        AND sm.status IN ('accepted', 'active')
        AND sm.embedding_last_error LIKE ${'%' + CONFIG_ERROR + '%'}
        AND sm.embedding_last_error NOT LIKE ${MARKER + '%'}
      ORDER BY sm.created_at, sm.id LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    UPDATE selected_memories sm
    SET embedding_state = 'failed_retryable',
        embedding_attempts = 0,
        embedding_available_at = now(),
        embedding_last_error = ${MARKER} || sm.embedding_attempts::text || ':' || sm.embedding_last_error,
        embedding_updated_at = now()
    FROM picked WHERE sm.id = picked.id
    RETURNING sm.id`;
  return { mode: 'applied', memory_ids: rows.map((row) => row.id) };
}

/** Puts back to dead_letter the rows revived above that no worker has picked up yet. */
export async function revertRevivedMemoryEmbeddings(
  db: DbClient,
  scope: MemoryRecoveryScope,
): Promise<MemoryRecoveryResult> {
  const limit = bound(scope.limit);
  if (scope.dryRun !== false) {
    const rows = await db<Array<{ id: string }>>`
      SELECT sm.id FROM selected_memories sm
      WHERE sm.contact_id = ${scope.contactId}::uuid
        AND EXISTS (SELECT 1 FROM workspace_contacts wc
                    WHERE wc.contact_id = sm.contact_id AND wc.workspace_id = ${scope.workspaceId}::uuid)
        AND sm.embedding_state = 'failed_retryable' AND sm.embedding IS NULL
        AND sm.embedding_last_error LIKE ${MARKER + '%'}
      ORDER BY sm.created_at, sm.id LIMIT ${limit}`;
    return { mode: 'dry_run', memory_ids: rows.map((row) => row.id) };
  }
  const rows = await db<Array<{ id: string }>>`
    WITH picked AS (
      SELECT sm.id FROM selected_memories sm
      WHERE sm.contact_id = ${scope.contactId}::uuid
        AND EXISTS (SELECT 1 FROM workspace_contacts wc
                    WHERE wc.contact_id = sm.contact_id AND wc.workspace_id = ${scope.workspaceId}::uuid)
        AND sm.embedding_state = 'failed_retryable' AND sm.embedding IS NULL
        AND sm.embedding_last_error LIKE ${MARKER + '%'}
      ORDER BY sm.created_at, sm.id LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    UPDATE selected_memories sm
    SET embedding_state = 'dead_letter',
        embedding_attempts = split_part(sm.embedding_last_error, ':', 2)::int,
        embedding_last_error = substr(sm.embedding_last_error,
          length(${MARKER}) + length(split_part(sm.embedding_last_error, ':', 2)) + 2),
        embedding_updated_at = now()
    FROM picked WHERE sm.id = picked.id
    RETURNING sm.id`;
  return { mode: 'applied', memory_ids: rows.map((row) => row.id) };
}
