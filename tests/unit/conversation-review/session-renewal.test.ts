import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSessionRenewal } from '../../../src/app/revision/session-renewal';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('session renewal', () => {
  it('reconnects the live socket after a successful renewal only', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
    const renew = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const reconnect = vi.fn();
    const stop = startSessionRenewal(renew, reconnect);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(reconnect).toHaveBeenCalledTimes(1);
    stop();
  });
});
