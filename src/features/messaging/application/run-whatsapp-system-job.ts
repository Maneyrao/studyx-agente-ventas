import { quietHoursDecisionV1 } from '@/shared/conversation/contact-quiet-hours';
import type { SendOutcome } from '../domain/delivery-outcome';
import type { WhatsAppSystemJob, WhatsAppSystemJobKind, WhatsAppSystemSettlement } from '../ports/whatsapp-inbox-jobs';
import { isWhatsAppOperationalHold } from './whatsapp-operational-hold';
import { SYSTEM_JOB_LEASE_LOST } from '../domain/whatsapp-system-lane';
import { WHATSAPP_DRAIN_MIN_PROCESSING_MS } from './drain-whatsapp-inbox';

/** What a writer-specific handler reports after attempting the send. */
export type SystemSendResult = { outcome: SendOutcome; reason: string | null };
export type SystemJobHandler = (job: WhatsAppSystemJob) => Promise<SystemSendResult>;
/**
 * Applies the job's final word to the writer's own ledger (follow-up row, offer, notification...).
 * The drain calls it AFTER the job settlement was stored (so a lost lease never writes the ledger) for every
 * settlement except held ones, including the ones decided without sending (superseded, expired, owner changed,
 * quiet-hours reschedule) and a transient failure that became dead. Must be idempotent: it is retried on error.
 */
export type SystemJobSettler = (job: WhatsAppSystemJob, settlement: WhatsAppSystemSettlement) => Promise<void>;
/** Facts the generic gates need, read at execution time (never at enqueue time). */
export type SystemJobContext = {
  latestInboundAt: Date | null; phoneE164: string | null; workspaceTimezone: string;
  currentRoute: { owner: string; revision: number } | null;
};
export type SystemJobDeps = {
  handlers?: Partial<Record<WhatsAppSystemJobKind, SystemJobHandler>>;
  loadContext?: (job: WhatsAppSystemJob) => Promise<SystemJobContext>;
  now?: () => Date;
  env?: Readonly<Record<string, string | undefined>>;
};

/** Step 0: empty. Each writer registers its handler when it moves onto the lane. */
export const systemJobHandlers: Partial<Record<WhatsAppSystemJobKind, SystemJobHandler>> = {};
/** Ledger callbacks, registered next to each handler. */
export const systemJobSettlers: Partial<Record<WhatsAppSystemJobKind, SystemJobSettler>> = {};

const held = (reason: string): WhatsAppSystemSettlement => ({ state: 'held', reason, classification: 'held' });
/** Kill switch and missing handler are not failures: the job stays queued and is looked at again soon. */
const SYSTEM_IDLE_RETRY_MS = 60_000;
const SYSTEM_SHORT_BUDGET_RETRY_MS = 5_000;
/** The SQL promotes a job to dead on its 8th transient failure (whatsapp_system_settle). */
export const SYSTEM_JOB_MAX_FAILURES = 8;
const idle = (reason: string, now: Date): WhatsAppSystemSettlement =>
  ({ state: 'pending', reason, classification: 'waiting', retryAt: new Date(now.getTime() + SYSTEM_IDLE_RETRY_MS) });

/** What the database will actually store: a transient failure on the last allowed attempt ends the job. */
export function storedSettlement(job: Pick<WhatsAppSystemJob, 'failureCount'>, settlement: WhatsAppSystemSettlement): WhatsAppSystemSettlement {
  return settlement.state === 'pending' && settlement.classification === 'failed_transient' && job.failureCount + 1 >= SYSTEM_JOB_MAX_FAILURES
    ? { state: 'dead', reason: settlement.reason, classification: 'failed_final' } : settlement;
}
const SYSTEM_RETRY_BASE_MS = 15_000;
const SYSTEM_RETRY_MAX_MS = 15 * 60_000;

/** The contact wrote after the message was composed: it is stale and must not be sent. */
export const isSuperseded = (job: Pick<WhatsAppSystemJob, 'composedAfter'>, latestInboundAt: Date | null): boolean =>
  latestInboundAt !== null && latestInboundAt.getTime() > job.composedAfter.getTime();

const deadlines = (job: Pick<WhatsAppSystemJob, 'windowExpiresAt' | 'notAfter'>): Date[] =>
  [job.windowExpiresAt, job.notAfter].filter((value): value is Date => value !== null);
const pastDeadline = (job: Pick<WhatsAppSystemJob, 'windowExpiresAt' | 'notAfter'>, at: Date): boolean =>
  deadlines(job).some(deadline => at.getTime() >= deadline.getTime());

export type QuietGate = { action: 'proceed' } | { action: 'reschedule'; retryAt: Date } | { action: 'expire' };
/** Quiet hours are judged when the send would happen, not when it was enqueued. */
export function quietHoursGate(job: Pick<WhatsAppSystemJob, 'quietPolicy' | 'windowExpiresAt' | 'notAfter'>,
  context: Pick<SystemJobContext, 'phoneE164' | 'workspaceTimezone'>, now: Date): QuietGate {
  if (job.quietPolicy === 'none') return { action: 'proceed' };
  const decision = quietHoursDecisionV1({ phoneE164: context.phoneE164, workspaceTimezone: context.workspaceTimezone, now });
  if (decision.allowed) return { action: 'proceed' };
  return pastDeadline(job, decision.nextOpenAt) ? { action: 'expire' } : { action: 'reschedule', retryAt: decision.nextOpenAt };
}

/** The route the writer saw must still be the route that owns the number. */
export function routeStillOwned(expected: WhatsAppSystemJob['expectedRoute'], current: SystemJobContext['currentRoute']): boolean {
  if (!current) return false;
  if (expected?.owner !== undefined && expected.owner !== current.owner) return false;
  if (expected?.revision !== undefined && expected.revision !== current.revision) return false;
  return true;
}

/** Maps a send result to a settlement: sent/permanent end the job, holds and retryables back off, uncertain freezes. */
export function classifySendResult(job: Pick<WhatsAppSystemJob, 'attempts' | 'windowExpiresAt' | 'notAfter'>,
  result: SystemSendResult, now: Date): WhatsAppSystemSettlement {
  const reason = result.reason && /^[A-Z][A-Z0-9_:]{0,119}$/u.test(result.reason) ? result.reason : null;
  if (result.outcome === 'sent') return { state: 'completed', reason: reason ?? 'SYSTEM_JOB_SENT', classification: 'completed' };
  if (reason === 'LOGICAL_SEND_UNCERTAIN') return held(reason);
  const waiting = isWhatsAppOperationalHold(reason) || reason === 'CONFIRMED_RETRY_PENDING' || reason === SYSTEM_JOB_LEASE_LOST;
  if (waiting || result.outcome === 'retryable') {
    const retryAt = new Date(now.getTime() + Math.min(SYSTEM_RETRY_MAX_MS, SYSTEM_RETRY_BASE_MS * 2 ** Math.min(Math.max(job.attempts, 1), 6)));
    if (pastDeadline(job, retryAt)) return { state: 'completed', reason: 'SYSTEM_JOB_EXPIRED', classification: 'expired' };
    return { state: 'pending', reason: reason ?? 'SYSTEM_JOB_RETRYABLE', classification: waiting ? 'waiting' : 'failed_transient', retryAt };
  }
  return { state: 'dead', reason: reason ?? `SYSTEM_JOB_${result.outcome.toUpperCase()}`, classification: 'failed_final' };
}

/**
 * Decides one claimed system job; the drain stores the settlement and then tells the writer's ledger.
 * Gates run in order of cost to the contact: kill switch, handler, deadline, freshness, route, quiet hours,
 * remaining time, then the writer's handler. Nothing is sent unless every gate passes.
 */
export async function processSystem(job: WhatsAppSystemJob, deps: SystemJobDeps = {}): Promise<WhatsAppSystemSettlement> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  if (env.STUDYX_SYSTEM_JOBS_EXECUTION === 'off') return idle('SYSTEM_JOBS_EXECUTION_OFF', now);
  const handler = (deps.handlers ?? systemJobHandlers)[job.kind];
  if (!handler) return idle('SYSTEM_JOB_HANDLER_MISSING', now);
  if (pastDeadline(job, now)) return { state: 'completed', reason: 'SYSTEM_JOB_EXPIRED', classification: 'expired' };
  const context = await (deps.loadContext ?? (async (claimed) => (await import('../adapters/postgres-whatsapp-system-context')).loadSystemJobContext(claimed)))(job);
  if (isSuperseded(job, context.latestInboundAt)) return { state: 'completed', reason: 'SYSTEM_JOB_SUPERSEDED', classification: 'superseded' };
  if (!routeStillOwned(job.expectedRoute, context.currentRoute)) {
    return { state: 'dead', reason: 'WHATSAPP_SCHEDULE_OWNER_CHANGED', classification: 'failed_final' };
  }
  const quiet = quietHoursGate(job, context, now);
  if (quiet.action === 'expire') return { state: 'completed', reason: 'QUIET_HOURS_WINDOW_CLOSED', classification: 'expired' };
  if (quiet.action === 'reschedule') return { state: 'pending', reason: 'QUIET_HOURS_DEFERRED', classification: 'waiting', retryAt: quiet.retryAt };
  // The lease is short: a handler that cannot finish before the invocation ends would outlive it. The invocation
  // budget is wall-clock time, never the business clock the gates above use.
  const wallNow = Date.now();
  if (job.deadlineAt !== undefined && job.deadlineAt - wallNow < WHATSAPP_DRAIN_MIN_PROCESSING_MS) {
    return { state: 'pending', reason: 'SYSTEM_JOB_BUDGET_TOO_SHORT', classification: 'waiting',
      retryAt: new Date(wallNow + SYSTEM_SHORT_BUDGET_RETRY_MS) };
  }
  return classifySendResult(job, await handler(job), now);
}
