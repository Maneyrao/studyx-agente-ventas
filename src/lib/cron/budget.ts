export const BUDGET_EXHAUSTED = 'CRON_BUDGET_EXHAUSTED';

export interface CronBudget {
  /** Milliseconds left before the hosting function is killed. */
  remaining(): number;
  /** True while at least `reserveMs` is still left. */
  hasBudget(reserveMs: number): boolean;
  /**
   * Resolves with `work`, or rejects with BUDGET_EXHAUSTED once less than `reserveMs`
   * remains. The abandoned work is not cancelled: callers leave its lease in place.
   */
  within<T>(work: Promise<T>, reserveMs: number): Promise<T>;
}

/** Deadline accounting for a cron that must return before the platform kills it. */
export function createCronBudget(input: { deadlineAt: number; clock?: () => number }): CronBudget {
  const clock = input.clock ?? Date.now;
  const remaining = () => input.deadlineAt - clock();
  return {
    remaining,
    hasBudget: (reserveMs) => remaining() >= reserveMs,
    within<T>(work: Promise<T>, reserveMs: number): Promise<T> {
      const left = Math.max(0, remaining() - reserveMs);
      let timer: ReturnType<typeof setTimeout>;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(BUDGET_EXHAUSTED)), left);
      });
      return Promise.race([work, expired]).finally(() => clearTimeout(timer));
    },
  };
}
