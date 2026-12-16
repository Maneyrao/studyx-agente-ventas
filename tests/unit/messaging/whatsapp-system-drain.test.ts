import { describe, expect, it, vi } from 'vitest';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { laneOn, systemLaneEnabled } from '@/features/messaging/domain/whatsapp-system-lane';
import type { WhatsAppSystemJob, WhatsAppSystemSettlement } from '@/features/messaging/ports/whatsapp-inbox-jobs';

const system = (over: Partial<WhatsAppSystemJob> = {}): WhatsAppSystemJob => ({
  systemJobId: 'job', scope: { workspaceId: 'w', wabaId: 'a', phoneNumberId: 'p' }, kind: 'chat_followup', token: 't', attempts: 1,
  expectedRevision: 1, chatKey: 'k', contactId: 'c', ledgerId: 'l', idempotencyKey: 'i', payload: {}, expectedRoute: null,
  composedAfter: new Date(0), quietPolicy: 'none', windowExpiresAt: null, notAfter: null, failureCount: 0, ...over });
const completed: WhatsAppSystemSettlement = { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' };
function lane(job: WhatsAppSystemJob, changed = true) {
  const order: string[] = [];
  const jobs = { claim: vi.fn(), claimWork: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null), finish: vi.fn(), retry: vi.fn(),
    nextDueInMs: vi.fn().mockResolvedValue(null), settleSystem: vi.fn(async () => { order.push('settle'); return changed; }) };
  return { jobs, order };
}
const base = { enabled: true, workerId: 'test', deadlineMs: 1000, sleep: async () => undefined };

describe('system lane flag', () => {
  it('drains whenever execution is not killed, with or without any writer flag, so queued jobs never strand', () => {
    expect(systemLaneEnabled({})).toBe(true);
    expect(systemLaneEnabled({ STUDYX_LANE_CHAT_FOLLOWUP: 'false' })).toBe(true);
    expect(systemLaneEnabled({ STUDYX_LANE_CHAT_FOLLOWUP: 'true' })).toBe(true);
    expect(systemLaneEnabled({ STUDYX_SYSTEM_JOBS_EXECUTION: 'on' })).toBe(true);
    expect(systemLaneEnabled({ STUDYX_LANE_CHAT_FOLLOWUP: 'true', STUDYX_SYSTEM_JOBS_EXECUTION: 'off' })).toBe(false);
  });
  it('lets a writer onto the lane only with its own flag and the kill switch not engaged', () => {
    expect(laneOn('CHAT_FOLLOWUP', {})).toBe(false);
    expect(laneOn('CHAT_FOLLOWUP', { STUDYX_LANE_CHAT_FOLLOWUP: 'true' })).toBe(true);
    expect(laneOn('CHAT_FOLLOWUP', { STUDYX_LANE_CHAT_FOLLOWUP: ' TRUE ' })).toBe(true);
    expect(laneOn('CHAT_FOLLOWUP', { STUDYX_LANE_POST_SALE: 'true' })).toBe(false);
    expect(laneOn('CHAT_FOLLOWUP', { STUDYX_LANE_CHAT_FOLLOWUP: 'true', STUDYX_SYSTEM_JOBS_EXECUTION: 'off' })).toBe(false);
  });
});

describe('system job drain', () => {
  it('claims system jobs with a lease no longer than the invocation budget plus a margin, capped at a minute', async () => {
    const { jobs } = lane(system());
    await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => completed, deadlineMs: 45_000 });
    const [, turnLease, systemLease] = jobs.claimWork.mock.calls[0];
    // A turn lease may never outlive the function (60 s): same formula as the system lane.
    expect(turnLease).toBe(systemLease);
    expect(turnLease).toBeLessThanOrEqual(60_000);
    expect(systemLease).toBeGreaterThan(30_000); expect(systemLease).toBeLessThanOrEqual(60_000);
  });
  it('tells the ledger only after the job settlement was stored', async () => {
    const { jobs, order } = lane(system());
    const settler = vi.fn(async () => { order.push('ledger'); });
    const counts = await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => completed, settlers: { chat_followup: settler } });
    expect(order).toEqual(['settle', 'ledger']);
    expect(settler).toHaveBeenCalledWith(expect.objectContaining({ systemJobId: 'job' }), completed);
    expect(counts).toMatchObject({ completed: 1, stale: 0 });
  });
  it('leaves the ledger alone when the lease was lost', async () => {
    const { jobs } = lane(system(), false);
    const settler = vi.fn();
    const counts = await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => completed, settlers: { chat_followup: settler } });
    expect(settler).not.toHaveBeenCalled();
    expect(counts.stale).toBe(1);
  });
  it('does not tell the ledger about a held job', async () => {
    const { jobs } = lane(system());
    const settler = vi.fn();
    await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => ({ state: 'held', reason: 'LOGICAL_SEND_UNCERTAIN', classification: 'held' }),
      settlers: { chat_followup: settler } });
    expect(settler).not.toHaveBeenCalled();
  });
  it('tells the ledger the final word when a thrown handler error kills the job on its last attempt', async () => {
    const { jobs } = lane(system({ failureCount: 7 }));
    const settler = vi.fn(async () => undefined);
    const counts = await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => { throw new Error('boom'); }, settlers: { chat_followup: settler } });
    expect(counts.failed).toBe(1);
    expect(jobs.settleSystem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ state: 'pending', classification: 'failed_transient' }));
    expect(settler).toHaveBeenCalledWith(expect.anything(), { state: 'dead', reason: 'WHATSAPP_SYSTEM_JOB_FAILED', classification: 'failed_final' });
  });
  it('tells the ledger when a transient result is promoted to dead', async () => {
    const { jobs } = lane(system({ failureCount: 7 }));
    const settler = vi.fn(async () => undefined);
    await drainWhatsAppInbox({ ...base, jobs, settlers: { chat_followup: settler },
      processSystem: async () => ({ state: 'pending', reason: 'WHATSAPP_429', classification: 'failed_transient', retryAt: new Date() }) });
    expect(settler).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ state: 'dead', classification: 'failed_final' }));
  });
  it('retries a failing settler, counts the failure and never swallows it silently', async () => {
    const { jobs } = lane(system());
    const settler = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(undefined);
    expect((await drainWhatsAppInbox({ ...base, jobs, processSystem: async () => completed, settlers: { chat_followup: settler } })).failed).toBe(0);
    expect(settler).toHaveBeenCalledTimes(2);
    const { jobs: jobs2 } = lane(system());
    const dead = vi.fn().mockRejectedValue(new Error('db down'));
    expect((await drainWhatsAppInbox({ ...base, jobs: jobs2, processSystem: async () => completed, settlers: { chat_followup: dead } })).failed).toBe(1);
    expect(dead).toHaveBeenCalledTimes(3);
  });
  it('flags the job when its settler exhausts the retries, then a later drain re-runs it', async () => {
    const { jobs } = lane(system());
    const markSettlerPending = vi.fn(async () => undefined);
    const dead = vi.fn().mockRejectedValue(new Error('db down'));
    await drainWhatsAppInbox({ ...base, jobs: { ...jobs, markSettlerPending }, processSystem: async () => completed, settlers: { chat_followup: dead } });
    expect(markSettlerPending).toHaveBeenCalledWith(expect.objectContaining({ systemJobId: 'job' }), true);
    // Next drain: the sweep hands the terminal job back before any claim.
    const order: string[] = [];
    const sweepJobs = { claim: vi.fn(), claimWork: vi.fn(async () => { order.push('claim'); return null; }), finish: vi.fn(), retry: vi.fn(),
      nextDueInMs: vi.fn().mockResolvedValue(null), settleSystem: vi.fn(),
      settlerPendingJobs: vi.fn(async () => [{ job: system(), settlement: completed }]),
      markSettlerPending: vi.fn(async (_job: WhatsAppSystemJob, pending: boolean) => { order.push(`flag:${pending}`); }) };
    const healed = vi.fn(async () => { order.push('settler'); });
    await drainWhatsAppInbox({ ...base, jobs: sweepJobs, settlers: { chat_followup: healed } });
    expect(sweepJobs.settlerPendingJobs).toHaveBeenCalledWith(20);
    expect(healed).toHaveBeenCalledWith(expect.objectContaining({ systemJobId: 'job' }), completed);
    expect(order).toEqual(['settler', 'claim']);
    expect(sweepJobs.markSettlerPending).not.toHaveBeenCalled();
  });
  it('flags the job again when the swept settler still fails', async () => {
    const markSettlerPending = vi.fn(async () => undefined);
    const jobs = { claim: vi.fn(), claimWork: vi.fn().mockResolvedValue(null), finish: vi.fn(), retry: vi.fn(), nextDueInMs: vi.fn().mockResolvedValue(null),
      settleSystem: vi.fn(), markSettlerPending, settlerPendingJobs: vi.fn(async () => [{ job: system(), settlement: completed }]) };
    await drainWhatsAppInbox({ ...base, jobs, settlers: { chat_followup: vi.fn().mockRejectedValue(new Error('still down')) } });
    expect(markSettlerPending).toHaveBeenCalledWith(expect.objectContaining({ systemJobId: 'job' }), true);
  });
});
