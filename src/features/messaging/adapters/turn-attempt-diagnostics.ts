import { createHash } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { logger } from '@/lib/observability/structured-log';

export interface TurnAttemptDiagnostics {
  captureId: string; batchId: string | null; turnId: string | null; inboxAttempt: number | null; jobToken: string;
  outcome: string; reasonCode: string | null; stageMs: Record<string, number>;
  rejectionCodes: readonly string[]; rejectionSubjects: readonly string[]; failureCodes: readonly string[];
}
const CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u;
const codes = (values: readonly string[]) => [...new Set(values.filter(value => CODE.test(value)))].slice(0, 20);
const stages = (values: Record<string, number>) => Object.fromEntries(Object.entries(values)
  .filter(([key, value]) => /^[a-z_]{1,40}$/u.test(key) && Number.isFinite(value) && value >= 0).map(([key, value]) => [key, Math.round(value)]));

/** Best effort: a diagnostics failure never changes the turn. Only codes, durations and a token hash are stored. */
export async function recordTurnAttemptDiagnostics(db: DbClient, row: TurnAttemptDiagnostics): Promise<void> {
  try {
    const reason = row.reasonCode && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(row.reasonCode) ? row.reasonCode : null;
    const outcome = /^[a-z_]{1,40}$/u.test(row.outcome) ? row.outcome : 'unknown';
    const hash = createHash('sha256').update(row.jobToken).digest('hex').slice(0, 32);
    await db`INSERT INTO studyx_private.turn_attempt_diagnostics(capture_id,batch_id,turn_id,inbox_attempt,job_token_hash,outcome,reason_code,
        stage_ms,rejection_codes,rejection_subjects,failure_codes)
      VALUES(${row.captureId}::uuid,${row.batchId}::uuid,${row.turnId}::uuid,${row.inboxAttempt},${hash},${outcome},${reason},
        ${db.json(stages(row.stageMs))},${codes(row.rejectionCodes)}::text[],${codes(row.rejectionSubjects)}::text[],${codes(row.failureCodes)}::text[])`;
  } catch (error) {
    logger.warn({ event: 'whatsapp.direct.attempt_diagnostics_failed', reason: error instanceof Error ? error.name.slice(0, 40) : 'UNKNOWN' });
  }
}
