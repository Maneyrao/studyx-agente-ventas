import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { logger } from '@/lib/observability/structured-log';
import { isolated7602, tester7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';
import { ownsPrivate7602Operation } from '@/features/messaging/adapters/pilot-7602-ownership';

type Env = Readonly<Record<string, string | undefined>>;

/** Only recent sales are retried; an older one needs a human, not a loop. */
const WINDOW_HOURS = 48;
/** Payments handled per tick: the function lives 60 s and an enrollment call may take most of it. */
const MAX_PAYMENTS = 2;
const MAX_CALLS = 2;
/** The enrollment worker refuses to start a job with less than 35 s of budget. */
const ENROLLMENT_MIN_REMAINING_MS = 45_000;
const ENROLLMENT_MAX_DEADLINE_MS = 50_000;
/** Left free so the route can still answer. */
const ENROLLMENT_RESERVE_MS = 8_000;
const DISPATCH_MIN_REMAINING_MS = 20_000;
const SHEETS_MIN_REMAINING_MS = 12_000;
const CALL_MIN_REMAINING_MS = 25_000;
const CALL_START_TIMEOUT_SECONDS = 15 * 60;

export interface PilotRecoveryResult {
  enabled: boolean;
  payments: number;
  enrollment: number;
  notifications: number;
  sheets: number;
  calls: number;
  skipped?: string;
}

export interface PilotRecoveryDeps {
  db?: postgres.Sql;
  env?: Env;
  now?: () => number;
  enroll?: (paymentId: string, budget: { deadline_ms: number }) => Promise<unknown>;
  dispatch?: (paymentId: string, budget: { hasBudget: () => boolean }) => Promise<unknown>;
  /** upsertVerifiedPaymentProjection */
  project?: (input: { paymentId: string; traceId: string }) => Promise<unknown>;
  flush?: () => Promise<unknown>;
  followup?: (callId: string, budget: { hasBudget: () => boolean }) => Promise<unknown>;
  expireStaleCalls?: (contactId: string) => Promise<number>;
}

/**
 * The private pilot has no scheduler of its own: pg_cron calls its two routes every minute. This tick resumes the
 * deferred effects that would otherwise wait for a webhook's `after()` that already died (Central enrollment,
 * post-sale access message, Sheets, post-call follow-up). It only ever looks at the pilot's single contact and
 * re-proves ownership per operation; it never runs the global sweeps (those would read the other line's rows
 * in the shared database) and never starts a campaign.
 */
export async function runPilotRecovery(input: { deadlineAt: number }, deps: PilotRecoveryDeps = {}): Promise<PilotRecoveryResult> {
  const env = deps.env ?? process.env;
  const result: PilotRecoveryResult = { enabled: false, payments: 0, enrollment: 0, notifications: 0, sheets: 0, calls: 0 };
  const phone = tester7602(env);
  const paidAfter = env.CENTRAL_CARGA_ENROLL_PAID_AFTER;
  if (!phone || !paidAfter) return { ...result, skipped: 'PILOT_NOT_PRIVATE' };
  const db = deps.db ?? (await import('@/lib/db/orchestrator')).sql;
  const clock = deps.now ?? Date.now;
  const remaining = () => input.deadlineAt - clock();
  const p = isolated7602;
  result.enabled = true;

  try {
    const payments = await db<Array<{ id: string }>>`
      SELECT pay.id FROM payments pay
      WHERE pay.workspace_id=${p.workspaceId}::uuid AND pay.contact_id=${p.contactId}::uuid
        AND pay.environment='test' AND pay.provider='stripe' AND pay.status='paid' AND pay.pilot_quarantined_at IS NULL
        AND pay.created_at>=${paidAfter}::timestamptz AND pay.created_at<${p.until}::timestamptz
        AND pay.paid_at>now()-make_interval(hours=>${WINDOW_HOURS})
        AND (EXISTS (SELECT 1 FROM fulfillment_jobs j WHERE j.payment_id=pay.id AND j.pilot_quarantined_at IS NULL
              AND j.status IN ('pending','failed_retryable','leased'))
          OR EXISTS (SELECT 1 FROM post_sale_notifications n WHERE n.payment_id=pay.id AND n.pilot_quarantined_at IS NULL
              AND n.status IN ('pending','dispatched','processing')))
      ORDER BY pay.paid_at LIMIT ${MAX_PAYMENTS}`;
    for (const payment of payments) {
      if (!await ownsPrivate7602Operation(db, payment.id, 'payment', env)) continue;
      result.payments++;
      if (remaining() >= ENROLLMENT_MIN_REMAINING_MS) {
        try {
          await (deps.enroll ?? defaultEnroll(db))(payment.id, { deadline_ms: Math.min(ENROLLMENT_MAX_DEADLINE_MS, remaining() - ENROLLMENT_RESERVE_MS) });
          result.enrollment++;
        } catch (error) { warn('enrollment', error); }
      }
      if (remaining() >= DISPATCH_MIN_REMAINING_MS) {
        try {
          await (deps.dispatch ?? defaultDispatch)(payment.id, { hasBudget: () => remaining() >= DISPATCH_MIN_REMAINING_MS });
          result.notifications++;
        } catch (error) { warn('post_sale_dispatch', error); }
      }
    }
  } catch (error) { warn('payments', error); }

  try {
    if (remaining() >= SHEETS_MIN_REMAINING_MS) result.sheets = await recoverSheets(db, env, deps, remaining);
  } catch (error) { warn('sheets', error); }

  try {
    result.calls = await recoverCalls(db, env, deps, remaining);
  } catch (error) { warn('post_call_followup', error); }
  return result;
}

const warn = (job: string, error: unknown) =>
  logger.warn({ event: 'pilot.recovery_job_failed', job, error_name: error instanceof Error ? error.name : 'unknown' });

const defaultEnroll = (db: postgres.Sql) => async (paymentId: string, { deadline_ms }: { deadline_ms: number }) => {
  const { runEnrollmentWorker } = await import('@/features/fulfillment/central-carga/worker');
  return runEnrollmentWorker({ worker_id: `pilot-recovery:${randomUUID()}`, scoped: true, payment_id: paymentId, limit: 1, lease_seconds: 120, deadline_ms },
    { sql: db });
};

async function defaultDispatch(paymentId: string, budget: { hasBudget: () => boolean }) {
  const { dispatchNotifications } = await import('@/features/fulfillment/post-sale/service');
  return dispatchNotifications(paymentId, budget);
}

/** A paid sale whose lead row never reached `pago = Sí` is projected again; the claim itself is already pilot-scoped. */
async function recoverSheets(db: postgres.Sql, env: Env, deps: PilotRecoveryDeps, remaining: () => number): Promise<number> {
  const p = isolated7602;
  const missing = await db<Array<{ id: string }>>`
    SELECT pay.id FROM payments pay
    LEFT JOIN sheet_projection_rows r ON r.projection_key='lead:'||pay.workspace_id::text||':'||pay.contact_id::text
    LEFT JOIN studyx_private.payment_projection_sweep_attempts a ON a.payment_id=pay.id
    WHERE pay.workspace_id=${p.workspaceId}::uuid AND pay.contact_id=${p.contactId}::uuid
      AND pay.environment='test' AND pay.provider='stripe' AND pay.status='paid' AND pay.pilot_quarantined_at IS NULL
      AND pay.created_at>=${env.CENTRAL_CARGA_ENROLL_PAID_AFTER!}::timestamptz AND pay.created_at<${p.until}::timestamptz
      AND pay.paid_at>now()-make_interval(hours=>${WINDOW_HOURS})
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=pay.id)
      AND NOT public.payment_requires_reconciliation_v1(pay.id)
      AND (r.id IS NULL OR (r.pilot_quarantined_at IS NULL AND COALESCE(r.payload->>'pago','')<>'Sí'))
      AND (a.payment_id IS NULL OR a.last_attempt_at < clock_timestamp()
        - least(interval '5 minutes' * power(2, least(a.attempts,10)-1), interval '6 hours'))
    ORDER BY (a.payment_id IS NOT NULL), a.last_attempt_at NULLS FIRST, pay.paid_at LIMIT ${MAX_PAYMENTS}`;
  const project = deps.project ?? (async (args: { paymentId: string; traceId: string }) =>
    (await import('@/lib/services/projection.service')).upsertVerifiedPaymentProjection(args));
  let projected = 0;
  for (const row of missing) {
    if (remaining() < SHEETS_MIN_REMAINING_MS || !await ownsPrivate7602Operation(db, row.id, 'payment', env)) continue;
    await db`INSERT INTO studyx_private.payment_projection_sweep_attempts (payment_id) VALUES (${row.id}::uuid)
      ON CONFLICT (payment_id) DO UPDATE SET attempts=payment_projection_sweep_attempts.attempts+1, last_attempt_at=clock_timestamp()`;
    const outcome = await project({ paymentId: row.id, traceId: randomUUID() }).catch(() => 'failed');
    if (outcome === 'created_or_updated') {
      projected++;
      await db`DELETE FROM studyx_private.payment_projection_sweep_attempts WHERE payment_id=${row.id}::uuid`;
    }
  }
  // Rows already enqueued (a failed Google write, a lapsed lease) are claimed by the pilot-scoped flush.
  const [due] = await db<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM sheet_projection_rows
    WHERE workspace_id=${p.workspaceId}::uuid AND pilot_quarantined_at IS NULL
      AND state IN ('pending','leased','failed_retryable') AND projection_key LIKE ${'%:' + p.contactId}`;
  if ((due?.n ?? 0) > 0 && remaining() >= SHEETS_MIN_REMAINING_MS) {
    await (deps.flush ?? (async () => (await import('@/lib/services/projection.service')).flushSheetProjections({
      worker_id: `pilot-recovery:${randomUUID()}`, limit: 5, lease_seconds: 45, deadline_ms: Math.min(15_000, remaining() - 5_000),
    })))();
  }
  return projected;
}

/**
 * Follow-up of a finished call whose own `after()` died. Always one call at a time by id: the store's unscoped
 * listing also closes stale accepted calls of every line, so it is never used from the pilot.
 */
async function recoverCalls(db: postgres.Sql, env: Env, deps: PilotRecoveryDeps, remaining: () => number): Promise<number> {
  const p = isolated7602;
  if (remaining() < CALL_MIN_REMAINING_MS) return 0;
  await (deps.expireStaleCalls ?? (async (contactId: string) => {
    const { PostgresPostCallFollowupStore } = await import('@/features/calls/adapters/postgres-post-call-followup-store');
    return new PostgresPostCallFollowupStore(db).expireStaleAcceptedCalls({ timeout_seconds: CALL_START_TIMEOUT_SECONDS, contact_id: contactId });
  }))(p.contactId);
  const line = loadDeploymentLine(env);
  const pending = await db<Array<{ id: string }>>`
    SELECT cs.id FROM call_sessions cs
    WHERE cs.workspace_id=${p.workspaceId}::uuid AND cs.contact_id=${p.contactId}::uuid AND cs.pilot_quarantined_at IS NULL
      AND cs.requested_at>=${env.CENTRAL_CARGA_ENROLL_PAID_AFTER!}::timestamptz
      AND studyx_private.whatsapp_line_owns(cs.workspace_id, cs.contact_id, cs.conversation_id, ${line.phoneNumberId}::text, ${line.ownsLegacyRoutes}::boolean)
      AND cs.completed_at IS NOT NULL
      AND ((cs.post_call_followup_attempts < 3 AND cs.completed_at > now() - interval '15 minutes'
          AND (cs.analysis_status = 'completed' OR cs.status IN ('failed','no_answer','timed_out')
            OR cs.completed_at < now() - interval '120 seconds')
          AND (cs.post_call_followup_next_at IS NULL OR cs.post_call_followup_next_at <= now()))
        OR (cs.post_call_followup_attempts BETWEEN 0 AND 2 AND cs.post_call_followup_next_at IS NOT NULL
          AND cs.post_call_followup_next_at <= now() AND cs.completed_at > now() - interval '24 hours'))
      AND NOT EXISTS (SELECT 1 FROM channel_events ce WHERE ce.event_kind = 'system_call_result'
        AND ce.external_event_id = 'system:call_result:' || cs.id::text)
      AND cs.post_call_followup_queued_at IS NULL
    ORDER BY cs.completed_at DESC LIMIT ${MAX_CALLS}`;
  let handled = 0;
  for (const call of pending) {
    if (remaining() < CALL_MIN_REMAINING_MS || !await ownsPrivate7602Operation(db, call.id, 'call', env)) continue;
    await (deps.followup ?? defaultFollowup(db))(call.id, { hasBudget: () => remaining() >= CALL_MIN_REMAINING_MS });
    handled++;
  }
  return handled;
}

const defaultFollowup = (db: postgres.Sql) => async (callId: string) => {
  const [{ runPostCallFollowup }, { PostgresPostCallFollowupStore }, { createAgentAPostCallComposer }, { createManagedOutboundSender }] = await Promise.all([
    import('@/features/calls/application/post-call-followup'),
    import('@/features/calls/adapters/postgres-post-call-followup-store'),
    import('@/features/calls/adapters/agent-a-post-call-narrative'),
    import('@/features/messaging/adapters/managed-outbound'),
  ]);
  return runPostCallFollowup({ trace_id: randomUUID(), call_id: callId, grace_seconds: 0 }, {
    store: new PostgresPostCallFollowupStore(db),
    composeFollowup: createAgentAPostCallComposer(),
    sendOutbound: createManagedOutboundSender(db, undefined, undefined, false, undefined, true),
    log: (event, fields) => logger.info({ event, ...fields }),
  });
};
