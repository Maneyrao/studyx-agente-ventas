/**
 * The system lane is requested only when execution is not killed and at least one writer lane (STUDYX_LANE_*) is on.
 * Otherwise callers use the pre-system database signatures, so code shipped before the migration keeps working.
 */
export function systemLaneEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.STUDYX_SYSTEM_JOBS_EXECUTION === 'off') return false;
  return Object.entries(env).some(([name, value]) => name.startsWith('STUDYX_LANE_') && value?.trim().toLowerCase() === 'true');
}
