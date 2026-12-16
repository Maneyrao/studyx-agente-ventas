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
    } finally { stream.close(); }
    expect(disconnect).toHaveBeenCalledOnce();
    windowEvents.dispatchEvent(new Event('online'));
    expect(mocks.session).toHaveBeenCalledTimes(2);
  });
});
