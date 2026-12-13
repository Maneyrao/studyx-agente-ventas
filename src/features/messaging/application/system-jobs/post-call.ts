import type { PostCallFollowupStore, TerminalCallForFollowup } from '@/features/calls/ports/post-call-followup-store';
import type { PostCallFollowupBriefV1 } from '@/features/calls/domain/post-call-followup';
import { systemJobHandlers, systemJobSettlers } from '../run-whatsapp-system-job';

/** Everything the send needs, authored and boundary-checked by the sweep before it enqueued. */
type PostCallPayload = {
  call: TerminalCallForFollowup; content: string; authorized_egress: never; brief: PostCallFollowupBriefV1;
  narrative_schedule: string | null; narrative_payment: boolean | null; trace_id: string;
};
const REVIEW_REASONS = ['PAYMENT_STATE_CHANGED', 'NARRATIVE_PAYMENT_STATE_UNKNOWN', 'FOLLOWUP_SCHEDULE_CHANGED', 'NARRATIVE_SCHEDULE_STATE_UNKNOWN'] as const;
const BOUNDARY_REASONS: readonly string[] = ['DO_NOT_CONTACT', 'INBOUND_ORDER_AMBIGUOUS', 'CONVERSATION_ALREADY_RESUMED',
  'FOLLOWUP_ROUTE_CHANGED', 'CONTACT_BLOCKED', ...REVIEW_REASONS];
const LANE_REFUSALS: readonly string[] = ['FOLLOWUP_LEDGER_NOT_QUEUED', 'PILOT_SCOPE_DENIED'];
const OWNER_CHANGED = 'WHATSAPP_SCHEDULE_OWNER_CHANGED';
// The database client is loaded on first use: importing this file only registers the handler.
const loadSql = async () => (await import('@/lib/db/orchestrator')).sql;
const store = async () => {
  const { PostgresPostCallFollowupStore } = await import('@/features/calls/adapters/postgres-post-call-followup-store');
  return new PostgresPostCallFollowupStore(await loadSql());
};

systemJobHandlers.post_call = async (job) => {
  const { postCallBoundaryReason } = await import('@/features/calls/application/post-call-followup');
  const { isPilotConversationAllowed } = await import('../../adapters/postgres-whatsapp-pilot-policy');
  const { createManagedOutboundSender } = await import('../../adapters/managed-outbound');
  const p = job.payload as PostCallPayload;
  const { call } = p;
  // Last look before the physical send: the row must still be parked, and the pilot gate must still allow it.
  if (!await (await store()).isLaneFollowupLive(call.call_id)) return { outcome: 'rejected_by_policy', reason: 'FOLLOWUP_LEDGER_NOT_QUEUED' };
  const sender = job.chatKey.slice(`${job.scope.workspaceId}:${job.scope.wabaId}:${job.scope.phoneNumberId}:`.length);
  if (!await isPilotConversationAllowed(await loadSql(), { workspaceId: call.workspace_id!, contactId: call.contact_id, conversationId: call.conversation_id }, sender, 'followup')) {
    return { outcome: 'rejected_by_policy', reason: 'PILOT_SCOPE_DENIED' };
  }
  let boundary: string | null = null;
  const delivery = await createManagedOutboundSender(await loadSql(), undefined, undefined, false, undefined, true)({
    workspaceId: call.workspace_id!, contactId: call.contact_id, conversationId: call.conversation_id, text: p.content,
    authorizedEgress: p.authorized_egress, idempotencyKey: job.idempotencyKey, preferredChannel: call.channel, purpose: 'conversational', leaseGuard: job.leaseOwned,
    // Financial and routing state can change between compose and send: the same check as the sweep, at the physical boundary.
    beforeSend: async () => { boundary = await postCallBoundaryReason(await store(), call, p.trace_id, p.narrative_schedule, p.narrative_payment); return boundary === null; },
  });
  if (delivery.outcome === 'sent') return { outcome: 'sent', reason: null };
  if (boundary) return { outcome: 'rejected_by_policy', reason: boundary };
  return { outcome: delivery.outcome, reason: delivery.reason };
};

/** Post-send ledger branches of the sweep, moved here. Idempotent: a re-run lands on the same row state. */
systemJobSettlers.post_call = async (job, settlement) => {
  const p = job.payload as PostCallPayload;
  const { call } = p;
  const ledger = await store();
  if (settlement.classification === 'completed') {
    await (ledger as PostCallFollowupStore).markFollowupCompleted({ call_id: call.call_id, contact_id: call.contact_id, conversation_id: call.conversation_id,
      trace_id: p.trace_id, followup: p.brief });
    return;
  }
  if (settlement.state === 'dead' && settlement.reason === OWNER_CHANGED) {
    // The number no longer belongs to Meta: the sweep's own path takes the row back.
    await ledger.recordLaneOutcome({ call_id: call.call_id, reason: settlement.reason, release: true });
    return;
  }
  if (settlement.state === 'dead' && (BOUNDARY_REASONS.includes(settlement.reason) || LANE_REFUSALS.includes(settlement.reason))) {
    if ((REVIEW_REASONS as readonly string[]).includes(settlement.reason)) {
      await ledger.recordFollowupReview(call, { reason: settlement.reason as typeof REVIEW_REASONS[number], trace_id: p.trace_id });
    }
    await ledger.recordLaneOutcome({ call_id: call.call_id, reason: settlement.reason, release: false });
    return;
  }
  if (settlement.state === 'dead') {
    await ledger.recordLaneFailure({ call_id: call.call_id, error_code: settlement.reason });
    return;
  }
  // Superseded, expired, rescheduled or backing off: the lane owns the retry; the ledger only keeps the reason.
  await ledger.recordLaneOutcome({ call_id: call.call_id, reason: settlement.reason, release: false });
};
