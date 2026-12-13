import { describe, expect, it, vi } from 'vitest';
import { BACKGROUND_RESERVE_MS, runBackgroundJobs } from '@/app/api/cron/call-appointments/background-jobs';
import { logger } from '@/lib/observability/structured-log';

const result = { enabled: true, claimed: 1, completed: 1, retried: 0, skipped: 0, dead_lettered: 0, lease_lost: 0 };
const reconciled = { candidates: 2, matched: 1, recovered: 1, email_mismatch: 0, errors: 0 };
const onTheFive = () => new Date('2026-12-13T10:05:10Z');
const offTheFive = () => new Date('2026-12-13T10:06:10Z');

describe('call-appointments background jobs', () => {
  it('runs the Central enrollment worker only on the 5-minute tick', async () => {
    const enrollment = vi.fn(async () => result);
    const sandboxReconciler = vi.fn(async () => reconciled);
    expect(await runBackgroundJobs({ now: offTheFive, enrollment, sandboxReconciler })).toEqual({});
    expect(enrollment).not.toHaveBeenCalled();
    expect(sandboxReconciler).not.toHaveBeenCalled();
    expect(await runBackgroundJobs({ now: onTheFive, enrollment, sandboxReconciler }))
      .toEqual({ central_enrollment: result, sandbox_payment_reconciler: reconciled });
    expect(enrollment).toHaveBeenCalledOnce();
    expect(sandboxReconciler).toHaveBeenCalledOnce();
  });

  it('omits the result when enrollment is disabled', async () => {
    const enrollment = vi.fn(async () => ({ ...result, enabled: false }));
    expect(await runBackgroundJobs({ now: onTheFive, enrollment, sandboxReconciler: async () => null })).toEqual({});
  });

  it('isolates a failing worker so it never throws into the appointments work', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const enrollment = vi.fn(async () => { throw new Error('CENTRAL_DOWN'); });
    const sandboxReconciler = vi.fn(async () => { throw new Error('STRIPE_DOWN'); });
    await expect(runBackgroundJobs({ now: onTheFive, enrollment, sandboxReconciler })).resolves.toEqual({});
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.central_enrollment_failed' }));
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.sandbox_reconciler_failed' }));
    error.mockRestore();
  });

  describe('route deadline budget', () => {
    it('bounds the enrollment worker deadline by the time left and never exceeds 55 s', async () => {
      const enrollment = vi.fn(async () => result);
      await runBackgroundJobs({ now: onTheFive, deadlineAt: 100_000, clock: () => 70_000, enrollment, sandboxReconciler: async () => null });
      expect(enrollment).toHaveBeenCalledWith({ deadline_ms: 30_000 });
      enrollment.mockClear();
      await runBackgroundJobs({ now: onTheFive, deadlineAt: 200_000, clock: () => 0, enrollment, sandboxReconciler: async () => null });
      expect(enrollment).toHaveBeenCalledWith({ deadline_ms: 55_000 });
    });

    it('starts no new work with less than the reserve left', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const enrollment = vi.fn(async () => result);
      const sandboxReconciler = vi.fn(async () => reconciled);
      const out = await runBackgroundJobs({ now: onTheFive, deadlineAt: 60_000, clock: () => 60_000 - BACKGROUND_RESERVE_MS + 1, enrollment, sandboxReconciler });
      expect(out).toEqual({});
      expect(enrollment).not.toHaveBeenCalled();
      expect(sandboxReconciler).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.background_skipped' }));
      warn.mockRestore();
    });

    it('skips the reconciler when enrollment consumed the budget, and exposes a live budget check', async () => {
      let time = 0;
      const enrollment = vi.fn(async () => { time = 50_000; return result; });
      const sandboxReconciler = vi.fn(async () => reconciled);
      const out = await runBackgroundJobs({ now: onTheFive, deadlineAt: 60_000, clock: () => time, enrollment, sandboxReconciler });
      expect(out).toEqual({ central_enrollment: result });
      expect(sandboxReconciler).not.toHaveBeenCalled();
      time = 0;
      const seen: boolean[] = [];
      await runBackgroundJobs({ now: onTheFive, deadlineAt: 60_000, clock: () => time, enrollment: async () => ({ ...result, enabled: false }),
        sandboxReconciler: async ({ hasBudget }) => { seen.push(hasBudget()); time = 50_000; seen.push(hasBudget()); return reconciled; } });
      expect(seen).toEqual([true, false]);
    });
  });
});
