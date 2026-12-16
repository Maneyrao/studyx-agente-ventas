import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
}));
vi.mock('../../../src/app/revision/actions', () => ({ startReviewEvents: mocks.session }));
vi.mock('@supabase/supabase-js', () => ({ createClient: mocks.client }));

import { subscribeToReviewEvents } from '../../../src/app/revision/live-events';

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('panel realtime subscription', () => {
  it('recovers from a failed bootstrap when the browser comes online, without polling', async () => {
    const windowEvents = new EventTarget();
    vi.stubGlobal('window', windowEvents);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
    mocks.session.mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValue({ url: 'https://test.invalid', key: 'public-key', token: 'user-token' });
    let broadcast: (() => void) | undefined;
    const channel = {
      on: vi.fn((_type, _filter, callback: () => void) => { broadcast = callback; return channel; }),
      subscribe: vi.fn((status: (s: string) => void) => status('SUBSCRIBED')),
    };
    const disconnect = vi.fn();
    const setAuth = vi.fn(async () => {});
    const join = vi.fn(() => channel);
    mocks.client.mockReturnValue({ realtime: { setAuth, disconnect }, channel: join });
    const signal = vi.fn();
    const state = vi.fn();

    const stream = subscribeToReviewEvents(signal, state);
    try {
      await vi.waitFor(() => expect(state).toHaveBeenCalledWith(false));
      expect(mocks.session).toHaveBeenCalledTimes(1);
      expect(mocks.client).not.toHaveBeenCalled();
      windowEvents.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(state).toHaveBeenCalledWith(true));
      expect(join).toHaveBeenCalledWith('studyx-panel-activity-v1', { config: { private: true } });
      expect(setAuth).toHaveBeenCalledWith('user-token');
      expect(signal).toHaveBeenCalledTimes(1);
      broadcast?.();
      expect(signal).toHaveBeenCalledTimes(2);
      stream.retry();
      expect(mocks.session).toHaveBeenCalledTimes(2);
      stream.retry(true);
      await vi.waitFor(() => expect(mocks.session).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(setAuth).toHaveBeenCalledTimes(2));
    } finally { stream.close(); }
    expect(disconnect).toHaveBeenCalledTimes(2);
    windowEvents.dispatchEvent(new Event('online'));
    expect(mocks.session).toHaveBeenCalledTimes(3);
  });

  it('reconnects after the channel errors, instead of staying closed forever', async () => {
    const windowEvents = new EventTarget();
    vi.stubGlobal('window', windowEvents);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
    mocks.session.mockResolvedValue({ url: 'https://test.invalid', key: 'public-key', token: 'user-token' });
    const statuses: ((s: string) => void)[] = [];
    const channel = {
      on: vi.fn(() => channel),
      subscribe: vi.fn((status: (s: string) => void) => { statuses.push(status); status('SUBSCRIBED'); }),
    };
    mocks.client.mockReturnValue({
      realtime: { setAuth: vi.fn(async () => {}), disconnect: vi.fn() }, channel: vi.fn(() => channel),
    });
    const state = vi.fn();
    const stream = subscribeToReviewEvents(vi.fn(), state);
    try {
      await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(true));
      statuses[0]('CHANNEL_ERROR');
      expect(state).toHaveBeenLastCalledWith(false);
      (document as unknown as EventTarget).dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(mocks.session).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(true));
    } finally { stream.close(); }
  });

  it('retries with backoff after the channel closes, while the tab is visible', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
      mocks.session.mockResolvedValue({ url: 'https://test.invalid', key: 'public-key', token: 'user-token' });
      const statuses: ((s: string) => void)[] = [];
      const channel = {
        on: vi.fn(() => channel),
        subscribe: vi.fn((status: (s: string) => void) => { statuses.push(status); status('SUBSCRIBED'); }),
      };
      mocks.client.mockReturnValue({
        realtime: { setAuth: vi.fn(async () => {}), disconnect: vi.fn() }, channel: vi.fn(() => channel),
      });
      const stream = subscribeToReviewEvents(vi.fn(), vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.session).toHaveBeenCalledTimes(1);
      statuses[0]('CLOSED');
      await vi.advanceTimersByTimeAsync(1999);
      expect(mocks.session).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.session).toHaveBeenCalledTimes(2);
      stream.close();
      statuses[1]('CLOSED');
      await vi.advanceTimersByTimeAsync(20000);
      expect(mocks.session).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});
