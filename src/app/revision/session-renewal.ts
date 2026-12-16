const renewEvery = 40 * 60_000;
const minGap = 5 * 60_000;

// Keep the session alive while the tab is in use. Failures are ignored: saving retries once.
export function startSessionRenewal(renew: () => Promise<boolean>) {
  let last = Date.now();
  const run = () => {
    if (document.hidden) return;
    last = Date.now();
    void renew().catch(() => {});
  };
  const onVisible = () => { if (Date.now() - last > minGap) run(); };
  const interval = setInterval(run, renewEvery);
  document.addEventListener('visibilitychange', onVisible);
  return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); };
}
