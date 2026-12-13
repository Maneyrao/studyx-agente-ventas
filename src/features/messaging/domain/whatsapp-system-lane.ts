type Env = Readonly<Record<string, string | undefined>>;

/**
 * The drain claims system jobs whenever execution is not killed, even with every writer flag off, so jobs already
 * queued keep draining (and settle their ledgers) after a writer flag is turned off. Only the kill switch
 * (STUDYX_SYSTEM_JOBS_EXECUTION=off) falls back to the pre-system database signatures.
 */
export function systemLaneEnabled(env: Env = process.env): boolean {
  return env.STUDYX_SYSTEM_JOBS_EXECUTION?.trim().toLowerCase() !== 'off';
}

/** A writer moves onto the lane only with its own flag on AND execution not killed: with the kill switch it sends directly. */
export function laneOn(kind: string, env: Env = process.env): boolean {
  return systemLaneEnabled(env) && env[`STUDYX_LANE_${kind.toUpperCase()}`]?.trim().toLowerCase() === 'true';
}

/** The system job lease lapsed before the provider call: nothing was sent and the delivery is free for the new lease holder. */
export const SYSTEM_JOB_LEASE_LOST = 'SYSTEM_JOB_LEASE_LOST';
