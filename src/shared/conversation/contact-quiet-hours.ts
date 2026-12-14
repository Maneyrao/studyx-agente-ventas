import { countryCallingCodeV1 } from './call-destination';

/** System-initiated WhatsApp messages are only sent from 09:00 to 21:00 contact-local time. */
const OPEN_HOUR = 9;
const CLOSE_HOUR = 21;
const STEP_MS = 5 * 60_000;
const SEARCH_LIMIT_MS = 48 * 3_600_000;

const BUENOS_AIRES = 'America/Argentina/Buenos_Aires';
const BRAZIL = ['America/Sao_Paulo', 'America/Manaus', 'America/Rio_Branco', 'America/Noronha'];
const MEXICO = [
  'America/Mexico_City', 'America/Cancun', 'America/Tijuana', 'America/Hermosillo',
  'America/Chihuahua', 'America/Mazatlan',
];
const NANP = [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'America/Anchorage', 'Pacific/Honolulu',
];

// Every zone of each served country, keyed by E.164 country calling code.
const ZONES_BY_CALLING_CODE: Readonly<Record<string, readonly string[]>> = {
  '1': NANP,
  '34': ['Europe/Madrid', 'Atlantic/Canary'],
  '51': ['America/Lima'],
  '52': MEXICO,
  '53': ['America/Havana'],
  '54': [BUENOS_AIRES],
  '55': BRAZIL,
  '56': ['America/Santiago', 'America/Punta_Arenas', 'Pacific/Easter'],
  '57': ['America/Bogota'],
  '58': ['America/Caracas'],
  '502': ['America/Guatemala'],
  '503': ['America/El_Salvador'],
  '504': ['America/Tegucigalpa'],
  '505': ['America/Managua'],
  '506': ['America/Costa_Rica'],
  '507': ['America/Panama'],
  '591': ['America/La_Paz'],
  '593': ['America/Guayaquil', 'Pacific/Galapagos'],
  '595': ['America/Asuncion'],
  '598': ['America/Montevideo'],
};

// +1 also carries single-zone Caribbean territories that would otherwise inherit the whole NANP list.
const NANP_SINGLE_ZONE_AREA_CODES: Readonly<Record<string, string>> = {
  '809': 'America/Santo_Domingo', '829': 'America/Santo_Domingo', '849': 'America/Santo_Domingo',
  '787': 'America/Puerto_Rico', '939': 'America/Puerto_Rico',
};

/** All IANA zones of the contact's country, or null when the calling code is not served. */
export function contactTimezonesV1(phoneE164: string): readonly string[] | null {
  const code = countryCallingCodeV1(phoneE164);
  if (code === '1') {
    const zone = NANP_SINGLE_ZONE_AREA_CODES[phoneE164.replace(/\D/gu, '').slice(1, 4)];
    if (zone) return [zone];
  }
  return ZONES_BY_CALLING_CODE[code] ?? null;
}

const hourFormatters = new Map<string, Intl.DateTimeFormat>();
function localHour(zone: string, at: number): number {
  let format = hourFormatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' });
    hourFormatters.set(zone, format);
  }
  return Number(format.format(at));
}

const insideHours = (zones: readonly string[], at: number) =>
  zones.every((zone) => { const hour = localHour(zone, at); return hour >= OPEN_HOUR && hour < CLOSE_HOUR; });

export type QuietHoursDecisionV1 = { allowed: true } | { allowed: false; nextOpenAt: Date };

export function quietHoursDecisionV1(input: {
  phoneE164: string | null;
  workspaceTimezone: string;
  now: Date;
}): QuietHoursDecisionV1 {
  const zones = (input.phoneE164 ? contactTimezonesV1(input.phoneE164) : null) ?? [input.workspaceTimezone];
  const start = input.now.getTime();
  if (insideHours(zones, start)) return { allowed: true };
  for (let at = (Math.floor(start / STEP_MS) + 1) * STEP_MS; at - start <= SEARCH_LIMIT_MS; at += STEP_MS) {
    if (insideHours(zones, at)) return { allowed: false, nextOpenAt: new Date(at) };
  }
  throw new Error('QUIET_HOURS_NO_OPENING');
}
