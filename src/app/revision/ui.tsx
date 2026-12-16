'use client';

import Link, { useLinkStatus } from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useEffectEvent, useRef, useState, useTransition, type ComponentProps, type ReactNode } from 'react';
import { renewReviewSession } from './actions';
import { subscribeToReviewEvents } from './live-events';
import styles from './revision.module.css';

const paths = {
  inbox: 'M4 4h16v16H4z M4 13h4l2 3h4l2-3h4',
  search: 'M21 21l-5-5 M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  note: 'M5 20V4h14v12l-4 4H5Z M15 20v-4h4 M8 8h8 M8 12h8',
  back: 'M19 12H5m7 7-7-7 7-7',
  arrow: 'M5 12h14m-7-7 7 7-7 7',
  logout: 'M10 17l5-5-5-5 M15 12H3 M15 4h5v16h-5',
  refresh: 'M20 7v5h-5 M4 17v-5h5 M5.5 8a7.5 7.5 0 0 1 12.2-2.1L20 8 M4 16l2.3 2.1A7.5 7.5 0 0 0 18.5 16',
  bubble: 'M5 17 3 21l5-2h10a3 3 0 0 0 3-3V6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v8a3 3 0 0 0 2 3Z M8 9h8 M8 13h5',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z M9 12l2 2 4-4',
} as const;

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

function LinkProgress() {
  const { pending } = useLinkStatus();
  return <span className={styles.linkProgress} data-pending={pending ? 'true' : undefined} aria-hidden="true" />;
}

export function ReviewLink({ children, className, ...props }: ComponentProps<typeof Link>) {
  return <Link {...props} className={`${styles.link} ${className ?? ''}`} prefetch={false}>
    {children}<LinkProgress />
  </Link>;
}

const refreshEvery = 15_000;
const renewEvery = 40 * 60_000;

export function PanelRefresh() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState(false);
  const [connected, setConnected] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const queued = useRef(false);
  const lastRefresh = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inFlight = useRef(false);
  const reconnect = useRef<(force?: boolean) => void>(() => {});
  const later = useRef<() => void>(() => {});
  const refresh = useCallback((manual = false) => {
    if (manual) reconnect.current(true);
    if (document.hidden || inFlight.current || (!manual && !queued.current)) return;
    const note = document.querySelector<HTMLTextAreaElement>('#review-note');
    const saving = document.querySelector('form[data-review-write][aria-busy="true"]');
    if (note?.value.trim() || saving) {
      if (manual) setNotice(true);
      return;
    }
    if (!manual && (document.activeElement?.closest('[data-review-search]')
      || document.querySelector('[data-pending="true"]'))) return;
    if (!manual) {
      // Coalesce signals: at most one automatic refresh every 15 s, trailing.
      const wait = lastRefresh.current + refreshEvery - Date.now();
      if (wait > 0) {
        timer.current ??= setTimeout(() => { timer.current = undefined; later.current(); }, wait);
        return;
      }
    }
    queued.current = false;
    inFlight.current = true;
    lastRefresh.current = Date.now();
    setNotice(false);
    setWaiting(false);
    startTransition(() => router.refresh());
  }, [router]);

  const onSignal = useEffectEvent(() => {
    queued.current = true;
    setWaiting(true);
    refresh();
  });

  useEffect(() => {
    const connection = subscribeToReviewEvents(() => onSignal(), setConnected);
    reconnect.current = connection.retry;
    return () => { reconnect.current = () => {}; connection.close(); };
  }, []);

  useEffect(() => {
    if (!pending) {
      inFlight.current = false;
      queueMicrotask(() => refresh());
    }
  }, [pending, refresh]);

  useEffect(() => { later.current = () => refresh(); }, [refresh]);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    // Keep the session alive while the tab is in use. Failures are ignored: saving retries once.
    let last = Date.now();
    const renew = () => {
      if (document.hidden) return;
      last = Date.now();
      void renewReviewSession().catch(() => {});
    };
    const onVisible = () => { if (Date.now() - last > 5 * 60_000) renew(); };
    const interval = setInterval(renew, renewEvery);
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  useEffect(() => {
    // These handlers only release an event already received. No scheduled reads.
    const flush = () => queueMicrotask(() => refresh());
    const observer = new MutationObserver(flush);
    const workbench = document.querySelector('[data-view]');
    if (workbench) observer.observe(workbench, {
      attributes: true, subtree: true, attributeFilter: ['aria-busy', 'data-pending'],
    });
    document.addEventListener('visibilitychange', flush);
    document.addEventListener('input', flush);
    document.addEventListener('focusout', flush);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', flush);
      document.removeEventListener('input', flush);
      document.removeEventListener('focusout', flush);
    };
  }, [refresh]);

  return <div className={styles.refreshControl} data-realtime={connected ? 'connected' : 'standby'}>
    <button type="button" className={`${styles.secondary} ${styles.refreshButton}`} disabled={pending}
      title="Actualizar conversaciones" aria-label="Actualizar conversaciones" aria-busy={pending}
      onClick={() => refresh(true)}>
      <Icon name="refresh" size={17} /><span className={styles.refreshLabel}>Actualizar</span>
    </button>
    {connected && <span className={styles.refreshLive} title="Eventos en vivo" aria-label="Eventos en vivo" />}
    {waiting && !notice && <p className={styles.refreshNotice} role="status">Hay mensajes nuevos</p>}
    {notice && <p className={styles.refreshNotice} role="status">Terminá o guardá la nota para actualizar.</p>}
  </div>;
}

export function ThreadBody({ children, anchor, latest, latestId }: {
  children: ReactNode; anchor?: string; latest: boolean; latestId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const body = ref.current;
    if (!body) return;
    if (anchor) {
      const target = document.getElementById(`mensaje-${anchor}`);
      if (target && body.contains(target)) body.scrollTop = target.offsetTop - 12;
    } else if (latest && follow.current) body.scrollTop = body.scrollHeight;
  }, [anchor, latest, latestId]);
  return <div ref={ref} className={styles.threadBody} tabIndex={0} aria-label="Mensajes del chat"
    onScroll={({ currentTarget: body }) => { follow.current = body.scrollHeight - body.scrollTop - body.clientHeight < 56; }}>
    {children}
  </div>;
}

export function ReviewShortcuts({ hrefs, index }: { hrefs: string[]; index: number }) {
  const router = useRouter();
  const go = useEffectEvent((target: string | undefined) => { if (target) router.push(target); });
  const hrefList = hrefs.join('\n');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
        || target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const list = hrefList ? hrefList.split('\n') : [];
      if (event.key === 'j') go(list[Math.min(index + 1, list.length - 1)]);
      else if (event.key === 'k' && index > 0) go(list[index - 1]);
      else if (event.key === 'n') {
        const note = document.querySelector<HTMLTextAreaElement>('#review-note');
        if (note) { event.preventDefault(); note.focus(); }
      } else if (event.key === '1' || event.key === '2' || event.key === '3') {
        const value = { '1': 'positive', '2': 'neutral', '3': 'negative' }[event.key];
        document.querySelector<HTMLButtonElement>(`button[name="rating"][value="${value}"]:not(:disabled)`)?.click();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hrefList, index]);
  return null;
}
