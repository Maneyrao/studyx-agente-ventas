import type { DbClient } from '@/lib/db/types';
import { logger } from '@/lib/observability/structured-log';
/** Stamps "this cron ran just now". Never throws: a heartbeat must not break the job it observes. */
export async function recordCronHeartbeat(name: string, db?: DbClient): Promise<void> {
  try {
    const client = db ?? (await import('@/lib/db/orchestrator')).sql;
    await client`INSERT INTO studyx_private.cron_runs(name) VALUES(${name})
      ON CONFLICT (name) DO UPDATE SET last_started_at=clock_timestamp(), run_count=studyx_private.cron_runs.run_count+1`;
  } catch { logger.warn({ event: 'cron.heartbeat_failed', cron: name }); }
}
