import { describe, expect, it, vi } from 'vitest';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';
const job: WhatsAppInboxJob = { captureId: 'capture', token: 'token', kind: 'message', attempts: 1,
  expectedRevision: 1, decisionId: 'confirmed', scope: { workspaceId: 'workspace', wabaId: 'waba', phoneNumberId: 'phone' } };
describe('direct inbox drain', () => {
  it('does not touch pending jobs when disabled', async () => {
    const claim = vi.fn();
    expect((await drainWhatsAppInbox({ enabled: false, jobs: { claim, finish: vi.fn(), retry: vi.fn(), nextDueInMs: vi.fn() },
      processCapture: vi.fn(), processStatus: vi.fn(), limit: 2, deadlineMs: 100, workerId: 'test' })).claimed).toBe(0);
    expect(claim).not.toHaveBeenCalled();
  });
  it('passes a confirmed decision to recovery and completes only with its token', async () => {
    const jobs = { claim: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null), finish: vi.fn().mockResolvedValue(true), retry: vi.fn(), nextDueInMs: vi.fn().mockResolvedValue(null) };
    const processCapture = vi.fn().mockResolvedValue({ outcome: 'done',decisionId:'committed-new' });
    expect((await drainWhatsAppInbox({ enabled: true, jobs, processCapture, processStatus: vi.fn(), limit: 2, deadlineMs: 1000, workerId: 'test' })).completed).toBe(1);
    expect(processCapture).toHaveBeenCalledWith(expect.objectContaining({ ...job, deadlineAt: expect.any(Number) }));
    expect(jobs.finish).toHaveBeenCalledWith(expect.objectContaining({...job,decisionId:'committed-new',resultReason:'PROCESSING_COMPLETED'}));
  });
  it('backs off failed processing without completing', async () => {
    const jobs = { claim: vi.fn().mockResolvedValue(job), finish: vi.fn(), retry: vi.fn().mockResolvedValue(true), nextDueInMs: vi.fn().mockResolvedValue(null) };
    const result = await drainWhatsAppInbox({ enabled: true, jobs, processCapture: vi.fn().mockRejectedValue(new Error('offline')),
      processStatus: vi.fn(), limit: 1, deadlineMs: 1000, workerId: 'test' });
    expect(result.failed).toBe(1);
    expect(jobs.retry).toHaveBeenCalledWith(expect.objectContaining({...job,resultReason:'WHATSAPP_PROCESSING_FAILED'}), undefined);
    expect(jobs.finish).not.toHaveBeenCalled();
  });
  it('persists a superseded reason and counts rejected settlement without completing stale work', async () => {
    const jobs = { claim: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null), finish: vi.fn(), retry: vi.fn().mockResolvedValue(false), nextDueInMs: vi.fn().mockResolvedValue(null) };
    const result = await drainWhatsAppInbox({ enabled: true, jobs, processCapture: vi.fn().mockResolvedValue({
      outcome: 'held', reason: 'WHATSAPP_NEWER_INBOUND', classification: 'superseded' }), processStatus: vi.fn(), deadlineMs: 1000 });
    expect(result).toMatchObject({ stale: 1, completed: 0 });
    expect(jobs.retry).toHaveBeenCalledWith(expect.objectContaining({ resultReason: 'WHATSAPP_NEWER_INBOUND', resultKind: 'superseded' }), 0, true);
    expect(jobs.finish).not.toHaveBeenCalled();
  });

});
