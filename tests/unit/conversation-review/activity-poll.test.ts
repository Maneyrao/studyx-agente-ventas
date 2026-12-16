import { afterEach, describe, expect, it, vi } from 'vitest';
import { startActivityPoll } from '../../../src/app/revision/activity-poll';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('activity poll', () => {
  it('takes a baseline, then signals only when the mark changes, every 25 s and only while visible', async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', new EventTarget());
    const read = vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('a').mockResolvedValueOnce('b')
      .mockResolvedValueOnce(null).mockResolvedValue('b');
    const changed = vi.fn();
    const stop = startActivityPoll(read, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(changed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(changed).toHaveBeenCalledTimes(1);
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(75_000);
    expect(read).toHaveBeenCalledTimes(4);
    stop();
    doc.hidden = false;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(read).toHaveBeenCalledTimes(4);
  });
});
