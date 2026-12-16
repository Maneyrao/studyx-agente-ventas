'use client';

import { startReviewEvents } from './actions';

const topic = 'studyx-panel-activity-v1';
const backoff = [2000, 5000, 15000];

export function subscribeToReviewEvents(onSignal: () => void, onConnection: (connected: boolean) => void) {
  let disposed = false;
  let connecting = false;
  let closeSocket: (() => void) | undefined;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function start() {
    if (disposed || connecting || closeSocket || document.hidden) return;
    connecting = true;
    try {
      const config = await startReviewEvents();
      if (!config || disposed) return;
      const { createClient } = await import('@supabase/supabase-js');
      if (disposed) return;
      const client = createClient(config.url, config.key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      let current = true;
      const close = () => { current = false; client.realtime.disconnect(); };
      closeSocket = close;
      await client.realtime.setAuth(config.token);
      if (disposed) return;
      client.channel(topic, { config: { private: true } })
        .on('broadcast', { event: 'message_saved' }, () => { if (!disposed) onSignal(); })
        .subscribe((status) => {
          if (disposed || !current) return;
          onConnection(status === 'SUBSCRIBED');
          if (status === 'SUBSCRIBED') attempt = 0;
          if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            // Drop the dead socket so the next retry reconnects with fresh credentials.
            close();
            if (closeSocket === close) closeSocket = undefined;
            // Retry a few times with backoff while the tab is visible.
            if (attempt < backoff.length) {
              clearTimeout(timer);
              timer = setTimeout(() => { void start(); }, backoff[attempt++]);
            }
          }
          // Catch messages committed between SSR and subscription, or during a disconnect.
          if (status === 'SUBSCRIBED') onSignal();
        });
    } catch {
      closeSocket?.();
      closeSocket = undefined;
      if (!disposed) onConnection(false);
    } finally {
      connecting = false;
    }
  }

  const auto = () => { void start(); };
  // A forced retry (manual refresh) replaces the socket with one built from fresh credentials.
  const retry = (force = false) => {
    if (force && !disposed && !connecting) { closeSocket?.(); closeSocket = undefined; }
    void start();
  };
  auto();
  window.addEventListener('online', auto);
  document.addEventListener('visibilitychange', auto);
  return { retry, close: () => {
    disposed = true;
    clearTimeout(timer);
    window.removeEventListener('online', auto);
    document.removeEventListener('visibilitychange', auto);
    closeSocket?.();
  } };
}
