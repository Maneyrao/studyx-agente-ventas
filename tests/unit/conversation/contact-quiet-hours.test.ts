import { describe, expect, it } from 'vitest';
import {
  contactTimezonesV1, quietHoursDecisionV1,
} from '@/shared/conversation/contact-quiet-hours';

const AR = 'America/Argentina/Buenos_Aires';

describe('contact quiet hours', () => {
  it('maps calling codes to every zone of the country and falls back to unknown', () => {
    expect(contactTimezonesV1('+5491155550000')).toEqual([AR]);
    expect(contactTimezonesV1('+5215555550000')!.length).toBeGreaterThan(1);
    expect(contactTimezonesV1('+12125550000')!.length).toBeGreaterThan(1);
    expect(contactTimezonesV1('+18095550000')).toEqual(['America/Santo_Domingo']);
    expect(contactTimezonesV1('+999123456789')).toBeNull();
  });

  it('blocks an Argentine contact at 03:23 local and opens at the next 09:00 local', () => {
    const now = new Date('2026-12-13T06:23:00Z'); // 03:23 in Buenos Aires
    const decision = quietHoursDecisionV1({ phoneE164: '+5491155550000', workspaceTimezone: AR, now });
    expect(decision).toEqual({ allowed: false, nextOpenAt: new Date('2026-12-13T12:00:00Z') });
  });

  it('allows an Argentine contact at 15:00 local and blocks from 21:00', () => {
    const at = (iso: string) => quietHoursDecisionV1({ phoneE164: '+5491155550000', workspaceTimezone: AR, now: new Date(iso) });
    expect(at('2026-12-13T18:00:00Z').allowed).toBe(true);
    expect(at('2026-12-14T00:00:00Z')).toEqual({ allowed: false, nextOpenAt: new Date('2026-12-14T12:00:00Z') });
  });

  it('requires every zone of a multi-timezone country to be inside 09:00-21:00', () => {
    const mx = (iso: string) => quietHoursDecisionV1({ phoneE164: '+5215555550000', workspaceTimezone: AR, now: new Date(iso) });
    // 10:00 Mexico City is 08:00 Tijuana: blocked. 11:30 Mexico City is 09:30 Tijuana: allowed.
    expect(mx('2026-12-13T16:00:00Z')).toMatchObject({ allowed: false });
    expect(mx('2026-12-13T17:30:00Z').allowed).toBe(true);
    // 21:00 Cancun/Mexico City (UTC-5/-6) is closed; the next opening is when Tijuana also reaches 09:00.
    const closed = mx('2026-12-14T03:30:00Z');
    expect(closed).toEqual({ allowed: false, nextOpenAt: new Date('2026-12-14T17:00:00Z') });
    const us = quietHoursDecisionV1({ phoneE164: '+12125550000', workspaceTimezone: AR, now: new Date('2026-12-13T15:00:00Z') });
    expect(us.allowed).toBe(false); // 10:00 New York is 05:00 Honolulu
  });

  it('uses the workspace timezone for an unknown calling code', () => {
    const decision = quietHoursDecisionV1({ phoneE164: '+999123456789', workspaceTimezone: AR, now: new Date('2026-12-13T06:23:00Z') });
    expect(decision).toEqual({ allowed: false, nextOpenAt: new Date('2026-12-13T12:00:00Z') });
  });
});
