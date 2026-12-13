import { describe, expect, it, vi } from 'vitest';
import { runBackgroundJobs } from '@/app/api/cron/call-appointments/background-jobs';
import { logger } from '@/lib/observability/structured-log';

const result = { enabled: true, claimed: 1, completed: 1, retried: 0, skipped: 0, dead_lettered: 0, lease_lost: 0 };
const onTheFive = () => new Date('2026-12-13T10:05:10Z');
const offTheFive = () => new Date('2026-12-13T10:06:10Z');

describe('call-appointments background jobs', () => {
  it('runs the Central enrollment worker only on the 5-minute tick', async () => {
    const enrollment = vi.fn(async () => result);
    expect(await runBackgroundJobs({ now: offTheFive, enrollment })).toEqual({});
    expect(enrollment).not.toHaveBeenCalled();
    expect(await runBackgroundJobs({ now: onTheFive, enrollment })).toEqual({ central_enrollment: result });
    expect(enrollment).toHaveBeenCalledOnce();
  });

  it('omits the result when enrollment is disabled', async () => {
    const enrollment = vi.fn(async () => ({ ...result, enabled: false }));
    expect(await runBackgroundJobs({ now: onTheFive, enrollment })).toEqual({});
  });

  it('isolates a failing worker so it never throws into the appointments work', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const enrollment = vi.fn(async () => { throw new Error('CENTRAL_DOWN'); });
    await expect(runBackgroundJobs({ now: onTheFive, enrollment })).resolves.toEqual({});
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'cron.call_appointments.central_enrollment_failed' }));
    error.mockRestore();
  });
});
