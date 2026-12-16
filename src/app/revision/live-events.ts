'use client';

import { startReviewEvents } from './actions';

const topic = 'studyx-panel-activity-v1';

export function subscribeToReviewEvents(onSignal: () => void, onConnection: (connected: boolean) => void) {
  let disposed = false;
  let connecting = false;
  let closeSocket: (() => void) | undefined;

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
      closeSocket = () => { client.realtime.disconnect(); };
      await client.realtime.setAuth(config.token);
      if (disposed) return;
      client.channel(topic, { config: { private: true } })
        .on('broadcast', { event: 'message_saved' }, () => { if (!disposed) onSignal(); })
        .subscribe((status) => {
          if (disposed) return;
          onConnection(status === 'SUBSCRIBED');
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

  const retry = () => { void start(); };
  retry();
  window.addEventListener('online', retry);
  document.addEventListener('visibilitychange', retry);
  return { retry, close: () => {
    disposed = true;
    window.removeEventListener('online', retry);
    document.removeEventListener('visibilitychange', retry);
    closeSocket?.();
  } };
}
