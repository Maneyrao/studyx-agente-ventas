import { describe, expect, it } from 'vitest';
import { dueEveryMinutes } from '@/lib/cron/interval-gate';

describe('minute-cron interval gate', () => {
  it('opens once every N minutes of the epoch clock', () => {
    const at = (iso: string) => new Date(iso);
    expect(dueEveryMinutes(at('2026-12-13T10:00:00Z'), 5)).toBe(true);
    expect(dueEveryMinutes(at('2026-12-13T10:00:59Z'), 5)).toBe(true);
    expect(dueEveryMinutes(at('2026-12-13T10:01:00Z'), 5)).toBe(false);
    expect(dueEveryMinutes(at('2026-12-13T10:04:59Z'), 5)).toBe(false);
    expect(dueEveryMinutes(at('2026-12-13T10:05:00Z'), 5)).toBe(true);
  });
});
