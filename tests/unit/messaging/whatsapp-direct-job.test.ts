import { describe, it, expect, vi } from 'vitest';
import { createDirectWhatsAppProcessors, directAgentAReadiness, directBatchLeaseMs, type DirectJobPorts } from '@/features/messaging/application/run-whatsapp-direct-job';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';
import type { ClaimedTurn } from '../../../botpress-agent/src/schemas/contracts';
const job: WhatsAppInboxJob = { captureId: 'capture', scope: { workspaceId: 'workspace', wabaId: 'waba', phoneNumberId: 'number' },
  expectedRevision: 4, kind: 'message', token: 'lease', attempts: 1, decisionId: null };
const confirmed = { decisionId: 'persisted', traceId: 'original-trace', parts: [{ id: 'authorized-part', attempt: 1 }], callId: null };
function fixture() {
  const ports: DirectJobPorts = { owns: vi.fn().mockResolvedValue(true), coalesce: vi.fn().mockResolvedValue({ batchId: 'batch' }),
    confirmed: vi.fn().mockResolvedValue(null), claim: vi.fn().mockResolvedValue({ outcome: 'claimed' } as ClaimedTurn),
    run: vi.fn().mockResolvedValue(confirmed), deliver: vi.fn().mockResolvedValue({ outcome: 'done', decisionId: confirmed.decisionId }),
    receipt: vi.fn().mockResolvedValue(undefined) };
  return { ports, processors: createDirectWhatsAppProcessors(ports) };
}
describe('direct inbox orchestration boundary', () => {
  it('starts capture typing before slow normalization and stops before replaying any outbound', async () => {
    const { ports, processors }=fixture(),stop=vi.fn();
    ports.typingCapture=vi.fn().mockResolvedValue(stop);
    ports.typing=vi.fn();
    vi.mocked(ports.confirmed).mockResolvedValue(confirmed);
    await processors.processCapture(job);
    expect(vi.mocked(ports.typingCapture).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.coalesce).mock.invocationCallOrder[0]!);
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.deliver).mock.invocationCallOrder[0]!);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(ports.typing).not.toHaveBeenCalled();
  });
  it('cancels capture typing when normalization fails without starting a model', async () => {
    const {ports,processors}=fixture(),stop=vi.fn();
    ports.typingCapture=vi.fn().mockResolvedValue(stop);
    vi.mocked(ports.coalesce).mockRejectedValue(new Error('SYNTHETIC_NORMALIZATION_FAILURE'));
    await expect(processors.processCapture(job)).rejects.toThrow('SYNTHETIC_NORMALIZATION_FAILURE');
    expect(stop).toHaveBeenCalledTimes(1);expect(ports.run).not.toHaveBeenCalled();
  });
  it('recovers a committed decision before claim or generation after a crash', async () => {
    const { ports, processors } = fixture(); vi.mocked(ports.confirmed).mockResolvedValue(confirmed);
    expect(await processors.processCapture(job)).toEqual({ outcome: 'done', decisionId: 'persisted' });
    expect(ports.claim).not.toHaveBeenCalled(); expect(ports.run).not.toHaveBeenCalled();
    expect(ports.deliver).toHaveBeenCalledWith(job, confirmed);
  });
  it('closes the batch only after delivering, and a failed close never changes the settled outcome', async () => {
    const { ports, processors } = fixture();
    ports.closeBatch = vi.fn().mockRejectedValue(new Error('CLOSE_FAILED'));
    expect(await processors.processCapture(job)).toEqual({ outcome: 'done', decisionId: 'persisted' });
    expect(ports.closeBatch).toHaveBeenCalledWith(job, 'batch');
    expect(vi.mocked(ports.deliver).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.closeBatch).mock.invocationCallOrder[0]!);
  });
  it('retries the close from an existing decision when a later job of the batch is processed', async () => {
    const { ports, processors } = fixture(); vi.mocked(ports.confirmed).mockResolvedValue(confirmed);
    ports.closeBatch = vi.fn().mockResolvedValue(undefined);
    await processors.processCapture(job);
    expect(ports.claim).not.toHaveBeenCalled(); expect(ports.closeBatch).toHaveBeenCalledWith(job, 'batch');
  });
  it('coalesces pending captures before claim and calls one shared motor', async () => {
    const { ports, processors } = fixture(); await processors.processCapture(job);
    expect(vi.mocked(ports.coalesce).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.claim).mock.invocationCallOrder[0]!);
    expect(ports.run).toHaveBeenCalledTimes(1); expect(ports.deliver).toHaveBeenCalledTimes(1);
  });
  it('uses an authoritative result committed concurrently with a losing claim', async () => {
    const { ports, processors } = fixture(); vi.mocked(ports.claim).mockResolvedValue({ outcome: 'completed' });
    vi.mocked(ports.confirmed).mockResolvedValueOnce(null).mockResolvedValueOnce(confirmed);
    expect(await processors.processCapture(job)).toMatchObject({ outcome: 'done' }); expect(ports.run).not.toHaveBeenCalled();
  });
  it('honors owner/revision changes before claim and before model initiation', async () => {
    for (const check of [1, 2, 3]) {
      const { ports, processors } = fixture(); let current = 0;
      vi.mocked(ports.owns).mockImplementation(async () => ++current !== check);
      expect(await processors.processCapture(job)).toMatchObject({ outcome: 'held', reason: 'OWNERSHIP_NOT_CONFIRMED' }); expect(ports.run).not.toHaveBeenCalled();
    }
  });
  it('signals only after winning the claim and stops before delivery, including failures', async () => {
    for (const fail of [false, true]) {
      const { ports, processors } = fixture(); const stop = vi.fn();
      ports.typing = vi.fn().mockResolvedValue(stop);
      vi.mocked(ports.claim).mockImplementation(async (_, __, onClaimed) => {
        expect(ports.typing).not.toHaveBeenCalled();
        await onClaimed();
        return { outcome: 'claimed' } as ClaimedTurn;
      });
      if (fail) vi.mocked(ports.run).mockRejectedValueOnce(new Error('generation failed'));
      if (fail) await expect(processors.processCapture(job)).rejects.toThrow('generation failed');
      else {
        await processors.processCapture(job);
        expect(stop.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.deliver).mock.invocationCallOrder[0]!);
      }
      expect(ports.typing).toHaveBeenCalledWith(job, 'batch');
      expect(stop).toHaveBeenCalledTimes(1);
    }
  });
  it('does not restart typing on a wait, completed sibling or delivery retry', async () => {
    for (const outcome of ['waiting', 'completed', 'retry']) {
      const { ports, processors } = fixture();
      ports.typing = vi.fn();
      if (outcome === 'retry') vi.mocked(ports.confirmed).mockResolvedValue(confirmed);
      else vi.mocked(ports.claim).mockResolvedValue({ outcome });
      await processors.processCapture(job);
      expect(ports.typing).not.toHaveBeenCalled();
    }
  });
  it('waits for a grouped window without generating', async () => {
    const { ports, processors } = fixture(); vi.mocked(ports.claim).mockResolvedValue({ outcome: 'waiting', retry_after_ms: 450 });
    expect(await processors.processCapture(job)).toEqual({ outcome: 'waiting', retryAfterMs: 450 }); expect(ports.run).not.toHaveBeenCalled();
  });
  it('reconciles signed historical receipts even after migration rollback', async () => {
    const { ports, processors } = fixture(); vi.mocked(ports.owns).mockResolvedValue(false);
    expect(await processors.processStatus({ ...job, kind: 'status' })).toEqual({ outcome: 'done' });
    expect(ports.receipt).toHaveBeenCalledTimes(1); expect(ports.run).not.toHaveBeenCalled();
  });
});

describe('direct technical readiness', () => {
  const configured = { AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false',
    AGENT_A_PLANNERLESS_V2: 'true', DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_MODEL: 'deepseek-v4-flash' };
  it('requires authoritative plannerless configuration before the first claim', () => {
    expect(directAgentAReadiness(configured)).toBeNull();
    for (const key of ['AGENT_A_BRAIN_V1_ENABLED', 'AGENT_A_PLANNERLESS_V2', 'DEEPSEEK_API_KEY']) {
      expect(directAgentAReadiness({ ...configured, [key]: '' })).not.toBeNull();
    }
    expect(directAgentAReadiness({ ...configured, DEEPSEEK_MODEL: 'other' })).toBe('DIRECT_MODEL_NOT_PINNED');
    expect(directAgentAReadiness({ ...configured, AGENT_A_BRAIN_V1_SHADOW: 'true' })).toBe('DIRECT_AUTHORITATIVE_BRAIN_REQUIRED');
  });
});

describe('receipt dispatch continuation', () => {
  it('keeps a receipt pending when an acknowledged call is waiting for a temporary route reservation', async () => {
    const { ports } = fixture();
    ports.receipt = vi.fn().mockResolvedValue({ outcome: 'waiting', retryAfterMs: 1000 });
    expect(await createDirectWhatsAppProcessors(ports).processStatus(job)).toEqual({ outcome: 'waiting', retryAfterMs: 1000 });
  });
});


describe('recoverable direct configuration holds', () => {
  it('keeps capture work pending before claim or model when the same owner is temporarily unavailable', async () => {
    const { ports, processors } = fixture();
    vi.mocked(ports.owns).mockRejectedValue(new Error('WHATSAPP_DIRECT_CONFIGURATION_PENDING'));
    expect(await processors.processCapture(job)).toEqual({ outcome: 'waiting', retryAfterMs: 30_000 });
    expect(ports.claim).not.toHaveBeenCalled(); expect(ports.run).not.toHaveBeenCalled();
  });
  it('keeps a reconciled receipt pending when direct settings change before dispatch', async () => {
    const { ports, processors } = fixture();
    vi.mocked(ports.receipt).mockRejectedValue(new Error('WHATSAPP_DIRECT_CONFIGURATION_PENDING'));
    expect(await processors.processStatus(job)).toEqual({ outcome: 'waiting', retryAfterMs: 30_000 });
  });
});

describe('inbox hold provenance', () => {
  it('preserves the decisive owner or revision failure without starting a model', async () => {
    for (const reason of ['WHATSAPP_ROUTE_MISSING', 'WHATSAPP_ROUTE_OWNER_CHANGED', 'WHATSAPP_ROUTE_REVISION_CHANGED', 'PILOT_SCOPE_DENIED', 'WHATSAPP_JOB_LEASE_LOST']) {
      const { ports, processors } = fixture();
      vi.mocked(ports.owns).mockResolvedValue({ owned: false, reason });
      expect(await processors.processCapture(job)).toMatchObject({ outcome: 'held', reason });
      expect(ports.coalesce).not.toHaveBeenCalled();
      expect(ports.run).not.toHaveBeenCalled();
      expect(ports.deliver).not.toHaveBeenCalled();
    }
  });
  it('fences a replaced lease after winning the batch without generating or delivering', async () => {
    const { ports, processors } = fixture();
    vi.mocked(ports.owns).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ owned: false, reason: 'WHATSAPP_JOB_LEASE_LOST' });
    expect(await processors.processCapture(job)).toMatchObject({ outcome: 'held', reason: 'WHATSAPP_JOB_LEASE_LOST' });
    expect(ports.claim).toHaveBeenCalledOnce();
    expect(ports.run).not.toHaveBeenCalled(); expect(ports.deliver).not.toHaveBeenCalled();
  });
  it('distinguishes a superseding inbound during repair from an owner change', async () => {
    const { ports, processors } = fixture();
    vi.mocked(ports.run).mockRejectedValue(new Error('WHATSAPP_NEWER_INBOUND'));
    expect(await processors.processCapture(job)).toEqual({ outcome: 'held', reason: 'WHATSAPP_NEWER_INBOUND', classification: 'superseded' });
    expect(ports.deliver).not.toHaveBeenCalled();
  });
  it('distinguishes abandoned and absent batches without interpreting either as ownership loss', async () => {
    for (const outcome of ['abandoned', 'not_found']) {
      const { ports, processors } = fixture();
      vi.mocked(ports.claim).mockResolvedValue({ outcome });
      expect(await processors.processCapture(job)).toMatchObject({ outcome: 'held', reason: outcome === 'abandoned' ? 'BATCH_ABANDONED' : 'BATCH_NOT_FOUND' });
      expect(ports.run).not.toHaveBeenCalled();
    }
  });
  it('releases its batch claim when the turn throws after claiming, never when the claim was not won', async () => {
    const { ports, processors } = fixture();
    ports.releaseClaim = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ports.run).mockRejectedValue(new Error('SYNTHETIC_TURN_FAILURE'));
    await expect(processors.processCapture(job)).rejects.toThrow('SYNTHETIC_TURN_FAILURE');
    expect(ports.releaseClaim).toHaveBeenCalledWith(job, 'batch');
    const other = fixture();
    other.ports.releaseClaim = vi.fn();
    vi.mocked(other.ports.claim).mockRejectedValue(new Error('SYNTHETIC_CLAIM_FAILURE'));
    await expect(other.processors.processCapture(job)).rejects.toThrow('SYNTHETIC_CLAIM_FAILURE');
    expect(other.ports.releaseClaim).not.toHaveBeenCalled();
  });
  it('releases the claim on every exit without a committed decision, so the next attempt never waits out the lease', async () => {
    const cases: Array<[string, (f: ReturnType<typeof fixture>) => void, (r: unknown) => void]> = [
      ['TURN_NOT_COMMITTED', f => vi.mocked(f.ports.run).mockResolvedValue(null), r => expect(r).toMatchObject({ outcome: 'waiting', reason: 'TURN_NOT_COMMITTED' })],
      ['ownership lost before model', f => { let n = 0; vi.mocked(f.ports.owns).mockImplementation(async () => ++n !== 3); }, r => expect(r).toMatchObject({ outcome: 'held' })],
    ];
    for (const [, arrange, assert] of cases) {
      const f = fixture(); f.ports.releaseClaim = vi.fn().mockResolvedValue(undefined); arrange(f);
      assert(await f.processors.processCapture(job));
      expect(f.ports.releaseClaim).toHaveBeenCalledTimes(1);
      expect(f.ports.releaseClaim).toHaveBeenCalledWith(job, 'batch');
    }
    for (const code of ['WHATSAPP_NEWER_INBOUND', 'WHATSAPP_JOB_DEADLINE']) {
      const f = fixture(); f.ports.releaseClaim = vi.fn().mockResolvedValue(undefined);
      vi.mocked(f.ports.run).mockRejectedValue(new Error(code));
      await f.processors.processCapture(job);
      expect(f.ports.releaseClaim).toHaveBeenCalledWith(job, 'batch');
    }
  });
  it('does not release a batch whose decision was committed, nor one it never claimed', async () => {
    const f = fixture(); f.ports.releaseClaim = vi.fn();
    await f.processors.processCapture(job);
    expect(f.ports.releaseClaim).not.toHaveBeenCalled();
    const g = fixture(); g.ports.releaseClaim = vi.fn(); vi.mocked(g.ports.claim).mockResolvedValue({ outcome: 'absorbed' });
    await g.processors.processCapture(job);
    expect(g.ports.releaseClaim).not.toHaveBeenCalled();
  });
  it('keeps the original failure when releasing the claim fails', async () => {
    const { ports, processors } = fixture();
    ports.releaseClaim = vi.fn().mockRejectedValue(new Error('RELEASE_FAILED'));
    vi.mocked(ports.run).mockRejectedValue(new Error('SYNTHETIC_TURN_FAILURE'));
    await expect(processors.processCapture(job)).rejects.toThrow('SYNTHETIC_TURN_FAILURE');
  });
});

describe('batch lease', () => {
  it('follows the job deadline plus a margin and never exceeds the old 120 s', () => {
    expect(directBatchLeaseMs({ deadlineAt: 1_000_000 + 45_000 }, 1_000_000)).toBe(55_000);
    expect(directBatchLeaseMs({ deadlineAt: 1_000_000 + 500_000 }, 1_000_000)).toBe(120_000);
    expect(directBatchLeaseMs({ deadlineAt: 1_000_000 - 5_000 }, 1_000_000)).toBe(5_000);
    expect(directBatchLeaseMs({}, 1_000_000)).toBe(120_000);
  });
});

describe('attempt diagnostics', () => {
  it('records stage durations, batch and reason for every attempt, and a failing recorder never changes the result', async () => {
    const { ports, processors } = fixture();
    ports.recordAttempt = vi.fn().mockRejectedValue(new Error('DB_DOWN'));
    vi.mocked(ports.run).mockResolvedValue(null);
    expect(await processors.processCapture(job)).toMatchObject({ outcome: 'waiting', reason: 'TURN_NOT_COMMITTED' });
    expect(ports.recordAttempt).toHaveBeenCalledWith(job, expect.objectContaining({ batchId: 'batch', outcome: 'waiting', reasonCode: 'TURN_NOT_COMMITTED',
      stageMs: expect.objectContaining({ coalesce_ms: expect.any(Number), claim_context_ms: expect.any(Number), run_ms: expect.any(Number), total_ms: expect.any(Number) }) }));
  });
  it('records an error attempt with its code before rethrowing', async () => {
    const { ports, processors } = fixture();
    ports.recordAttempt = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ports.run).mockRejectedValue(new Error('SYNTHETIC_TURN_FAILURE'));
    await expect(processors.processCapture(job)).rejects.toThrow('SYNTHETIC_TURN_FAILURE');
    expect(ports.recordAttempt).toHaveBeenCalledWith(job, expect.objectContaining({ outcome: 'error', reasonCode: 'SYNTHETIC_TURN_FAILURE' }));
  });
});
