import { applyWhatsAppReceiptToOrigin } from './whatsapp-receipt-application';
import { isPilotConversationAllowed } from './postgres-whatsapp-pilot-policy';
import { isExplicitOptOut } from '@/lib/heuristics/opt-out';
import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { authorizeDeliveryContinuation } from '@/lib/services/delivery-continuation.service';
import { recordDeliveryReport } from '@/lib/services/decision.service';
import { reconcileCourseMaterialDelivery } from '@/features/programs/application/reconcile-course-material-delivery';
import { courseProgramAssetV1, courseProgramUrlV1, courseProgramImageUrlV1 } from '@/shared/catalog/course-programs';
import { loadMessagingChannelsConfig } from '@/lib/config';
import { evaluateSendEligibility } from '../domain/eligibility';
import { ConfirmedChannelError, type WhatsAppMediaChannel } from '../ports/message-channel';
import type { WhatsAppScope, WhatsAppRouteStore } from '../ports/whatsapp-route';
import { PostgresWhatsAppRouteStore, isWhatsAppNumberBusyForOtherContact, hasUncertainWhatsAppSendForContact } from './postgres-whatsapp-route-store';
import { PostgresChannelIdentityStore } from './postgres-channel-identity-store';
import { WhatsAppCloudChannel } from './whatsapp-cloud.channel';

export type AuthorizedWhatsAppPart = { id: string; attempt: number; text?: string };
export type DirectWhatsAppInput = { scope: WhatsAppScope; revision: number; traceId: string; deadlineAt?: number; parts: AuthorizedWhatsAppPart[] };
export type DirectWhatsAppResult = { outboundId: string; outcome: 'held' | 'uncertain' | 'accepted' | 'failed' | 'delivered' | 'read'; reason?: string };
export type DirectWhatsAppDeps = {
  db?: DbClient; routes?: WhatsAppRouteStore; channel?: WhatsAppMediaChannel;
  authorizeContinuation?: typeof authorizeDeliveryContinuation;
  recordReport?: typeof recordDeliveryReport;
  sleep?: (ms: number) => Promise<void>;
};
type Part = { conversation_id:string; destination: string; content: string; metadata: Record<string, unknown>; contact_id: string; window_open: boolean; fresh: boolean; invitation_current: boolean; opt_out_ack: boolean; inbound_content: string };
type Attempt = { outbound_id: string; trace_id: string; attempt: number; provider_message_id: string | null; accepted_at: Date | null;
  sent_at: Date | null; delivered_at: Date | null; read_at: Date | null; failed_at: Date | null; route_token: string; error_code: string | null };

/** Persisted part identity is authoritative. Input text never grants authorization. */
async function loadPart(db: DbClient, i: DirectWhatsAppInput, part: AuthorizedWhatsAppPart): Promise<Part | null> {
  const s = i.scope;
  const [row] = await db<Part[]>`SELECT od.conversation_id,od.destination,m.content,m.metadata,od.contact_id,origin.content AS inbound_content,
    (ad.intent='opt_out' AND ad.response_type='opt_out_ack' AND ad.reason_code='EXPLICIT_OPT_OUT_ACK'
      AND p.part_index=0 AND origin.metadata @> '{"opt_out_ack_eligible":true}'::jsonb) AS opt_out_ack,
    (od.call_offer_cycle_id IS NULL OR EXISTS(SELECT 1 FROM conversation_sales_context_states_v1 s
      WHERE s.conversation_id=od.conversation_id AND s.contact_id=od.contact_id AND s.workspace_id=${s.workspaceId}::uuid
        AND coalesce(s.call_offer_cycle_id,s.conversation_id)=od.call_offer_cycle_id
        AND s.call_preference='unknown' AND s.call_offer_status IN ('not_offered','offered')
        AND s.call_offer_count + CASE WHEN s.silence_offer_reservation IS NULL THEN 0 ELSE 1 END < 2)) AS invitation_current,
    EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox cap WHERE cap.kind='message'
      AND cap.workspace_id=${s.workspaceId}::uuid AND cap.business_account_id=${s.wabaId} AND cap.phone_number_id=${s.phoneNumberId}
      AND cap.payload#>>'{message,from}'=si.sender_id AND cap.occurred_at > clock_timestamp()-interval '24 hours'
      AND cap.occurred_at <= clock_timestamp()) AS window_open,
    NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox cap WHERE cap.kind='message'
      AND cap.workspace_id=${s.workspaceId}::uuid AND cap.business_account_id=${s.wabaId} AND cap.phone_number_id=${s.phoneNumberId}
      AND cap.payload#>>'{message,from}'=si.sender_id
      AND (cap.occurred_at,cap.received_at) > (SELECT source.occurred_at,source.received_at
        FROM studyx_private.whatsapp_webhook_inbox source WHERE source.kind='message'
          AND source.workspace_id=si.workspace_id AND source.business_account_id=si.waba_id AND source.phone_number_id=si.phone_number_id
          AND source.payload#>>'{message,from}'=si.sender_id AND coalesce(source.direct_batch_id,source.preview_batch_id)=origin.batch_id
        ORDER BY source.occurred_at DESC,source.received_at DESC LIMIT 1)
      AND coalesce(cap.direct_batch_id,cap.preview_batch_id) IS DISTINCT FROM origin.batch_id) AS fresh
    FROM outbound_deliveries od JOIN messages m ON m.id=od.message_id AND m.direction='outbound'
    JOIN agent_decision_outbound_parts p ON p.message_id=m.id
    JOIN agent_decisions ad ON ad.id=p.decision_id AND ad.trace_id=${i.traceId}::uuid
    JOIN messages origin ON origin.id=ad.turn_id AND origin.direction='inbound' AND origin.conversation_id=od.conversation_id
      AND origin.contact_id=od.contact_id AND m.in_reply_to=origin.id
    JOIN conversations c ON c.id=od.conversation_id AND c.contact_id=od.contact_id AND c.channel='whatsapp' AND c.status='open'
    JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id AND t.unusable_at IS NULL
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
      AND si.workspace_id=${s.workspaceId}::uuid AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId}
    JOIN workspace_contacts wc ON wc.contact_id=c.contact_id AND wc.workspace_id=si.workspace_id AND wc.lifecycle_status='active'
    JOIN workspaces w ON w.id=wc.workspace_id AND w.status='active'
    WHERE od.message_id=${part.id}::uuid AND od.attempt_count=${part.attempt}
      AND od.provider='whatsapp_cloud' AND od.integration_id=${s.wabaId + ':' + s.phoneNumberId}
      AND NOT EXISTS(SELECT 1 FROM agent_decision_outbound_parts earlier
        JOIN outbound_deliveries pending ON pending.message_id=earlier.message_id
        WHERE earlier.decision_id=p.decision_id AND earlier.part_index<p.part_index AND pending.state NOT IN ('submitted','delivered'))
      AND od.channel='whatsapp' AND regexp_replace(od.destination,'^\\+','')=si.sender_id`;
  // E.164 rows from legacy bridges use a leading +; new scoped sender identities do not.
  return row ?? null;
}
function outcome(row: Attempt): DirectWhatsAppResult {
  return { outboundId: row.outbound_id, outcome: row.read_at ? 'read' : row.delivered_at ? 'delivered' : row.failed_at ? 'failed'
    : row.accepted_at ? 'accepted' : 'uncertain', ...(row.error_code ? { reason: row.error_code } : {}) };
}
async function prior(db: DbClient, id: string) {
  const [row] = await db<Attempt[]>`SELECT * FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${id}::uuid`;
  return row;
}
async function settleConfirmedRefusal(db:DbClient,row:Attempt,deps:DirectWhatsAppDeps){
  const [canonical]=await db`SELECT state FROM outbound_deliveries WHERE message_id=${row.outbound_id}::uuid AND attempt_count=${row.attempt}`;
  if(canonical?.state==='dead_letter')return;
  await (deps.recordReport??recordDeliveryReport)({outbound_id:row.outbound_id,trace_id:row.trace_id,delivery_attempt:row.attempt,
    status:'failed',botpress_message_id:null,replayed:true,error_code:row.error_code??'WHATSAPP_CONFIRMED_REFUSAL'});
  await db`UPDATE outbound_deliveries SET state='dead_letter',physical_send_completed_at=coalesce(physical_send_completed_at,clock_timestamp())
    WHERE message_id=${row.outbound_id}::uuid AND attempt_count=${row.attempt} AND state='failed_retryable' AND provider_message_id IS NULL`;
  await db`UPDATE outbox_events oe SET state='dead_letter',last_error_code=${row.error_code},lease_until=NULL,leased_by=NULL
    FROM outbound_deliveries od WHERE oe.delivery_id=od.id AND od.message_id=${row.outbound_id}::uuid AND od.attempt_count=${row.attempt}
      AND od.state='dead_letter' AND oe.state='failed_retryable'`;
}
/**
 * Follow-ups scheduled when a decision was committed assume its message reaches the customer. Once every part of
 * that decision is cancelled unsent, they are cancelled in the same transaction (CAS on pending / offered).
 */
async function cancelFollowupsOfUnsentDecision(tx: DbClient, messageId: string, reason: string) {
  const parts = tx`SELECT sibling.message_id FROM agent_decision_outbound_parts own
    JOIN agent_decision_outbound_parts sibling ON sibling.decision_id=own.decision_id WHERE own.message_id=${messageId}::uuid
      AND NOT EXISTS(SELECT 1 FROM agent_decision_outbound_parts other JOIN outbound_deliveries od ON od.message_id=other.message_id
        WHERE other.decision_id=own.decision_id AND od.state<>'cancelled')`;
  const followups = await tx<Array<{ id: string; offer_id: string; kind: string }>>`UPDATE course_bonus_followups
    SET status='cancelled',terminal_reason=${reason},claim_token=NULL,claimed_by=NULL,lease_until=NULL
    WHERE (status='pending' OR (status='ambiguous' AND terminal_reason='COURSE_BONUS_LANE_QUEUED'))
      AND source_outbound_message_id IN (${parts}) RETURNING id,offer_id,kind`;
  await tx`SELECT studyx_private.course_bonus_lane_settle(${followups.map(followup => followup.id)}::uuid[],'UNSENT_DECISION')`;
  for (const followup of followups) if (followup.kind === 'promotion_review') await tx`UPDATE promotion_offers
    SET status='cancelled',cancel_reason=${reason} WHERE id=${followup.offer_id}::uuid AND status='pending_review'`;
  await tx`UPDATE agent_a_chat_followups SET state='cancelled',lease_token=NULL,lease_until=NULL,result_reason=${reason}
    WHERE state='offered' AND offer_message_id IN (${parts})`;
}
/**
 * A part held before any provider call because the customer wrote again, or the 24h window closed, will
 * never be sent: leaving it leased makes reconciliation later pause it as ambiguous. Cancel it only when
 * nothing was sent (no attempt row, no provider id); every other hold reason keeps the part retryable.
 * The route reservation is released by the caller's `finally`.
 */
const CANCELLABLE_HOLDS = new Set(['NEWER_INBOUND', 'WHATSAPP_WINDOW_CLOSED', 'CALL_INVITATION_EXPIRED']);
async function cancelUnsentPart(db: DbClient, part: AuthorizedWhatsAppPart, reason: string) {
  if (!CANCELLABLE_HOLDS.has(reason)) return;
  // One transaction (a savepoint when the caller already holds one): a delivery is never cancelled while its outbox event stays live.
  const atomically = 'begin' in db ? db.begin.bind(db) : db.savepoint.bind(db);
  const cancelled = await atomically(async (tx: DbClient) => {
    const rows = await tx`UPDATE outbound_deliveries od SET state='cancelled',lease_until=NULL,leased_by=NULL,last_error_code=${reason}
      WHERE od.message_id=${part.id}::uuid AND od.attempt_count=${part.attempt} AND od.provider_message_id IS NULL
        AND od.state IN ('pending','leased','failed_retryable')
        AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=od.message_id)
      RETURNING od.id`;
    if (rows.length) await tx`UPDATE outbox_events SET state='cancelled',lease_until=NULL,leased_by=NULL,last_error_code=${reason}
      WHERE delivery_id=${rows[0].id}::uuid AND state IN ('pending','leased','failed_retryable')`;
    if (rows.length) await cancelFollowupsOfUnsentDecision(tx, part.id, reason);
    return rows;
  });
  if (!cancelled.length) return;
  // A cancelled piece fails the course-material delivery so the programme can be offered again.
  await reconcileCourseMaterialDelivery(db, { messageId: part.id });
}
function media(metadata: Record<string, unknown>) {
  const p = metadata.course_program as { offering_code?: string; asset_version?: string; sha256?: string; kind?: string } | undefined;
  if (!p) return null;
  const asset = p.offering_code && courseProgramAssetV1(p.offering_code);
  if (!asset || p.asset_version !== asset.version || p.sha256 !== asset.sha256 || !['document','image'].includes(p.kind ?? ''))
    throw new Error('COURSE_PROGRAM_REGISTRY_MISMATCH');
  const image = p.kind === 'image';
  const url = image ? courseProgramImageUrlV1(asset.offering_code, process.env) : courseProgramUrlV1(asset.offering_code, process.env);
  if (!url) throw new Error('COURSE_PROGRAM_ASSET_UNAVAILABLE');
  return { kind: image ? 'image' as const : 'document' as const, mediaUrl: url, filename: image ? asset.image.filename : asset.filename };
}

/** Same committed message/part across providers. Never creates another business message. */
export async function sendAuthorizedWhatsAppParts(i: DirectWhatsAppInput, deps: DirectWhatsAppDeps = {}): Promise<DirectWhatsAppResult[]> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return i.parts.map(part => ({ outboundId: part.id, outcome: 'held', reason: 'DIRECT_DISABLED' }));
  const db = deps.db ?? sql;
  const routes = deps.routes ?? new PostgresWhatsAppRouteStore(db);
  const config = deps.channel ? null : loadMessagingChannelsConfig().whatsapp;
  const channel = deps.channel ?? (config ? new WhatsAppCloudChannel({ ...config, timeoutMs: Math.min(config.requestTimeoutMs, Math.max(1,(i.deadlineAt ?? Infinity)-Date.now()-500)), integrationId: `${i.scope.wabaId}:${i.scope.phoneNumberId}` }) : null);
  const results: DirectWhatsAppResult[] = [];
  for (const part of i.parts) {
    const held = (reason: string): DirectWhatsAppResult => ({ outboundId: part.id, outcome: 'held', reason });
    const existing = await prior(db, part.id);
    if (existing) {
      const [matching] = await db`SELECT 1 FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${part.id}::uuid
        AND workspace_id=${i.scope.workspaceId}::uuid AND waba_id=${i.scope.wabaId} AND phone_number_id=${i.scope.phoneNumberId}
        AND trace_id=${i.traceId}::uuid AND attempt=${part.attempt}`;
      if (!matching) { results.push(held('ATTEMPT_SCOPE_MISMATCH')); break; }
      if(existing.failed_at&&!existing.accepted_at){await settleConfirmedRefusal(db,existing,deps);await routes.release(i.scope,existing.route_token,'confirmed');}
      if (existing.accepted_at) {
        await (deps.recordReport ?? recordDeliveryReport)({ outbound_id: part.id, trace_id: i.traceId, delivery_attempt: part.attempt,
          status: 'submitted_to_botpress', botpress_message_id: existing.provider_message_id, replayed: true, error_code: null });
        await reconcileDirectWhatsAppReceipts(i.scope, { ...deps, db }, undefined, { outboundId: part.id, attempt: part.attempt });
        await routes.release(i.scope, existing.route_token, 'confirmed');
      }
      results.push(outcome((await prior(db, part.id))!)); if (!existing.accepted_at) break; continue;
    }
    if ((!deps.channel && config?.phoneNumberId !== i.scope.phoneNumberId) || !channel || channel.integrationId !== `${i.scope.wabaId}:${i.scope.phoneNumberId}`) { results.push(held('CHANNEL_SCOPE_MISMATCH')); break; }
    const requiredMs = (config?.requestTimeoutMs ?? 5000) + 500;
    if ((i.deadlineAt ?? Infinity)-Date.now() < requiredMs + (results.length ? 1500 : 0)) { results.push(held('SEND_DEADLINE_PENDING')); break; }
    if (results.length) await (deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(1500);
    const candidate = await loadPart(db,i,part);
    if(!candidate || !await isPilotConversationAllowed(db,{workspaceId:i.scope.workspaceId,contactId:candidate.contact_id,conversationId:candidate.conversation_id},candidate.destination,'message')) {results.push(held('PILOT_SCOPE_DENIED'));break;}
    const reservation = await routes.reserveIntent(i.scope, 'meta', i.revision, {logicalKey:`part:${part.id}`,outboundId:part.id,attempt:part.attempt,traceId:i.traceId});
    if (!reservation) {
      const row = await loadPart(db, i, part);
      const busy = row && await isWhatsAppNumberBusyForOtherContact(db, i.scope, 'meta', i.revision, row.contact_id,
        {kind:'part',outboundId:part.id,attempt:part.attempt,traceId:i.traceId});
      // This contact's own earlier send is unconfirmed: the new turn waits for it to settle or time out, it is not dropped.
      const ownUncertain = row && !busy && await hasUncertainWhatsAppSendForContact(db, i.scope, row.contact_id);
      results.push(held(busy ? 'WHATSAPP_NUMBER_BUSY' : ownUncertain ? 'WHATSAPP_CONTACT_SEND_UNCERTAIN' : 'ROUTE_OWNER_OR_REVISION_CHANGED')); break;
    }
    let disposition: 'confirmed' | 'not_sent' | 'uncertain' = 'not_sent';
    try {
      const row = await loadPart(db, i, part);
      if (!row || !row.window_open || !row.fresh) {
        const reason = !row ? 'PART_SCOPE_MISMATCH' : !row.window_open ? 'WHATSAPP_WINDOW_CLOSED' : 'NEWER_INBOUND';
        if (row) await cancelUnsentPart(db, part, reason);
        results.push(held(reason)); break;
      }
      if (!row.invitation_current) {
        await cancelUnsentPart(db, part, 'CALL_INVITATION_EXPIRED');
        results.push(held('CALL_INVITATION_EXPIRED')); break;
      }
      const facts = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(i.scope.workspaceId, row.contact_id);
      if (!facts || !evaluateSendEligibility(row.opt_out_ack && isExplicitOptOut(row.inbound_content)
        ? { ...facts, consentByChannel: { ...facts.consentByChannel, whatsapp: 'unknown' } } : facts).allowed) { results.push(held('CONTACT_NOT_ELIGIBLE')); break; }
      const content = verifyAuthorizedEgress({ content: row.content, manifest: row.metadata.authorized_egress });
      if (!content.ok) { results.push(held(`EGRESS_${content.reason}`)); break; }
      const asset = media(row.metadata);
      if(!await isPilotConversationAllowed(db,{workspaceId:i.scope.workspaceId,contactId:row.contact_id,conversationId:row.conversation_id},row.destination,asset?'media':'message')) {results.push(held('PILOT_SCOPE_DENIED'));break;}
      if (!await routes.markSending(i.scope,reservation.token)) { results.push(held('SEND_INTENT_OWNER_CHANGED')); break; }
      disposition = 'uncertain';
      const fence = await (deps.authorizeContinuation ?? authorizeDeliveryContinuation)({ outbound_id: part.id, trace_id: i.traceId, delivery_attempt: part.attempt });
      if (fence.outcome !== 'authorized') {
        if(fence.outcome==='not_owner'||fence.outcome==='superseded') disposition='not_sent';
        results.push(held(fence.reason ?? fence.outcome)); break;
      }
      // From this point a crash must retain both fences, even before HTTP starts.
      disposition = 'uncertain';
      const inserted = await db`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,revision,route_token,destination)
        VALUES(${part.id}::uuid,${part.attempt},${i.traceId}::uuid,${i.scope.workspaceId}::uuid,${i.scope.wabaId},${i.scope.phoneNumberId},${i.revision},${reservation.token}::uuid,${row.destination})
        ON CONFLICT(outbound_id) DO NOTHING RETURNING outbound_id`;
      if (!inserted.length) { results.push({ outboundId: part.id, outcome: 'uncertain', reason: 'CONCURRENT_SEND' }); break; }
      let response;
      try {
        const input = { destination: row.destination.replace(/^\+/u,''), correlationId: part.id };
        for (let request = 1; request <= 3; request++) {
          if(!await isPilotConversationAllowed(db,{workspaceId:i.scope.workspaceId,contactId:row.contact_id,conversationId:row.conversation_id},row.destination,asset?'media':'message')) throw new ConfirmedChannelError('permanent','PILOT_SCOPE_DENIED');
          await db`UPDATE studyx_private.whatsapp_direct_attempts SET request_count=request_count+1,retry_available_at=NULL
            WHERE outbound_id=${part.id}::uuid AND accepted_at IS NULL`;
          try {
            response = asset ? await (asset.kind === 'image' ? channel.sendImage({ ...input, ...asset }) : channel.sendDocument({ ...input, ...asset }))
              : await channel.sendText({ ...input, text: row.content });
            break;
          } catch (error) {
            const recoverable = error instanceof ConfirmedChannelError && error.kind === 'transient'
              && /^WHATSAPP_(?:429|4|80007|130429|131056|131048)$/u.test(error.code);
            if (!recoverable || request === 3) throw error;
            const delay = Math.max((error.retryAfterSeconds ?? 0) * 1000, request === 1 ? 5000 : 30000);
            if (delay > 60_000 || (i.deadlineAt ?? Infinity)-Date.now() < delay + requiredMs) throw error;
            await db`UPDATE studyx_private.whatsapp_direct_attempts SET error_code=${error.code},
              retry_available_at=clock_timestamp()+${delay}*interval '1 millisecond' WHERE outbound_id=${part.id}::uuid`;
            await (deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(delay);
            const fresh = await loadPart(db, i, part);
            const permission = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(i.scope.workspaceId, row.contact_id);
            const owner = await routes.resolve(i.scope);
            if (!fresh?.fresh || !fresh.window_open || !fresh.invitation_current || !permission || !evaluateSendEligibility(permission).allowed
              || owner?.owner !== 'meta' || owner.revision !== i.revision)
              throw new ConfirmedChannelError('permanent', 'WHATSAPP_RETRY_NO_LONGER_ALLOWED');
          }
        }
        if (!response) throw new Error('NO_ACCEPTANCE');
        if (!/^wamid\.[!-~]{1,506}$/u.test(response.providerMessageId)) throw new Error('INVALID_ACCEPTANCE');
      } catch (error) {
        const confirmed = error instanceof ConfirmedChannelError && !/^WHATSAPP_(?:5\d\d|408|131000)$/u.test(error.code);
        const reason = confirmed ? error.code : 'WHATSAPP_SEND_UNCERTAIN';
        await db`UPDATE studyx_private.whatsapp_direct_attempts SET error_code=${reason},failed_at=CASE WHEN ${confirmed} THEN now() ELSE NULL END WHERE outbound_id=${part.id}::uuid`;
        // Conservative: confirmed refusals are terminal in this invocation. No blind automatic retry.
        if (confirmed) {
          await settleConfirmedRefusal(db,(await prior(db,part.id))!,deps);
          disposition = 'confirmed';
        }
        results.push({ outboundId: part.id, outcome: confirmed ? 'failed' : 'uncertain', reason }); break;
      }
      await db`UPDATE studyx_private.whatsapp_direct_attempts SET provider_message_id=${response.providerMessageId},accepted_at=${response.acceptedAt}::timestamptz,error_code=NULL WHERE outbound_id=${part.id}::uuid`;
      await db`UPDATE outbound_deliveries SET physical_send_completed_at=coalesce(physical_send_completed_at,clock_timestamp()) WHERE message_id=${part.id}::uuid AND attempt_count=${part.attempt}`;
      // Legacy field names describe the existing report contract, not the provider.
      await (deps.recordReport ?? recordDeliveryReport)({ outbound_id: part.id, trace_id: i.traceId, delivery_attempt: part.attempt,
        status: 'submitted_to_botpress', botpress_message_id: response.providerMessageId, replayed: false, error_code: null });
      disposition = 'confirmed';
      await reconcileDirectWhatsAppReceipts(i.scope, { ...deps, db }, undefined, { outboundId: part.id, attempt: part.attempt });
      results.push(outcome((await prior(db, part.id))!));
    } finally { await routes.release(i.scope, reservation.token, disposition); }
  }
  return results;
}

/** A signed callback can recover the provider id when its original HTTP response was lost. */
async function recoverUnacknowledgedWhatsAppSends(scope: WhatsAppScope, deps: DirectWhatsAppDeps, captureId?: string) {
  const db = deps.db ?? sql;
  const rows = await db<{outbound_id: string; attempt: number; trace_id: string; provider_message_id: string; managed: boolean}[]>`
    SELECT * FROM studyx_private.whatsapp_recover_receipt_acceptance(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${captureId ?? null}::uuid)`;
  for (const row of rows) {
    if (!row.managed) await (deps.recordReport ?? recordDeliveryReport)({
      outbound_id: row.outbound_id, trace_id: row.trace_id, delivery_attempt: row.attempt,
      status: 'submitted_to_botpress', botpress_message_id: row.provider_message_id, replayed: true, error_code: null,
    });
  }
  return rows;
}

/** Inbox retains unmatched early receipts. Join only exact signed scope + wamid + recipient. */
export async function reconcileDirectWhatsAppReceipt(scope: WhatsAppScope, captureId: string, deps: DirectWhatsAppDeps = {}) {
  return reconcileDirectWhatsAppReceipts(scope, deps, captureId);
}
export async function reconcileDirectWhatsAppReceipts(scope: WhatsAppScope, deps: DirectWhatsAppDeps = {}, captureId?: string, currentAttempt?: {outboundId:string;attempt:number}) {
  const db = deps.db ?? sql;
  if (captureId || !currentAttempt) await recoverUnacknowledgedWhatsAppSends(scope, deps, captureId);
  // Send-path reconciliation is one exact attempt. An explicit history sweep
  // without a capture/attempt processes at most 100 recent accepted attempts.
  const rows = await db<Attempt[]>`WITH candidates AS (
    SELECT a.* FROM studyx_private.whatsapp_direct_attempts a
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.waba_id=${scope.wabaId} AND a.phone_number_id=${scope.phoneNumberId}
      AND a.accepted_at IS NOT NULL
      AND (${currentAttempt?.outboundId ?? null}::uuid IS NULL OR (a.outbound_id=${currentAttempt?.outboundId ?? null}::uuid AND a.attempt=${currentAttempt?.attempt ?? null}))
      AND (${captureId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_webhook_inbox capture
        WHERE capture.id=${captureId ?? null}::uuid AND capture.kind='status' AND capture.workspace_id=a.workspace_id
          AND capture.business_account_id=a.waba_id AND capture.phone_number_id=a.phone_number_id
          AND capture.message_id=a.provider_message_id AND capture.payload->>'recipient_id'=regexp_replace(a.destination,'^\\+','')))
    ORDER BY a.started_at DESC,a.outbound_id LIMIT 100
  ), evidence AS (
    SELECT a.outbound_id,min(i.occurred_at) FILTER(WHERE i.status='sent') sent_at,
      min(i.occurred_at) FILTER(WHERE i.status='delivered') delivered_at,
      min(i.occurred_at) FILTER(WHERE i.status='read') read_at,min(i.occurred_at) FILTER(WHERE i.status='failed') failed_at
    FROM candidates a JOIN studyx_private.whatsapp_webhook_inbox i
      ON i.workspace_id=a.workspace_id AND i.business_account_id=a.waba_id AND i.phone_number_id=a.phone_number_id
      AND i.kind='status' AND i.message_id=a.provider_message_id
      AND (i.payload->>'recipient_id')=regexp_replace(a.destination,'^\\+','')
      AND i.occurred_at BETWEEN a.started_at-interval '5 minutes' AND clock_timestamp()+interval '5 minutes'
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.waba_id=${scope.wabaId} AND a.phone_number_id=${scope.phoneNumberId}
      AND (${captureId ?? null}::uuid IS NULL OR i.id=${captureId ?? null}::uuid) AND a.accepted_at IS NOT NULL
    GROUP BY a.outbound_id)
    UPDATE studyx_private.whatsapp_direct_attempts a SET sent_at=least(a.sent_at,e.sent_at), delivered_at=least(a.delivered_at,e.delivered_at),
      read_at=least(a.read_at,e.read_at),failed_at=least(a.failed_at,e.failed_at) FROM evidence e WHERE a.outbound_id=e.outbound_id RETURNING a.*`;
  for (const row of rows) {
    const at = row.delivered_at ?? row.read_at;
    if (row.provider_message_id && (at || row.failed_at)) await applyWhatsAppReceiptToOrigin(db,row.outbound_id,row.attempt,row.provider_message_id,!!at);
    const [canonical] = await db`SELECT state FROM outbound_deliveries WHERE message_id=${row.outbound_id}::uuid`;
    if (at && canonical && !['delivered','cancelled','dead_letter'].includes(String(canonical.state))) await (deps.recordReport ?? recordDeliveryReport)({ outbound_id: row.outbound_id, trace_id: row.trace_id, delivery_attempt: row.attempt,
      status: 'delivered', botpress_message_id: row.provider_message_id, replayed: false, error_code: null, delivered_at: new Date(at).toISOString() });
    if (row.provider_message_id && (row.sent_at || at || row.failed_at)) {
      await (deps.routes ?? new PostgresWhatsAppRouteStore(db)).release(scope, row.route_token, 'confirmed');
    }
    const applied=row.read_at?'read':row.delivered_at?'delivered':row.failed_at?'failed':null;
    if(applied)await db`UPDATE studyx_private.whatsapp_direct_attempts SET receipt_applied_status=${applied}
      WHERE outbound_id=${row.outbound_id}::uuid AND attempt=${row.attempt} AND provider_message_id=${row.provider_message_id}
        AND ${applied}=CASE WHEN read_at IS NOT NULL THEN 'read' WHEN delivered_at IS NOT NULL THEN 'delivered' WHEN failed_at IS NOT NULL THEN 'failed' END`;
  }
  return rows.length;
}

/** Bounded evidence repair only: never calls a channel or creates a send. */
export async function recoverAcceptedWhatsAppEvidence(scope: WhatsAppScope,deps: DirectWhatsAppDeps={},limit=50):Promise<{reconciled:number}> {
  const db=deps.db??sql;
  const bound=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:50));
  const unacknowledged = await recoverUnacknowledgedWhatsAppSends(scope, deps);
  for (const row of unacknowledged) {
    await reconcileDirectWhatsAppReceipts(scope, {...deps, db}, undefined, {outboundId: row.outbound_id, attempt: row.attempt});
  }
  // Canonical acceptance may commit before the asynchronous attempt projection.
  await db`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,
    revision,route_token,destination,provider_message_id,accepted_at,started_at)
    SELECT od.message_id,od.attempt_count,d.route_token,intent.workspace_id,intent.waba_id,intent.phone_number_id,
      intent.revision,d.route_token,od.destination,od.provider_message_id,od.submitted_at,d.started_at
    FROM studyx_private.whatsapp_async_dispatches d JOIN outbound_deliveries od
      ON od.contact_id=d.contact_id AND od.idempotency_key=d.idempotency_key AND od.provider='whatsapp_cloud'
      AND od.integration_id=${scope.wabaId+':'+scope.phoneNumberId} AND od.state IN ('submitted','delivered')
      AND od.provider_message_id IS NOT NULL
    JOIN studyx_private.whatsapp_send_intents intent ON intent.route_token=d.route_token AND intent.owner='meta'
      AND intent.workspace_id=d.workspace_id AND intent.contact_id=d.contact_id
    WHERE d.workspace_id=${scope.workspaceId}::uuid AND intent.waba_id=${scope.wabaId} AND intent.phone_number_id=${scope.phoneNumberId}
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_direct_attempts a WHERE a.outbound_id=od.message_id)
    ORDER BY d.started_at LIMIT ${bound} ON CONFLICT(outbound_id) DO NOTHING`;
  const attempts=await db<Attempt[]>`SELECT a.* FROM studyx_private.whatsapp_direct_attempts a
    JOIN outbound_deliveries od ON od.message_id=a.outbound_id AND od.attempt_count=a.attempt
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.waba_id=${scope.wabaId} AND a.phone_number_id=${scope.phoneNumberId}
      AND a.accepted_at IS NOT NULL AND od.state NOT IN ('dead_letter','cancelled')
      AND (od.state NOT IN ('submitted','delivered') OR od.physical_send_completed_at IS NULL
        OR a.receipt_applied_status IS DISTINCT FROM CASE WHEN a.read_at IS NOT NULL THEN 'read' WHEN a.delivered_at IS NOT NULL THEN 'delivered' WHEN a.failed_at IS NOT NULL THEN 'failed' END
        OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i
          WHERE i.workspace_id=a.workspace_id AND i.business_account_id=a.waba_id AND i.phone_number_id=a.phone_number_id
            AND i.kind='status' AND i.message_id=a.provider_message_id AND i.payload->>'recipient_id'=regexp_replace(a.destination,'^\\+','')
            AND i.occurred_at BETWEEN a.started_at-interval '5 minutes' AND clock_timestamp()+interval '5 minutes'
            AND ((i.status='read' AND a.read_at IS NULL) OR (i.status='delivered' AND a.delivered_at IS NULL) OR (i.status='failed' AND a.failed_at IS NULL))))
    ORDER BY a.started_at LIMIT ${bound}`;
  for(const row of attempts){
    const [canonical]=await db`SELECT state FROM outbound_deliveries WHERE message_id=${row.outbound_id}::uuid`;
    if(canonical?.state!=='delivered')await (deps.recordReport??recordDeliveryReport)({outbound_id:row.outbound_id,trace_id:row.trace_id,
      delivery_attempt:row.attempt,status:'submitted_to_botpress',botpress_message_id:row.provider_message_id,replayed:true,error_code:null});
    await db`UPDATE outbound_deliveries SET physical_send_completed_at=coalesce(physical_send_completed_at,clock_timestamp())
      WHERE message_id=${row.outbound_id}::uuid AND attempt_count=${row.attempt}`;
    await reconcileDirectWhatsAppReceipts(scope,{...deps,db},undefined,{outboundId:row.outbound_id,attempt:row.attempt});
    await (deps.routes??new PostgresWhatsAppRouteStore(db)).release(scope,row.route_token,'confirmed');
  }
  return {reconciled:new Set([...unacknowledged,...attempts].map(row=>row.outbound_id)).size};
}

export { startWhatsAppTyping } from './whatsapp-cloud.channel';
