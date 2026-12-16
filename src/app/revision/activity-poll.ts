const every = 25_000;

// Poll a cheap activity mark while the tab is visible. The first read is the baseline;
// onChange runs when a later read differs. Failed reads are ignored.
export function startActivityPoll(read: () => Promise<string | null>, onChange: () => void) {
  let mark: string | null | undefined;
  let busy = false;
  let stopped = false;
  const poll = async () => {
    if (stopped || busy || document.hidden) return;
    busy = true;
    try {
      const next = await read();
      if (stopped || next === null) return;
      if (mark !== undefined && next !== mark) onChange();
      mark = next;
    } catch {
      // The next tick tries again.
    } finally { busy = false; }
  };
  const tick = () => { void poll(); };
  tick();
  const interval = setInterval(tick, every);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('online', tick);
  return () => {
    stopped = true;
    clearInterval(interval);
    document.removeEventListener('visibilitychange', tick);
    window.removeEventListener('online', tick);
  };
}
