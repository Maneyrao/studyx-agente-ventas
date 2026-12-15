import { describe, expect, it, vi } from 'vitest';
import { expireAmbiguousDispatchIfProviderHasNoCall } from '@/features/messaging/application/ambiguous-dispatch-expiry';

const run = (stale: boolean, find: () => Promise<unknown | null>) => {
  const expire = vi.fn(async () => true);
  const findCallByInternalId = vi.fn(find);
  return expireAmbiguousDispatchIfProviderHasNoCall({ stale, callId: 'c1', findCallByInternalId, expire })
    .then(expired => ({ expired, expire, findCallByInternalId }));
};

describe('C-14 ambiguous dispatch expiry decision', () => {
  it('expires when the provider confirms it has no such call', async () => {
    const r = await run(true, async () => null);
    expect(r.expired).toBe(true);
    expect(r.expire).toHaveBeenCalledTimes(1);
  });
  it('does not expire when the provider finds the call (it is attached by dispatchCall)', async () => {
    const r = await run(true, async () => ({ providerCallId: 'p1' }));
    expect(r.expired).toBe(false);
    expect(r.expire).not.toHaveBeenCalled();
  });
  it('does not expire when the lookup throws', async () => {
    const r = await run(true, async () => { throw new Error('provider down'); });
    expect(r.expired).toBe(false);
    expect(r.expire).not.toHaveBeenCalled();
  });
  it('neither queries nor expires a recent ambiguous call', async () => {
    const r = await run(false, async () => null);
    expect(r.expired).toBe(false);
    expect(r.findCallByInternalId).not.toHaveBeenCalled();
    expect(r.expire).not.toHaveBeenCalled();
  });
});
