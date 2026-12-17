import { laneOn } from '@/features/messaging/domain/whatsapp-system-lane';
import { decidePostCallFollowup } from '../domain/post-call-followup';
import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';
import type { PostCallFollowupStore, TerminalCallForFollowup } from '../ports/post-call-followup-store';
import { buildPostCallNarrativeEgress } from '../domain/post-call-narrative-egress';
import type { ComposePostCallFollowup, PostCallNarrativeContext } from '../ports/post-call-followup-composer';
import type { SendOutboundMessageInput, SendOutboundMessageResult } from '@/features/messaging/application/send-outbound-message';
import { protectedFactsInContentV1, verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { CALL_START_TIMEOUT_SECONDS } from '../domain/call-timeouts';
import { logger } from '@/lib/observability/structured-log';

/**
 * Spec 007 — el sweep que cierra el loop B→A: una llamada en estado terminal
 * sin seguimiento emitido produce, como máximo, un mensaje por el canal
 * iniciado por el sistema, o una revocación de contacto, nunca ambos y nunca
 * ninguno más de una vez.
 *
 * Deliberadamente dull, igual que reconcile-orchestration: nunca resuelve una
 * ambigüedad actuando. Si el turno no se puede sintetizar (contacto sin
 * thread de WhatsApp resuelto), la fila queda para la próxima corrida y se
 * cuenta como fallo, no se reintenta en el momento.
 */

export interface PostCallFollowupInput {
  readonly trace_id: string;
  readonly call_id?: string;
  readonly limit?: number;
  readonly grace_seconds?: number;
  /** Soft row-start budget. A row already in progress finishes normally. */
  readonly max_processing_ms?: number;
  readonly now?: number;
}

export interface PostCallFollowupResult {
  readonly trace_id: string;
  readonly examined: number;
  /** Listed candidates left untouched when the processing budget expires. */
  readonly deferred: number;
  readonly sent: number;
  readonly revoked: number;
  readonly skipped: number;
  readonly failed: number;
  readonly findings: Array<{
    readonly call_id: string;
    readonly action: 'send' | 'revoke_contact' | 'skip' | 'error';
    readonly reason: string;
  }>;
}

export interface PostCallFollowupDependencies {
  readonly store: PostCallFollowupStore;
  readonly composeFollowup: ComposePostCallFollowup;
  readonly sendOutbound: (input: SendOutboundMessageInput) => Promise<SendOutboundMessageResult>;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
  /** Monotonic elapsed time in production; injectable for deadline verification. */
  readonly now?: () => number;
}

const DEFAULT_LIMIT = 50;
const DEFAULT_GRACE_SECONDS = 120;

function technicalCode(value: unknown, fallback = 'FOLLOWUP_PROCESSING_FAILED'): string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(value) ? value : fallback;
}

const MAX_FOLLOWUP_ATTEMPTS = 3;

const isOperationalHold = (reason: string): boolean => isWhatsAppOperationalHold(reason) || reason === 'CONFIRMED_RETRY_PENDING';

async function recordFailedAttempt(
  deps: PostCallFollowupDependencies,
  call: { readonly call_id: string },
  traceId: string,
  errorCode: string,
): Promise<void> {
  if (!deps.store.recordFollowupFailure) return;
  try {
    const { attempts } = await deps.store.recordFollowupFailure({ call_id: call.call_id, error_code: errorCode });
    if (attempts >= MAX_FOLLOWUP_ATTEMPTS) {
      logger.error({ event: 'calls.post_call_followup.exhausted', trace_id: traceId, call_id: call.call_id, attempts, error_code: errorCode });
    }
  } catch {
    // Retry bookkeeping must never mask the original failure.
  }
}

async function recordDeferral(
  deps: PostCallFollowupDependencies,
  call: { readonly call_id: string },
  reason: string,
): Promise<void> {
  if (!deps.store.recordFollowupDeferral) return;
  try {
    await deps.store.recordFollowupDeferral({ call_id: call.call_id, reason });
  } catch {
    // Retry bookkeeping must never mask the original hold.
  }
}

/**
 * Why an authored follow-up must not go out right now (null = clear). Shared by the sweep and by the
 * system-job handler, which re-runs it at the physical boundary.
 */
export async function postCallBoundaryReason(store: PostCallFollowupStore, call: TerminalCallForFollowup, traceId: string,
  narrativeSchedule: string | null | undefined, narrativePayment: boolean | null): Promise<string | null> {
  const current = await store.revalidateFollowup?.({ call_id: call.call_id,
    trace_id: traceId, expected_channel: call.channel, expected_workspace_id: call.workspace_id!,
    ...(narrativeSchedule ? { expected_followup_schedule_version: narrativeSchedule } : {}) });
  if (current?.do_not_contact) return 'DO_NOT_CONTACT';
  if (await store.hasAcceptedFollowup?.(call)) return null;
  if (current?.inbound_order_ambiguous) return 'INBOUND_ORDER_AMBIGUOUS';
  if (current?.conversation_resumed) return 'CONVERSATION_ALREADY_RESUMED';
  if (current?.route_changed) return 'FOLLOWUP_ROUTE_CHANGED';
  if (await store.isContactBlocked(call.contact_id, call.channel)) return 'CONTACT_BLOCKED';
  if (narrativePayment === null) return 'NARRATIVE_PAYMENT_STATE_UNKNOWN';
  const paidNow = await store.hasVerifiedPayment(call.contact_id, call.workspace_id!, call.call_id, call.provider);
  if (paidNow !== narrativePayment) return 'PAYMENT_STATE_CHANGED';
  if (current?.schedule_changed) return 'FOLLOWUP_SCHEDULE_CHANGED';
  if (call.followup_schedule_version !== undefined && !narrativeSchedule) return 'NARRATIVE_SCHEDULE_STATE_UNKNOWN';
  return null;
}

export async function runPostCallFollowup(
  input: PostCallFollowupInput,
  deps: PostCallFollowupDependencies
): Promise<PostCallFollowupResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => performance.now());
  const startedAt = now();
  const maxProcessingMs = input.max_processing_ms;
  if (maxProcessingMs !== undefined && (!Number.isFinite(maxProcessingMs) || maxProcessingMs < 0)) {
    throw new Error('POST_CALL_FOLLOWUP_INVALID_PROCESSING_BUDGET');
  }
  const limit = input.limit ?? DEFAULT_LIMIT;
  const graceSeconds = input.grace_seconds ?? DEFAULT_GRACE_SECONDS;

  log('calls.post_call_followup.started', { trace_id: input.trace_id, call_id: input.call_id ?? null, grace_seconds: graceSeconds });
  if (!input.call_id) await deps.store.expireStaleAcceptedCalls?.({
    timeout_seconds: CALL_START_TIMEOUT_SECONDS,
  });

  const pending = await deps.store.listPendingFollowups({
    limit,
    grace_seconds: graceSeconds,
    ...(input.call_id ? { call_id: input.call_id } : {}),
  });
  log('calls.post_call_followup.candidates', {
    trace_id: input.trace_id, call_id: input.call_id ?? null,
    grace_seconds: graceSeconds, count: pending.length,
  });
  if (pending.length === 0 && input.call_id && deps.store.explainFollowupExclusion) {
    log('calls.post_call_followup.excluded', { trace_id: input.trace_id, call_id: input.call_id,
      reason: await deps.store.explainFollowupExclusion(input.call_id, graceSeconds) });
  }
  const findings: PostCallFollowupResult['findings'] = [];
  let examined = 0;
  let deferred = 0;
  let sent = 0;
  let revoked = 0;
  let skipped = 0;
  let failed = 0;

  for (const call of pending) {
    if (maxProcessingMs !== undefined && now() - startedAt >= maxProcessingMs) {
      // These candidates have no send, revocation or completion effect. They
      // remain eligible for the next worker rather than being counted examined.
      deferred = pending.length - examined;
      break;
    }
    examined += 1;
    try {
      // `pending` is intentionally a snapshot. A registrar_resultado or
      // webhook can commit DNC after listPendingFollowups returns, so the
      // adapter re-reads under the call lock immediately before this row can
      // enter any outbound path. When it finds DNC, the adapter also performs
      // the canonical revocation and completion marker in that same durable
      // operation; no provider call is made here.
      const revalidated = await deps.store.revalidateFollowup?.({
        call_id: call.call_id,
        trace_id: input.trace_id,
      });
      if (revalidated?.do_not_contact) {
        findings.push({ call_id: call.call_id, action: 'revoke_contact', reason: 'DO_NOT_CONTACT' });
        revoked += 1;
        continue;
      }

      // DNC is a contact/channel fact. Decide it before workspace resolution,
      // blocking checks, or payment lookup so a legacy NULL-tenant call still
      // revokes and can never enter an outbound branch.
      if (call.do_not_contact) {
        await deps.store.revokeContact({
          contact_id: call.contact_id,
          call_id: call.call_id,
          trace_id: input.trace_id,
        });
        await deps.store.markFollowupCompleted({
          call_id: call.call_id,
          contact_id: call.contact_id,
          conversation_id: call.conversation_id,
          trace_id: input.trace_id,
        });
        findings.push({ call_id: call.call_id, action: 'revoke_contact', reason: 'DO_NOT_CONTACT' });
        revoked += 1;
        continue;
      }

      // A provider-accepted delivery needs only its missing durable marker.
      // Reconcile before contact policy or context generation; this branch has
      // no compositor/sender and cannot restore a revoked permission.
      const reconciled = await deps.store.reconcileAcceptedFollowup?.(call, input.trace_id);
      if (reconciled === 'accepted' || reconciled === 'revoked') {
        findings.push({ call_id: call.call_id, action: reconciled === 'revoked' ? 'revoke_contact' : 'send',
          reason: reconciled === 'revoked' ? 'DO_NOT_CONTACT' : 'PROVIDER_ACCEPTANCE_RECONCILED' });
        if (reconciled === 'revoked') revoked++; else sent++;
        log('calls.post_call_followup.acceptance_reconciled', { call_id: call.call_id,
          trace_id: input.trace_id, do_not_contact: reconciled === 'revoked', receipt_is_phone_delivery: false });
        continue;
      }

      // An in-call opt-out claim is neither a revocation nor permission to
      // send: hold until the final analysis settles it. Past the recovery
      // window, close the call without sending and leave consent untouched.
      if (call.do_not_contact_unresolved) {
        const expired = call.do_not_contact_unresolved === 'expired';
        await recordDeferral(deps, call, expired ? 'DO_NOT_CONTACT_UNRESOLVED_EXPIRED' : 'DO_NOT_CONTACT_UNRESOLVED');
        if (expired) {
          await deps.store.markFollowupCompleted({
            call_id: call.call_id,
            contact_id: call.contact_id,
            conversation_id: call.conversation_id,
            trace_id: input.trace_id,
          });
        }
        findings.push({ call_id: call.call_id, action: 'skip', reason: 'DO_NOT_CONTACT_UNRESOLVED' });
        skipped += 1;
        continue;
      }

      if (revalidated?.inbound_order_ambiguous) {
        findings.push({ call_id: call.call_id, action: 'skip', reason: 'INBOUND_ORDER_AMBIGUOUS' });
        skipped += 1;
        continue;
      }

      if (revalidated?.conversation_resumed) {
        findings.push({ call_id: call.call_id, action: 'skip', reason: 'CONVERSATION_ALREADY_RESUMED' });
        skipped += 1;
        continue;
      }

      // Un contacto ya bloqueado por cualquier otro motivo no recibe outbound
      // comercial — mismo guardrail que rige cualquier otro mensaje saliente.
      if (await deps.store.isContactBlocked(call.contact_id, call.channel)) {
        findings.push({ call_id: call.call_id, action: 'skip', reason: 'CONTACT_BLOCKED' });
        skipped += 1;
        continue;
      }

      if (!call.workspace_id) {
        findings.push({ call_id: call.call_id, action: 'skip', reason: 'WORKSPACE_UNRESOLVED' });
        skipped += 1;
        continue;
      }

      const paymentVerified = await deps.store.hasVerifiedPayment(
        call.contact_id,
        call.workspace_id,
        call.call_id,
        call.provider,
      );
      const verdict = decidePostCallFollowup({
        status: call.status,
        result: call.result,
        reportedResult: call.reported_result,
        analysisStatus: call.analysis_status,
        paymentVerified,
        doNotContact: call.do_not_contact,
        endReason: call.disconnection_reason,
      });

      if (verdict.action === 'skip') {
        findings.push({ call_id: call.call_id, action: 'skip', reason: verdict.reason });
        skipped += 1;
        continue;
      }

      if (verdict.action === 'revoke_contact') {
        // Revoke first, then persist the system-call-result marker. If the
        // process crashes between them, the next sweep repeats the idempotent
        // permission event instead of hiding an incomplete revocation.
        await deps.store.revokeContact({
          contact_id: call.contact_id,
          call_id: call.call_id,
          trace_id: input.trace_id,
        });
        await deps.store.markFollowupCompleted({
          call_id: call.call_id,
          contact_id: call.contact_id,
          conversation_id: call.conversation_id,
          trace_id: input.trace_id,
        });
        findings.push({ call_id: call.call_id, action: 'revoke_contact', reason: verdict.reason });
        revoked += 1;
        continue;
      }

      // Agent A owns this message too. Persist the first authored draft before
      // any send so concurrent workers and delivery/marker recovery use one text.
      // Taken before composing: anything the contact writes while the follow-up is being composed makes it stale.
      const composedAfter = new Date();
      let content = await deps.store.readFollowupNarrative(call);
      let narrativeContext: PostCallNarrativeContext | undefined;
      let narrativeSchedule = content === null ? call.followup_schedule_version
        : deps.store.readFollowupNarrativeSchedule ? await deps.store.readFollowupNarrativeSchedule(call) : call.followup_schedule_version;
      let narrativePayment: boolean | null = content === null ? paymentVerified
        : deps.store.readFollowupNarrativePayment ? await deps.store.readFollowupNarrativePayment(call) : paymentVerified;
      if (content === null) {
        log('calls.post_call_followup.composition_started', { trace_id: input.trace_id, call_id: call.call_id });
        narrativeContext = await deps.store.loadNarrativeContext(call);
        const authored = await deps.composeFollowup({
          brief: verdict.brief,
          call: {
            call_id: call.call_id,
            status: call.status,
            result: call.result,
            analysis_status: call.analysis_status,
            disconnection_reason: call.disconnection_reason,
          },
          context: narrativeContext,
        });
        if (!authored.trim()) throw new Error('AGENT_A_FOLLOWUP_EMPTY_NARRATIVE');
        const authoredEgress = buildPostCallNarrativeEgress(authored, narrativeContext.selected_course);
        if (!verifyAuthorizedEgress({ content: authored, manifest: authoredEgress }).ok) throw new Error('AGENT_A_FOLLOWUP_UNSUPPORTED_NARRATIVE');
        content = await deps.store.commitFollowupNarrative(call, authored, narrativeContext.selected_course, paymentVerified);
        narrativePayment = deps.store.readFollowupNarrativePayment ? await deps.store.readFollowupNarrativePayment(call) : paymentVerified;
        narrativeSchedule = deps.store.readFollowupNarrativeSchedule ? await deps.store.readFollowupNarrativeSchedule(call) : call.followup_schedule_version;
        log('calls.post_call_followup.narrative_committed', { trace_id: input.trace_id, call_id: call.call_id });
      }
      let course = narrativeContext?.selected_course ?? null;
      if (protectedFactsInContentV1(content).some((fact) => fact.kind === 'offering')) {
        course = await deps.store.readFollowupNarrativeCourse?.(call) ?? course;
        if (!course) course = (await deps.store.loadNarrativeContext(call)).selected_course;
      }
      const authorizedEgress = buildPostCallNarrativeEgress(content, course);
      if (!verifyAuthorizedEgress({ content, manifest: authorizedEgress }).ok) throw new Error('AGENT_A_FOLLOWUP_UNSUPPORTED_NARRATIVE');
      // Financial and routing state can change while the model is composing.
      // A stale draft remains durable for audit; it is omitted under the same
      // identity, never silently resent on a later sweep with old payment copy.
      const currentBoundaryReason = (): Promise<string | null> =>
        postCallBoundaryReason(deps.store, call, input.trace_id, narrativeSchedule, narrativePayment);
      const retainReviewDisposition = async (reason: string) => {
        if (reason === 'PAYMENT_STATE_CHANGED' || reason === 'NARRATIVE_PAYMENT_STATE_UNKNOWN' || reason === 'FOLLOWUP_SCHEDULE_CHANGED' || reason === 'NARRATIVE_SCHEDULE_STATE_UNKNOWN') {
          const recorded = await deps.store.recordFollowupReview?.(call, { reason, trace_id: input.trace_id });
          log('calls.post_call_followup.review_disposition', { trace_id: input.trace_id, call_id: call.call_id, reason, recorded: recorded ?? false });
        }
      };
      let boundaryReason = await currentBoundaryReason();
      if (boundaryReason) {
        await retainReviewDisposition(boundaryReason);
        findings.push({ call_id: call.call_id, action: boundaryReason === 'DO_NOT_CONTACT' ? 'revoke_contact' : 'skip', reason: boundaryReason });
        if (boundaryReason === 'DO_NOT_CONTACT') revoked++; else skipped++;
        continue;
      }

      // Lane: a Meta-owned WhatsApp route sends through the per-chat system job lane, not from here. The job
      // carries everything the send needs; the ledger row is parked until the lane settles it.
      if (laneOn('POST_CALL') && call.channel === 'whatsapp' && deps.store.enqueueLaneFollowup) {
        const lane = await deps.store.enqueueLaneFollowup({ call, content, authorizedEgress, brief: verdict.brief,
          narrative_schedule: narrativeSchedule ?? null, narrative_payment: narrativePayment, trace_id: input.trace_id, composed_after: composedAfter });
        if (lane !== 'not_lane') {
          log('calls.post_call_followup.lane_enqueued', { trace_id: input.trace_id, call_id: call.call_id, lane, idempotency_key: `post-call:${call.call_id}` });
          findings.push({ call_id: call.call_id, action: 'skip', reason: lane === 'queued' ? 'QUEUED_ON_LANE' : 'LANE_LEDGER_NOT_CLAIMABLE' });
          skipped += 1;
          continue;
        }
      }

      // The sender performs additional awaited policy/lease work. Recheck
      // again after that work, immediately before the physical provider send.
      // An accepted idempotent replay returns before this hook and can still
      // recover its completion marker after the chat resumes.
      log('calls.post_call_followup.outbound_requested', { trace_id: input.trace_id, call_id: call.call_id, idempotency_key: `post-call:${call.call_id}` });
      const delivery = await deps.sendOutbound({
        workspaceId: call.workspace_id,
        contactId: call.contact_id,
        conversationId: call.conversation_id,
        text: content,
        authorizedEgress,
        idempotencyKey: `post-call:${call.call_id}`,
        preferredChannel: call.channel,
        purpose: 'conversational',
        beforeSend: async () => {
          boundaryReason = await currentBoundaryReason();
          log('calls.post_call_followup.physical_boundary', { trace_id: input.trace_id, call_id: call.call_id, allowed: boundaryReason === null, reason: boundaryReason });
          return boundaryReason === null;
        },
      });

      log('calls.post_call_followup.outbound_result', { trace_id: input.trace_id, call_id: call.call_id, outcome: delivery.outcome, reason: delivery.reason === null ? null : technicalCode(delivery.reason, 'OUTBOUND_UNCLASSIFIED_FAILURE'), delivery_id: delivery.deliveryId, receipt_is_phone_delivery: false });
      if (delivery.outcome !== 'sent') {
        if (boundaryReason) {
          await retainReviewDisposition(boundaryReason);
          findings.push({ call_id: call.call_id, action: boundaryReason === 'DO_NOT_CONTACT' ? 'revoke_contact' : 'skip', reason: boundaryReason });
          if (boundaryReason === 'DO_NOT_CONTACT') revoked++; else skipped++;
          continue;
        }
        failed += 1;
        const failureReason = technicalCode(delivery.reason ?? `OUTBOUND_${delivery.outcome.toUpperCase()}`, 'OUTBOUND_UNCLASSIFIED_FAILURE');
        findings.push({ call_id: call.call_id, action: 'error', reason: failureReason });
        // A hold proves nothing was sent for an operational reason: defer without spending an attempt.
        if (isOperationalHold(failureReason)) await recordDeferral(deps, call, failureReason);
        else await recordFailedAttempt(deps, call, input.trace_id, failureReason);
        continue;
      }

      await deps.store.markFollowupCompleted({
        call_id: call.call_id,
        contact_id: call.contact_id,
        conversation_id: call.conversation_id,
        trace_id: input.trace_id,
        followup: verdict.brief,
      });

      log('calls.post_call_followup.marker_committed', { trace_id: input.trace_id, call_id: call.call_id });
      findings.push({
        call_id: call.call_id,
        action: 'send',
        reason: verdict.reason,
      });
      sent += 1;
    } catch (error) {
      failed += 1;
      const failureCode = technicalCode(error instanceof Error ? error.message : null);
      findings.push({ call_id: call.call_id, action: 'error', reason: failureCode });
      await recordFailedAttempt(deps, call, input.trace_id, failureCode);
      log('calls.post_call_followup.failed', {
        trace_id: input.trace_id,
        call_id: call.call_id,
        error_code: technicalCode(error instanceof Error ? error.message : null),
      });
    }
  }

  for (const finding of findings) log('calls.post_call_followup.finding', { trace_id: input.trace_id, ...finding });
  const result: PostCallFollowupResult = {
    trace_id: input.trace_id,
    examined,
    deferred,
    sent,
    revoked,
    skipped,
    failed,
    findings,
  };

  log('calls.post_call_followup.completed', {
    trace_id: input.trace_id,
    call_id: input.call_id ?? null,
    examined,
    deferred,
    sent,
    revoked,
    skipped,
    failed,
  });

  return result;
}
