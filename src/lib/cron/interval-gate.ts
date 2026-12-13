/**
 * Lets a job ride a more frequent cron (e.g. every minute) but run only once per
 * `minutes` window. Stateless: a late tick skips to the next window, and the jobs
 * it gates are lease-safe if two ticks ever overlap.
 */
export function dueEveryMinutes(now: Date, minutes: number): boolean {
  return Math.floor(now.getTime() / 60_000) % minutes === 0;
}
