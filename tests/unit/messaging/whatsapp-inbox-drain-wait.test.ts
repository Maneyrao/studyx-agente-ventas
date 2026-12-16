import { describe, expect, it, vi } from 'vitest';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import type { WhatsAppInboxJob, WhatsAppInboxJobs, WhatsAppInboxProcessResult } from '@/features/messaging/ports/whatsapp-inbox-jobs';

/** In-memory queue on a virtual clock: mirrors next_attempt_at / lease semantics of the SQL functions. */
class VirtualQueue implements WhatsAppInboxJobs {
  t = 0;
  readonly rows = new Map<string, { dueAt: number; state: 'pending' | 'leased' | 'completed'; leaseUntil: number }>();
  /** Chats held by another live consumer: due but not claimable here. */
  readonly blocked = new Set<string>();
  add(id: string, dueAt = this.t) { this.rows.set(id, { dueAt, state: 'pending', leaseUntil: 0 }); }
  async claim(_worker: string, leaseMs: number): Promise<WhatsAppInboxJob | null> {
    for (const [id, row] of this.rows) {
      if (row.state === 'completed' || this.blocked.has(id) || row.dueAt > this.t || row.leaseUntil > this.t) continue;
      row.state = 'leased'; row.leaseUntil = this.t + leaseMs;
      return { captureId: id, token: `${id}-token`, kind: 'message', attempts: 1, expectedRevision: 1, decisionId: null,
        scope: { workspaceId: 'w', wabaId: 'waba', phoneNumberId: 'phone' } };
    }
    return null;
  }
  async finish(job: WhatsAppInboxJob) { this.rows.get(job.captureId)!.state = 'completed'; return true; }
  async retry(job: WhatsAppInboxJob, retryAfterMs = 0) {
    const row = this.rows.get(job.captureId)!;
    row.state = 'pending'; row.leaseUntil = 0; row.dueAt = this.t + Math.max(1, retryAfterMs);
    return true;
  }
  async nextDueInMs() {
    const due = [...this.rows.values()].filter(r => r.state !== 'completed').map(r => Math.max(r.dueAt, r.leaseUntil));
    return due.length ? Math.max(0, Math.min(...due) - this.t) : null;
  }
  clock() { return { now: () => this.t, sleep: vi.fn(async (ms: number) => { this.t += ms; }) }; }
}

/** Batch window: closes 5 s after the last message, 15 s after the first at most. */
function batchProcessor(queue: VirtualQueue, firstAt: number, lastAt: () => number) {
  return vi.fn(async (): Promise<WhatsAppInboxProcessResult> => {
    const closesAt = Math.min(lastAt() + 5_000, firstAt + 15_000);
    return queue.t < closesAt ? { outcome: 'waiting', retryAfterMs: closesAt - queue.t } : { outcome: 'done' };
  });
}

describe('drain wakes itself when a waiting batch window closes', () => {
  it('answers a lone message without another event and without the sweep', async () => {
    const queue = new VirtualQueue(); queue.add('m1');
    const processCapture = batchProcessor(queue, 0, () => 0);
    const { now, sleep } = queue.clock();
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture, processStatus: vi.fn(),
      deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(counts).toMatchObject({ claimed: 2, completed: 1, waits: 1 });
    expect(sleep).toHaveBeenCalledWith(5_000);
    expect(queue.rows.get('m1')!.state).toBe('completed');
  });

  it('keeps waiting while new messages extend the window, up to the 15 s cap', async () => {
    const queue = new VirtualQueue(); queue.add('m1');
    let last = 0;
    const processCapture = batchProcessor(queue, 0, () => last);
    const { now } = queue.clock();
    // A message arrives every 4 s: the window would never close without the 15 s cap.
    const sleep = vi.fn(async (ms: number) => { queue.t += ms; if (queue.t < 15_000) last = queue.t - (queue.t % 4_000); });
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture, processStatus: vi.fn(),
      deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(counts.completed).toBe(1);
    expect(queue.t).toBe(15_000);
  });

  it('does not consume the work limit while only waiting', async () => {
    const queue = new VirtualQueue(); queue.add('m1');
    const processCapture = batchProcessor(queue, 0, () => 0);
    const { now, sleep } = queue.clock();
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture, processStatus: vi.fn(),
      limit: 1, deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(counts.completed).toBe(1);
  });

  it('leaves a job due too close to the deadline for the recovery sweep', async () => {
    const queue = new VirtualQueue(); queue.add('m1', 30_000);
    const { now, sleep } = queue.clock();
    const processCapture = vi.fn();
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture, processStatus: vi.fn(),
      deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(sleep).not.toHaveBeenCalled(); expect(processCapture).not.toHaveBeenCalled();
    expect(counts).toMatchObject({ claimed: 0, waits: 0 });
    expect(queue.rows.get('m1')!.state).toBe('pending');
  });

  it('does not spin on a due job that another consumer holds', async () => {
    const queue = new VirtualQueue(); queue.add('m1'); queue.blocked.add('m1');
    const claim = vi.spyOn(queue, 'claim');
    const { now, sleep } = queue.clock();
    await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture: vi.fn(), processStatus: vi.fn(),
      deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(claim).toHaveBeenCalledTimes(2); expect(sleep).not.toHaveBeenCalled();
  });

  it('exits immediately when nothing is pending', async () => {
    const queue = new VirtualQueue();
    const { now, sleep } = queue.clock();
    const counts = await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture: vi.fn(), processStatus: vi.fn(),
      deadlineMs: 45_000, now, sleep, workerId: 'w1' });
    expect(counts.claimed).toBe(0); expect(sleep).not.toHaveBeenCalled();
  });
});

describe('a function killed at 60 s', () => {
  it('leaves its job claimable well before 70 s, not after the old 120 s lease', async () => {
    const queue = new VirtualQueue(); queue.add('m1');
    const leases: number[] = [];
    const claim = queue.claim.bind(queue);
    queue.claim = async (worker: string, leaseMs: number) => { leases.push(leaseMs); return claim(worker, leaseMs); };
    const { now, sleep } = queue.clock();
    // The function dies mid-turn: the processor never settles the job.
    const processCapture = vi.fn(async () => { throw new Error('WHATSAPP_JOB_DEADLINE_SIMULATED_KILL'); });
    queue.retry = async () => true; // a killed function cannot settle
    await drainWhatsAppInbox({ enabled: true, jobs: queue, processCapture, processStatus: vi.fn(), deadlineMs: 45_000, now, sleep, workerId: 'w1', limit: 1 });
    expect(queue.rows.get('m1')!.leaseUntil).toBeLessThanOrEqual(70_000);
    queue.t = 70_000;
    expect(await queue.claim('w2', 55_000)).not.toBeNull();
  });
});
