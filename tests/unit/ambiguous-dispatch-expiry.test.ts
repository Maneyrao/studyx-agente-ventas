import { describe, expect, it, vi } from 'vitest';
import { expireAmbiguousDispatchIfNoEvidenceOfCall } from '@/features/messaging/application/ambiguous-dispatch-expiry';
import { XendraVoiceProvider } from '@/features/calls/adapters/xendra-voice.provider';
import type { XendraVoiceConfig } from '@/lib/config';

const run = (opts: { stale?: boolean; supports?: boolean; find?: () => Promise<unknown | null>; events?: () => Promise<boolean> }) => {
  const expire = vi.fn(async () => true);
  const find = vi.fn(opts.find ?? (async () => null));
  const hasCorrelatedEvents = vi.fn(opts.events ?? (async () => false));
  return expireAmbiguousDispatchIfNoEvidenceOfCall({
    stale: opts.stale ?? true, callId: 'c1',
    provider: { supportsLookupByInternalId: opts.supports, findCallByInternalId: find }, hasCorrelatedEvents, expire,
  }).then(result => ({ result, expire, find, hasCorrelatedEvents }));
};

describe('C-14 ambiguous dispatch expiry decision', () => {
  it('lookup provider: expires only when it confirms the call does not exist', async () => {
    const r = await run({ supports: true });
    expect(r.result).toEqual({ expired: true, reason: 'PROVIDER_CONFIRMED_ABSENT' });
    expect(r.expire).toHaveBeenCalledWith('PROVIDER_CONFIRMED_ABSENT');
    expect(r.hasCorrelatedEvents).not.toHaveBeenCalled();
  });
  it('lookup provider: a found call or a failed lookup never expires', async () => {
    expect((await run({ supports: true, find: async () => ({ providerCallId: 'p1' }) })).result.expired).toBe(false);
    const down = await run({ supports: true, find: async () => { throw new Error('provider down'); } });
    expect(down.result.expired).toBe(false);
    expect(down.expire).not.toHaveBeenCalled();
  });
  it('provider without lookup: a null lookup is NOT evidence; never asked, expires only with no events', async () => {
    const silent = await run({ supports: false });
    expect(silent.find).not.toHaveBeenCalled();
    expect(silent.result).toEqual({ expired: true, reason: 'NO_EVENTS_IN_WINDOW' });
    const withEvents = await run({ supports: false, events: async () => true });
    expect(withEvents.result.expired).toBe(false);
    expect(withEvents.expire).not.toHaveBeenCalled();
  });
  it('absent declaration is treated as no lookup support', async () => {
    const r = await run({ supports: undefined, events: async () => true });
    expect(r.result.expired).toBe(false);
    expect(r.find).not.toHaveBeenCalled();
  });
  it('an events query that fails keeps the call fenced', async () => {
    const r = await run({ supports: false, events: async () => { throw new Error('db'); } });
    expect(r.result.expired).toBe(false);
    expect(r.expire).not.toHaveBeenCalled();
  });
  it('neither queries nor expires a recent ambiguous call', async () => {
    const r = await run({ stale: false, supports: true });
    expect(r.result.expired).toBe(false);
    expect(r.find).not.toHaveBeenCalled();
    expect(r.expire).not.toHaveBeenCalled();
  });

  it('with the real Xendra provider (fetch intercepted): declares no lookup, never hits the network, and its null alone cannot expire', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const xendra = new XendraVoiceProvider({ voiceProvider: 'xendra', callUrl: 'https://xendra.test/x', orchestratorSecret: 's',
      advisorName: 'E', closerNumber: '+1', telegramCanaryContactIds: [], requestTimeoutMs: 1000 } as XendraVoiceConfig,
      { fetch: fetchImpl, sandboxLookup: { findSandboxProvider: vi.fn(async () => null) } });
    expect(xendra.supportsLookupByInternalId).toBe(false);
    const expire = vi.fn(async () => true);
    const withEvent = await expireAmbiguousDispatchIfNoEvidenceOfCall({ stale: true, callId: 'c1', provider: xendra,
      hasCorrelatedEvents: async () => true, expire });
    expect(withEvent.expired).toBe(false);
    expect(expire).not.toHaveBeenCalled();
    const silent = await expireAmbiguousDispatchIfNoEvidenceOfCall({ stale: true, callId: 'c1', provider: xendra,
      hasCorrelatedEvents: async () => false, expire });
    expect(silent).toEqual({ expired: true, reason: 'NO_EVENTS_IN_WINDOW' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
