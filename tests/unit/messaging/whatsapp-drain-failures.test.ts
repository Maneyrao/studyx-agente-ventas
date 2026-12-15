import { afterEach, describe, expect, it, vi } from 'vitest';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { logger } from '@/lib/observability/structured-log';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';

const job: WhatsAppInboxJob = { captureId: 'c1', token: 't1', kind: 'message', attempts: 1, expectedRevision: 1, decisionId: null,
  scope: { workspaceId: 'w', wabaId: 'waba', phoneNumberId: 'phone' } };
function jobsFor(claim: () => Promise<WhatsAppInboxJob | null>) {
  return { claim, claimWork: claim, finish: vi.fn(), retry: vi.fn().mockResolvedValue(true), nextDueInMs: vi.fn().mockResolvedValue(null) };
}
const drain = (jobs: ReturnType<typeof jobsFor>, processCapture: () => Promise<never>) =>
  drainWhatsAppInbox({ enabled: true, jobs, processCapture, processStatus: vi.fn(), deadlineMs: 45_000, workerId: 'w1' });
afterEach(() => vi.restoreAllMocks());

describe('drain failure accounting (C-09)', () => {
  it.each(['ORCHESTRATOR_DATABASE_UNAVAILABLE', 'WHATSAPP_JOB_DEADLINE'])('%s waits and is not counted as a job failure', async code => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const jobs = jobsFor(vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null));
    const counts = await drain(jobs, async () => { throw new Error(code); });
    expect(jobs.retry).toHaveBeenCalledOnce();
    const [settled, retryAfterMs, held] = jobs.retry.mock.calls[0];
    expect(settled).toMatchObject({ captureId: 'c1', resultReason: code });
    expect(retryAfterMs).toBeGreaterThan(0); expect(held ?? false).toBe(false);
    expect(counts.failed).toBe(0);
  });
  it('still counts any other error as a failure', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const jobs = jobsFor(vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null));
    const counts = await drain(jobs, async () => { throw new Error('SOMETHING_DETERMINISTIC'); });
    expect(jobs.retry).toHaveBeenCalledWith(expect.objectContaining({ resultReason: 'SOMETHING_DETERMINISTIC' }), undefined);
    expect(counts.failed).toBe(1);
  });
  it('a failing claim ends this drain quietly instead of aborting it with an exception', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const jobs = jobsFor(vi.fn().mockRejectedValue(new Error('ORCHESTRATOR_DATABASE_UNAVAILABLE')));
    const counts = await drain(jobs, async () => { throw new Error('unreachable'); });
    expect(counts.claimed).toBe(0); expect(counts.failed).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'whatsapp.inbox.claim_failed', reason: 'ORCHESTRATOR_DATABASE_UNAVAILABLE' }));
  });
});
