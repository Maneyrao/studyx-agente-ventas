import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { recordTurnAttemptDiagnostics } from '@/features/messaging/adapters/turn-attempt-diagnostics';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });
const base = () => ({ captureId: randomUUID(), batchId: randomUUID(), turnId: randomUUID(), inboxAttempt: 2, jobToken: randomUUID(),
  outcome: 'waiting', reasonCode: 'TURN_NOT_COMMITTED', stageMs: { claim_context_ms: 812.4, run_ms: 30_100, total_ms: 31_000 },
  rejectionCodes: [] as string[], rejectionSubjects: [] as string[], failureCodes: [] as string[] });
run('turn attempt diagnostics', () => {
  it('records a deterministic policy rejection with its normalized subjects and a hashed token, no text', async () => {
    const row = { ...base(), rejectionCodes: ['ACTION_NOT_AUTHORIZED'], rejectionSubjects: ['send_payment_link', 'payment_contact_confirmation_required'],
      failureCodes: ['PAYMENT_CONTACT_CONFIRMATION_REQUIRED', 'Cuesta USD 25 hoy, te llamo'] };
    await recordTurnAttemptDiagnostics(db!, row);
    const [saved] = await db!`SELECT * FROM studyx_private.turn_attempt_diagnostics WHERE capture_id=${row.captureId}::uuid`;
    expect(saved.rejection_codes).toEqual(['ACTION_NOT_AUTHORIZED']);
    expect(saved.rejection_subjects).toEqual(['send_payment_link', 'payment_contact_confirmation_required']);
    expect(saved.failure_codes).toEqual(['PAYMENT_CONTACT_CONFIRMATION_REQUIRED']);
    expect(saved.job_token_hash).toHaveLength(32); expect(saved.job_token_hash).not.toContain(row.jobToken);
    expect(saved.stage_ms).toMatchObject({ claim_context_ms: 812, run_ms: 30_100 });
  });
  it('records a timeout and a 402 as failure codes', async () => {
    const row = { ...base(), outcome: 'error', failureCodes: ['TimeoutError', 'BRAIN_DEEPSEEK_HTTP_402'] };
    await recordTurnAttemptDiagnostics(db!, row);
    const [saved] = await db!`SELECT failure_codes,outcome FROM studyx_private.turn_attempt_diagnostics WHERE capture_id=${row.captureId}::uuid`;
    expect(saved.failure_codes).toEqual(['TimeoutError', 'BRAIN_DEEPSEEK_HTTP_402']); expect(saved.outcome).toBe('error');
  });
  it('never throws into the turn when the write fails, and purges rows older than the retention', async () => {
    await expect(recordTurnAttemptDiagnostics(db!, { ...base(), captureId: 'not-a-uuid' })).resolves.toBeUndefined();
    const old = base(); await recordTurnAttemptDiagnostics(db!, old);
    await db!`UPDATE studyx_private.turn_attempt_diagnostics SET created_at = now() - interval '31 days' WHERE capture_id=${old.captureId}::uuid`;
    const [{ n }] = await db!`SELECT studyx_private.turn_attempt_diagnostics_purge(30, 1000) AS n`;
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await db!`SELECT 1 FROM studyx_private.turn_attempt_diagnostics WHERE capture_id=${old.captureId}::uuid`).toHaveLength(0);
  });
});
