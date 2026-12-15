import { describe, expect, it, vi } from 'vitest';
import { classifySendResult, isSuperseded, processSystem, quietHoursGate, routeStillOwned, storedSettlement, systemJobHandlers,
  type SystemJobContext } from '@/features/messaging/application/run-whatsapp-system-job';
import { WHATSAPP_DRAIN_MIN_PROCESSING_MS } from '@/features/messaging/application/drain-whatsapp-inbox';
import type { WhatsAppSystemJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';

const NOW = new Date('2026-12-14T15:00:00Z'); // 12:00 in Buenos Aires: open hours
const NIGHT = new Date('2026-12-15T01:00:00Z'); // 22:00 in Buenos Aires: closed, reopens 09:00 = 12:00Z
const job = (over: Partial<WhatsAppSystemJob> = {}): WhatsAppSystemJob => ({
  systemJobId: 'job', scope: { workspaceId: 'w', wabaId: 'a', phoneNumberId: 'p' }, kind: 'chat_followup', token: 't', attempts: 1,
  expectedRevision: 3, chatKey: 'w:a:p:5491100000000', contactId: 'c', ledgerId: 'l', idempotencyKey: 'k', payload: {},
  expectedRoute: { owner: 'meta', revision: 3 }, composedAfter: new Date('2026-12-14T14:00:00Z'), quietPolicy: 'contact_hours',
  windowExpiresAt: null, notAfter: null, failureCount: 0, ...over,
});
const context = (over: Partial<SystemJobContext> = {}): SystemJobContext => ({
  latestInboundAt: null, phoneE164: '+5491100000000', workspaceTimezone: 'America/Argentina/Buenos_Aires',
  currentRoute: { owner: 'meta', revision: 3 }, ...over,
});

describe('freshness', () => {
  it('supersedes a job when the contact wrote after it was composed', () => {
    expect(isSuperseded(job(), new Date('2026-12-14T14:30:00Z'))).toBe(true);
    expect(isSuperseded(job(), new Date('2026-12-14T13:59:00Z'))).toBe(false);
    expect(isSuperseded(job(), new Date('2026-12-14T14:00:00Z'))).toBe(false);
    expect(isSuperseded(job(), null)).toBe(false);
  });
});

describe('quiet hours at execution', () => {
  it('proceeds inside contact hours and when the policy is none', () => {
    expect(quietHoursGate(job(), context(), NOW)).toEqual({ action: 'proceed' });
    expect(quietHoursGate(job({ quietPolicy: 'none' }), context(), NIGHT)).toEqual({ action: 'proceed' });
  });
  it('reschedules to the next opening when closed', () => {
    expect(quietHoursGate(job(), context(), NIGHT)).toEqual({ action: 'reschedule', retryAt: new Date('2026-12-15T12:00:00Z') });
  });
  it('expires when the next opening is not before the window or the hard limit', () => {
    expect(quietHoursGate(job({ windowExpiresAt: new Date('2026-12-15T12:00:00Z') }), context(), NIGHT)).toEqual({ action: 'expire' });
    expect(quietHoursGate(job({ notAfter: new Date('2026-12-15T11:00:00Z') }), context(), NIGHT)).toEqual({ action: 'expire' });
    expect(quietHoursGate(job({ windowExpiresAt: new Date('2026-12-15T13:00:00Z') }), context(), NIGHT).action).toBe('reschedule');
  });
});

describe('route ownership', () => {
  it('accepts the expected route and rejects any change or a missing route', () => {
    expect(routeStillOwned({ owner: 'meta', revision: 3 }, { owner: 'meta', revision: 3 })).toBe(true);
    expect(routeStillOwned({ owner: 'meta', revision: 3 }, { owner: 'meta', revision: 4 })).toBe(false);
    expect(routeStillOwned({ owner: 'meta', revision: 3 }, { owner: 'botpress', revision: 3 })).toBe(false);
    expect(routeStillOwned({ owner: 'meta', revision: 3 }, null)).toBe(false);
  });
});

describe('outcome classification', () => {
  const classify = (outcome: Parameters<typeof classifySendResult>[1]['outcome'], reason: string | null) =>
    classifySendResult(job(), { outcome, reason }, NOW);
  it('completes on sent and ends permanent failures', () => {
    expect(classify('sent', null)).toMatchObject({ state: 'completed', classification: 'completed' });
    expect(classify('permanent', 'WHATSAPP_131026')).toMatchObject({ state: 'dead', classification: 'failed_final', reason: 'WHATSAPP_131026' });
    expect(classify('unreachable', null)).toMatchObject({ state: 'dead', classification: 'failed_final' });
    expect(classify('rejected_by_policy', 'OPTED_OUT')).toMatchObject({ state: 'dead' });
  });
  it.each(['WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT', 'CONFIRMED_RETRY_PENDING', 'CONTACT_INBOUND_PENDING'])('backs off on %s', (reason) => {
    const settlement = classify(reason === 'CONFIRMED_RETRY_PENDING' ? 'retryable' : 'rejected_by_policy', reason);
    expect(settlement).toMatchObject({ state: 'pending', classification: 'waiting', reason });
    expect(settlement.retryAt!.getTime()).toBeGreaterThan(NOW.getTime());
  });
  it('retries other retryable results as transient failures', () => {
    expect(classify('retryable', 'WHATSAPP_429')).toMatchObject({ state: 'pending', classification: 'failed_transient' });
  });
  it('freezes an uncertain send instead of retrying it', () => {
    expect(classify('rejected_by_policy', 'LOGICAL_SEND_UNCERTAIN')).toMatchObject({ state: 'held', reason: 'LOGICAL_SEND_UNCERTAIN' });
  });
  it('expires a retry that would land past the deadline', () => {
    const settlement = classifySendResult(job({ notAfter: new Date(NOW.getTime() + 1000) }), { outcome: 'retryable', reason: 'WHATSAPP_429' }, NOW);
    expect(settlement).toMatchObject({ state: 'completed', classification: 'expired' });
  });
});

describe('processSystem', () => {
  const ok = vi.fn(async () => ({ outcome: 'sent' as const, reason: null }));
  const deps = (over = {}) => ({ handlers: { chat_followup: ok }, loadContext: async () => context(), now: () => NOW, env: {}, ...over });
  it('ships with an empty registry and asks to look again in a minute when a job has no handler', async () => {
    expect(systemJobHandlers).toEqual({});
    const loadContext = vi.fn();
    expect(await processSystem(job(), { loadContext, now: () => NOW, env: {} }))
      .toEqual({ state: 'pending', reason: 'SYSTEM_JOB_HANDLER_MISSING', classification: 'waiting', retryAt: new Date(NOW.getTime() + 60_000) });
    expect(loadContext).not.toHaveBeenCalled();
  });
  it('waits a minute, without failing, under the kill switch and never runs the handler', async () => {
    ok.mockClear();
    expect(await processSystem(job(), deps({ env: { STUDYX_SYSTEM_JOBS_EXECUTION: 'off' } })))
      .toEqual({ state: 'pending', reason: 'SYSTEM_JOBS_EXECUTION_OFF', classification: 'waiting', retryAt: new Date(NOW.getTime() + 60_000) });
    expect(ok).not.toHaveBeenCalled();
  });
  it('refuses to start the handler without the minimum processing time left before the invocation deadline', async () => {
    ok.mockClear();
    // Invocation budget uses wall time, independently of the injected business
    // clock. Freeze it locally so the exact boundary cannot expire with the date.
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    try {
      for (const shortBy of [1_000, 1]) {
        const tight = job({ deadlineAt: NOW.getTime() + WHATSAPP_DRAIN_MIN_PROCESSING_MS - shortBy });
        expect(await processSystem(tight, deps())).toMatchObject({ state: 'pending', classification: 'waiting', reason: 'SYSTEM_JOB_BUDGET_TOO_SHORT' });
      }
      expect(ok).not.toHaveBeenCalled();
      expect(await processSystem(job({ deadlineAt: NOW.getTime() + WHATSAPP_DRAIN_MIN_PROCESSING_MS }), deps()))
        .toMatchObject({ state: 'completed' });
      expect(ok).toHaveBeenCalledTimes(1);
    } finally {
      wallClock.mockRestore();
    }
  });
  it('stores a transient failure as dead on the last allowed attempt', () => {
    const transient = { state: 'pending' as const, reason: 'WHATSAPP_429', classification: 'failed_transient' as const, retryAt: NOW };
    expect(storedSettlement(job({ failureCount: 6 }), transient)).toBe(transient);
    expect(storedSettlement(job({ failureCount: 7 }), transient)).toEqual({ state: 'dead', reason: 'WHATSAPP_429', classification: 'failed_final' });
    const waiting = { ...transient, classification: 'waiting' as const };
    expect(storedSettlement(job({ failureCount: 7 }), waiting)).toBe(waiting);
  });
  it('runs the gates in order before the handler', async () => {
    ok.mockClear();
    expect(await processSystem(job(), deps({ loadContext: async () => context({ latestInboundAt: new Date('2026-12-14T14:30:00Z') }) })))
      .toMatchObject({ state: 'completed', classification: 'superseded' });
    expect(await processSystem(job(), deps({ loadContext: async () => context({ currentRoute: { owner: 'meta', revision: 9 } }) })))
      .toMatchObject({ state: 'dead', reason: 'WHATSAPP_SCHEDULE_OWNER_CHANGED' });
    expect(await processSystem(job(), deps({ now: () => NIGHT })))
      .toMatchObject({ state: 'pending', reason: 'QUIET_HOURS_DEFERRED', retryAt: new Date('2026-12-15T12:00:00Z') });
    expect(await processSystem(job({ notAfter: new Date('2026-12-14T14:59:00Z') }), deps()))
      .toMatchObject({ state: 'completed', classification: 'expired' });
    expect(ok).not.toHaveBeenCalled();
    expect(await processSystem(job(), deps())).toMatchObject({ state: 'completed', classification: 'completed' });
    expect(ok).toHaveBeenCalledTimes(1);
  });
});
