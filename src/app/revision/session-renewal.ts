const renewEvery = 40 * 60_000;
const minGap = 5 * 60_000;

// Keep the session alive while the tab is in use. After a renewal, reconnect the live socket so it
// carries the new access token. Failures are ignored: saving retries once.
export function startSessionRenewal(renew: () => Promise<boolean>, reconnect: () => void) {
  let last = Date.now();
  const run = () => {
    if (document.hidden) return;
    last = Date.now();
    void renew().then(ok => { if (ok) reconnect(); }).catch(() => {});
  };
  const onVisible = () => { if (Date.now() - last > minGap) run(); };
  const interval = setInterval(run, renewEvery);
  document.addEventListener('visibilitychange', onVisible);
  return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); };
}
