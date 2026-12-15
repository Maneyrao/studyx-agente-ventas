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

  it('runs the payment projection sweep on the 5-minute tick and isolates its failure (C-22)', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const swept = { candidates: 1, projected: 1, skipped: 0 };
    const paymentProjectionSweep = vi.fn(async () => swept);
    const base = { enrollment: async () => result, sandboxReconciler: async () => null, postSaleDispatch: async () => null };
    expect(await runBackgroundJobs({ now: onTheFive, ...base, paymentProjectionSweep })).toMatchObject({ payment_projection_sweep: swept });
    await runBackgroundJobs({ now: offTheFive, ...base, paymentProjectionSweep });
    expect(paymentProjectionSweep).toHaveBeenCalledOnce();
    const failing = vi.fn(async () => { throw new Error('DB_DOWN'); });
    await expect(runBackgroundJobs({ now: onTheFive, ...base, paymentProjectionSweep: failing })).resolves.toBeDefined();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.payment_projection_sweep_failed' }));
    error.mockRestore();
  });

  it('dispatches pending post-sale notifications on the 5-minute tick after enrollment', async () => {
    const order: string[] = [];
    const enrollment = vi.fn(async () => { order.push('enrollment'); return result; });
    const postSaleDispatch = vi.fn(async () => { order.push('post_sale'); return { dispatched: 2 }; });
    const out = await runBackgroundJobs({ now: onTheFive, enrollment, sandboxReconciler: async () => null, postSaleDispatch });
    expect(out.post_sale_dispatch).toEqual({ dispatched: 2 });
    expect(order).toEqual(['enrollment', 'post_sale']);
    await runBackgroundJobs({ now: offTheFive, enrollment, sandboxReconciler: async () => null, postSaleDispatch });
    expect(postSaleDispatch).toHaveBeenCalledOnce();
  });

  it('skips post-sale dispatch when less than 30 s remain and isolates its failure', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const postSaleDispatch = vi.fn(async () => ({ dispatched: 0 }));
    await runBackgroundJobs({ now: onTheFive, clock: () => 0, deadlineAt: 29_000, enrollment: async () => result, sandboxReconciler: async () => null, postSaleDispatch });
    expect(postSaleDispatch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.background_skipped', job: 'post_sale_dispatch' }));
    const failing = vi.fn(async () => { throw new Error('META_DOWN'); });
    await expect(runBackgroundJobs({ now: onTheFive, enrollment: async () => result, sandboxReconciler: async () => null, postSaleDispatch: failing })).resolves.toBeDefined();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.post_sale_dispatch_failed' }));
    warn.mockRestore(); error.mockRestore();
  });

  it('gives post-sale dispatch a budget that requires 20 s before the route deadline', async () => {
    let now = 0;
    let budget: (() => boolean) | undefined;
    const postSaleDispatch = vi.fn(async (b: { hasBudget: () => boolean }) => { budget = b.hasBudget; return null; });
    await runBackgroundJobs({ now: onTheFive, clock: () => now, deadlineAt: 60_000, enrollment: async () => result, sandboxReconciler: async () => null, postSaleDispatch });
    expect(budget!()).toBe(true);
    now = 40_000;
    expect(budget!()).toBe(true);
    now = 40_001;
    expect(budget!()).toBe(false);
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
