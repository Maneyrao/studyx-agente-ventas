import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSessionRenewal } from '../../../src/app/revision/session-renewal';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('session renewal', () => {
  it('renews every 40 minutes only while the tab is visible', async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal('document', doc);
    const renew = vi.fn().mockResolvedValue(true);
    const stop = startSessionRenewal(renew);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(renew).toHaveBeenCalledTimes(1);
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(renew).toHaveBeenCalledTimes(1);
    stop();
  });
});
