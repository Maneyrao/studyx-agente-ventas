import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import { loadWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';
import { loadDeploymentLine } from '../domain/deployment-line';

export type StaleBatchSweep = { completed: number; abandoned: number; stuck: number };

/**
 * Meta direct batches whose lease expired and whose capture jobs are all terminal either finished
 * (a decision exists), were superseded by a newer decided batch, or are counted as stuck and left
 * untouched for an operator. Bounded; never touches a batch a live job could still finish.
 */
export async function sweepStaleWhatsAppBatches(options: { workspaceId?: string; limit?: number; db?: DbClient } = {}): Promise<StaleBatchSweep> {
  const counts: StaleBatchSweep = { completed: 0, abandoned: 0, stuck: 0 };
  const workspaceId = options.workspaceId ?? loadWhatsAppPilotScope()?.workspaceId;
  if (!workspaceId || process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return counts;
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const rows = await (options.db ?? sql)<Array<{ action: string }>>`
    SELECT action FROM sweep_stale_whatsapp_batches(${workspaceId}::uuid, ${limit}::integer, ${loadDeploymentLine().phoneNumberId}::text)`;
  for (const row of rows) {
    if (row.action === 'completed' || row.action === 'abandoned' || row.action === 'stuck') counts[row.action]++;
  }
  return counts;
}
