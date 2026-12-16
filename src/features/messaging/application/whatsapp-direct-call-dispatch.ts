import { contactChannelPhone7602, tester7602, isolated7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { randomUUID } from 'node:crypto';
import { isDirectCallDestinationAllowed } from '../adapters/postgres-whatsapp-pilot-policy';
import { after } from 'next/server';
import { callAppointmentsEnabled } from '@/features/calls/domain/call-appointments';
import { loadWhatsAppAppointmentDeadline } from '@/features/calls/adapters/postgres-call-appointments';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { createManagedOutboundSender } from '../adapters/managed-outbound';
import { logger } from '@/lib/observability/structured-log';
import type postgres from 'postgres';
import { sql } from '@/lib/db/orchestrator';
import { dispatchCall, type DispatchCallResult } from '@/features/calls/application/dispatch-call';
import type { DispatchableCall } from '@/features/calls/ports/call-store';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import type { VoiceProvider } from '@/features/calls/ports/voice-provider';
import { stabilizationOperationAllowed } from '../domain/whatsapp-stabilization-policy';
import { immediateCallRequestIsCurrent, IMMEDIATE_CALL_REQUEST_LIFETIME_MS } from '@/shared/conversation/call-availability';
import { inspectDirectCallConsent, directCallAcknowledgementDelivered } from '../adapters/whatsapp-direct-call-consent';
import { ownsWhatsAppTurnRoute } from '../adapters/whatsapp-turn-ownership';
import { PostgresWhatsAppRouteStore, isWhatsAppNumberBusyForOtherContact } from '../adapters/postgres-whatsapp-route-store';
import { PostgresChannelIdentityStore } from '../adapters/postgres-channel-identity-store';
import { expireAmbiguousDispatchIfNoEvidenceOfCall } from './ambiguous-dispatch-expiry';
import { evaluateSendEligibility } from '../domain/eligibility';
import type { WhatsAppScope, WhatsAppRouteReservation } from '../ports/whatsapp-route';

type Ownership = { scope: WhatsAppScope; revision: number };
export type DirectCallDispatchResult = DispatchCallResult & { retryAfterMs?: number };
/** The optional store hook fences consent, freshness and route intent with the dispatch claim. */
export async function dispatchAcknowledgedDirectCall(callId: string, traceId: string, ownership: Ownership,
  deps: { db?: postgres.Sql; provider?: VoiceProvider; requireStabilizationScope?: boolean } = {}): Promise<DirectCallDispatchResult> {
  const db = deps.db ?? sql;
  const dispatchWorkerId = `whatsapp-direct:${traceId}:${randomUUID()}`;
  const { scope, revision } = ownership;
  const routes = new PostgresWhatsAppRouteStore(db);
  // A prior physical call attempt is reconciled, never dialled again after a crash.
  const [prior] = await db<Array<{ status: string; provider_call_id: string | null; route_token: string; phase: string;
    lease_active: boolean }>>`SELECT cs.status,cs.provider_call_id,i.route_token,i.phase,
      COALESCE(cs.dispatch_lease_until>now(),false) AS lease_active
    FROM call_sessions cs JOIN studyx_private.whatsapp_send_intents i
      ON i.logical_key='call:'||cs.id AND i.contact_id=cs.contact_id
    JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
      AND si.contact_id=cs.contact_id AND si.workspace_id=i.workspace_id AND si.waba_id=i.waba_id AND si.phone_number_id=i.phone_number_id
    WHERE cs.id=${callId}::uuid AND i.workspace_id=${scope.workspaceId}::uuid AND i.waba_id=${scope.wabaId}
      AND i.phone_number_id=${scope.phoneNumberId} AND i.trace_id=${traceId}::uuid AND i.owner='meta'
      AND (cs.workspace_id IS NULL OR cs.workspace_id=i.workspace_id) AND i.phase IN ('sending','uncertain')`;
  if (prior?.provider_call_id) {
    await routes.release(scope, prior.route_token, 'confirmed');
    return { status: 'provider_accepted', providerCallId: prior.provider_call_id };
  }
  if (prior?.status === 'dispatching') {
    if (prior.lease_active) return { status: 'busy', providerCallId: null, retryAfterMs: 60_000 };
    await db`UPDATE call_sessions SET status='dispatch_ambiguous',error_code='DIRECT_DISPATCH_RECOVERY'
      WHERE id=${callId}::uuid AND status='dispatching' AND dispatch_lease_until<=now()`;
  }
  let temporaryNumberBusy = false;
  let pendingInterpretation = false;
  const reservation: { value: WhatsAppRouteReservation | null } = { value: null };
  const store = new PostgresCallStore(db, {
    async beforeDispatchClaim(tx, row) {
      if (!await ownsWhatsAppTurnRoute(tx, { workspaceId: scope.workspaceId, phoneNumberId: scope.phoneNumberId,
        integrationId: `${scope.wabaId}:${scope.phoneNumberId}`, provider: 'whatsapp_cloud', expected: ownership })) return false;
      const [request] = await tx<{ requested_at: Date; phone: string; status: string }[]>`SELECT cs.requested_at,c.phone,cs.status
        FROM call_sessions cs JOIN contacts c ON c.id=cs.contact_id WHERE cs.id=${row.id}::uuid`;
      if (!request || request.status !== 'requested' || (deps.requireStabilizationScope && !stabilizationOperationAllowed({ scope, participantPhoneE164: contactChannelPhone7602(row.contact_id,request.phone),
        block: 'calls', operationCreatedAt: request.requested_at }))) return false;
      const cancelUnsent = async (code: string) => {
        await tx`UPDATE call_sessions SET status='cancelled',error_code=${code},completed_at=now()
          WHERE id=${row.id}::uuid AND status='requested' AND provider_call_id IS NULL
            AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents i
              WHERE i.logical_key='call:'||call_sessions.id AND i.phase IN ('sending','uncertain'))`;
      };
      if (!immediateCallRequestIsCurrent(request.requested_at)) {
        await cancelUnsent('IMMEDIATE_CALL_REQUEST_EXPIRED');
        return false;
      }
      if (!await isDirectCallDestinationAllowed(tx,{workspaceId:scope.workspaceId,contactId:row.contact_id,conversationId:row.conversation_id},row.phone_e164,row.id)) {
        await cancelUnsent('CALL_DESTINATION_CHANGED');
        return false;
      }
      // Serialize with the same canonical contact/permission updates used by inbound opt-out.
      await tx`SELECT id FROM contacts WHERE id=${row.contact_id}::uuid FOR UPDATE`;
      await tx`SELECT contact_id FROM contact_channel_permissions WHERE contact_id=${row.contact_id}::uuid FOR UPDATE`;
      const facts = await new PostgresChannelIdentityStore(tx).loadEligibilityFacts(scope.workspaceId, row.contact_id);
      if (!facts || !evaluateSendEligibility(facts).allowed) {
        await cancelUnsent('CALL_PERMISSION_REVOKED');
        return false;
      }
      const consent = await inspectDirectCallConsent(tx, scope, row.source_turn_id);
      if (consent !== 'fresh') {
        pendingInterpretation = consent === 'waiting';
        if (!pendingInterpretation) await cancelUnsent('CALL_CONSENT_CHANGED');
        return false;
      }
      if (!await directCallAcknowledgementDelivered(tx, ownership, { sourceTurnId: row.source_turn_id,
        contactId: row.contact_id, conversationId: row.conversation_id, traceId })) return false;
      const fenced = new PostgresWhatsAppRouteStore(tx);
      reservation.value = await fenced.reserveIntent(scope, 'meta', revision,
        { logicalKey: `call:${row.id}`, contactId: row.contact_id, traceId });
      if (!reservation.value) {
        temporaryNumberBusy = await isWhatsAppNumberBusyForOtherContact(tx, scope, 'meta', revision, row.contact_id,
          { kind: 'call', callId: row.id, traceId });
        return false;
      }
      if (!await fenced.markSending(scope, reservation.value.token)) throw new Error('CALL_ROUTE_INTENT_NOT_RESERVED');
      return true;
    },
  });
  const configured = async () => {
    const [{ buildDispatchVoiceProvider }, { loadVoiceDispatchConfig }] = await Promise.all([
      import('@/app/api/agent/calls/[call_id]/dispatch/route-dependencies'), import('@/lib/config'),
    ]);
    return buildDispatchVoiceProvider(loadVoiceDispatchConfig(), db);
  };
  const provider: VoiceProvider = deps.provider ?? {
    placeCall: async input => (await configured()).placeCall(input),
    findCallByInternalId: async id => (await configured()).findCallByInternalId(id),
    cancelCall: async id => (await configured()).cancelCall(id),
  };
  // C-14: an ambiguous dispatch with no provider id after N minutes is closed as failed (never re-dialled); the claim below
  // then reports `failed`, which releases the chat. With a provider that supports lookup the provider must confirm it has no
  // such call; with Xendra (no lookup) the call must instead have produced no call_event at all in those N minutes.
  const configuredMinutes = Number(process.env.XENDRA_AMBIGUOUS_EXPIRY_MINUTES);
  const ambiguousMinutes = Number.isFinite(configuredMinutes) && configuredMinutes > 0 ? configuredMinutes : 15;
  const [stale] = await db<{ id: string }[]>`SELECT id FROM call_sessions WHERE id=${callId}::uuid
    AND status='dispatch_ambiguous' AND provider_call_id IS NULL AND updated_at < now() - make_interval(mins => ${ambiguousMinutes})`;
  if (stale) {
    const resolved = deps.provider ?? await configured();
    const expiry = await expireAmbiguousDispatchIfNoEvidenceOfCall({ stale: true, callId,
      provider: { supportsLookupByInternalId: resolved.supportsLookupByInternalId, findCallByInternalId: id => resolved.findCallByInternalId(id) },
      hasCorrelatedEvents: async id => (await db`SELECT 1 FROM call_events WHERE call_id=${id}::uuid LIMIT 1`).length > 0,
      expire: reason => store.expireAmbiguousDispatch(callId, ambiguousMinutes, { requireNoEvents: reason === 'NO_EVENTS_IN_WINDOW' }) });
    if (expiry.expired) {
      logger.error({ event: 'calls.dispatch_ambiguous_expired', call_id: callId, reason: expiry.reason,
        detail: expiry.reason === 'NO_EVENTS_IN_WINDOW' ? `sin eventos en ${ambiguousMinutes} min` : 'el proveedor confirma que no existe',
        trace_id: traceId });
    }
  }
  const fencedProvider: VoiceProvider = {findCallByInternalId:id=>provider.findCallByInternalId(id),cancelCall:id=>provider.cancelCall(id), placeCall:async input=>{
    const [call]=await db<{contact_id:string;conversation_id:string}[]>`SELECT contact_id,conversation_id FROM call_sessions WHERE pilot_quarantined_at IS NULL AND id=${callId}::uuid`;
    if(!call || !await isDirectCallDestinationAllowed(db,{workspaceId:scope.workspaceId,contactId:call.contact_id,conversationId:call.conversation_id},input.phoneE164,callId)) throw new Error('PILOT_CALL_SCOPE_DENIED');
    return provider.placeCall(input);
  }};
  const beforePlaceCall = async (dispatchable: DispatchableCall) => db.begin(async tx => {
    if (!await ownsWhatsAppTurnRoute(tx, { workspaceId: scope.workspaceId, phoneNumberId: scope.phoneNumberId,
      integrationId: `${scope.wabaId}:${scope.phoneNumberId}`, provider: 'whatsapp_cloud', expected: ownership })) {
      return { allowed: false as const, cancel: true, errorCode: 'CALL_ROUTE_CHANGED' };
    }
    const [call] = await tx<{ contact_id: string; conversation_id: string; source_turn_id: string; requested_at: Date; phone: string; destination: string; lease_current: boolean }[]>`
      SELECT cs.contact_id,cs.conversation_id,cs.source_turn_id,cs.requested_at,c.phone,
        (cs.status='dispatching' AND cs.provider_call_id IS NULL AND cs.dispatch_lease_owner=${dispatchWorkerId}
          AND cs.dispatch_lease_until>clock_timestamp()) AS lease_current,
        coalesce(nullif(btrim(cs.destination_phone_e164),''),nullif(btrim(c.declared_phone),''),c.phone) AS destination
      FROM call_sessions cs JOIN contacts c ON c.id=cs.contact_id WHERE cs.id=${callId}::uuid
      FOR UPDATE OF cs,c`;
    if (!call?.lease_current) return { allowed: false as const, cancel: false, errorCode: 'CALL_DISPATCH_LEASE_LOST' };
    if (!call || call.destination !== dispatchable.phoneE164 || (deps.requireStabilizationScope && !stabilizationOperationAllowed({ scope, participantPhoneE164: contactChannelPhone7602(call.contact_id,call.phone), block: 'calls', operationCreatedAt: call.requested_at }))
      || !immediateCallRequestIsCurrent(call.requested_at)
      || !await isDirectCallDestinationAllowed(tx, { workspaceId: scope.workspaceId, contactId: call.contact_id, conversationId: call.conversation_id },call.destination,callId)) {
      return { allowed: false as const, cancel: true, errorCode: 'CALL_AUTHORIZATION_EXPIRED' };
    }
    await tx`SELECT contact_id FROM contact_channel_permissions WHERE contact_id=${call.contact_id}::uuid FOR UPDATE`;
    const facts = await new PostgresChannelIdentityStore(tx).loadEligibilityFacts(scope.workspaceId, call.contact_id);
    if (!facts || !evaluateSendEligibility(facts).allowed) return { allowed: false as const, cancel: true, errorCode: 'CALL_PERMISSION_REVOKED' };
    const consent = await inspectDirectCallConsent(tx,scope,call.source_turn_id);
    if (consent !== 'fresh') {
      pendingInterpretation = consent === 'waiting';
      return { allowed: false as const, cancel: !pendingInterpretation, errorCode: pendingInterpretation ? 'CALL_NEWER_INPUT_PENDING' : 'CALL_CONSENT_CHANGED' };
    }
    return { allowed: true as const };
  });
  let disposition: 'confirmed' | 'not_sent' | 'uncertain' = 'not_sent';
  try {
    const result = await dispatchCall({ callId, workerId: dispatchWorkerId }, { store, provider:fencedProvider, beforePlaceCall, ...(callAppointmentsEnabled()
      ? {loadWhatsAppAppointmentDeadline:(id:string)=>loadWhatsAppAppointmentDeadline(db,id)} : {}) });
    if (result.status === 'failed') {
      try { after(async()=>{
        try { await runPostCallFollowup({trace_id:traceId,call_id:callId,grace_seconds:0},{
          store:new PostgresPostCallFollowupStore(db),composeFollowup:createAgentAPostCallComposer(),
          sendOutbound:createManagedOutboundSender(db,undefined,undefined,false,undefined,true),log:(event,fields)=>logger.info({event,...fields}),
        }); } catch {logger.error({event:'calls.dispatch_followup.failed',call_id:callId});}
      }); } catch {logger.error({event:'calls.dispatch_followup.schedule_failed',call_id:callId});}
    }
    disposition = result.status === 'dispatch_ambiguous' ? 'uncertain' : result.status === 'busy' ? 'not_sent' : 'confirmed';
    if (!reservation.value && result.status === 'provider_accepted') {
      // Recover a crash after the call ledger accepted but before route release.
      const [intent] = await db<Array<{ route_token: string }>>`SELECT route_token FROM studyx_private.whatsapp_send_intents
        WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}
          AND logical_key=${'call:' + callId} AND trace_id=${traceId}::uuid`;
      if (intent) await routes.release(scope, intent.route_token, 'confirmed');
    }
    if (pendingInterpretation) return { ...result, retryAfterMs: 1000 };
    if (temporaryNumberBusy) return { ...result, retryAfterMs: 1000 };
    if (result.status === 'dispatch_ambiguous') return { ...result, retryAfterMs: 60_000 };
    return result;
  } catch (error) {
    if (reservation.value) disposition = 'uncertain';
    if (error instanceof Error && (error.message === 'WHATSAPP_NEWER_INBOUND'
      || ('code' in error && error.code === 'WHATSAPP_NEWER_INBOUND'))) return { status: 'busy', providerCallId: null };
    throw error;
  } finally {
    if (reservation.value) await routes.release(scope, reservation.value.token, disposition);
  }
}

/**
 * An old, never-attempted reservation cannot veto a new conversation turn.
 * Only retire it on fresh, authorized ingress for the very same Meta chat.
 * Unlike replay, this never sends or revives an operation before the cutoff.
 */
export async function retireUnattemptedCallOnInbound(ownership: Ownership, captureId:string, batchId:string, db:postgres.Sql=sql) {
  const s=ownership.scope;
  const [origin]=await db<{phone:string;received_at:Date;call_id:string}[]>`
    SELECT '+'||si.sender_id AS phone,i.received_at,cs.id AS call_id
    FROM studyx_private.whatsapp_webhook_inbox i
    JOIN studyx_private.whatsapp_scoped_identities si ON si.workspace_id=i.workspace_id AND si.waba_id=i.business_account_id
      AND si.phone_number_id=i.phone_number_id AND si.sender_id=i.payload#>>'{message,from}'
    JOIN conversations c ON c.channel_thread_id=si.canonical_thread_id AND c.contact_id=si.contact_id
    JOIN inbound_batches b ON b.conversation_id=c.id AND b.contact_id=si.contact_id AND b.id=i.direct_batch_id
    JOIN call_sessions cs ON cs.contact_id=si.contact_id AND cs.conversation_id=c.id AND cs.workspace_id=si.workspace_id
    JOIN messages m ON m.id=cs.source_turn_id AND m.conversation_id=c.id AND m.contact_id=cs.contact_id
    JOIN channel_events e ON e.id=m.source_event_id AND e.provider='whatsapp_cloud' AND e.integration_id=si.waba_id||':'||si.phone_number_id
    WHERE i.id=${captureId}::uuid AND i.direct_batch_id=${batchId}::uuid AND i.kind='message'
      AND i.workspace_id=${s.workspaceId}::uuid AND i.business_account_id=${s.wabaId} AND i.phone_number_id=${s.phoneNumberId}
      AND i.pilot_eligible_at IS NOT NULL AND i.pilot_quarantined_at IS NULL AND cs.status='requested'
      AND cs.whatsapp_route->>'owner'='meta' AND cs.whatsapp_route->>'revision'=${String(ownership.revision)}
      AND cs.requested_at<i.received_at-make_interval(secs=>${IMMEDIATE_CALL_REQUEST_LIFETIME_MS/1000})`;
  if(!origin || !stabilizationOperationAllowed({scope:s,participantPhoneE164:origin.phone,block:'calls',operationCreatedAt:origin.received_at}))return 0;
  return db.begin(async tx=>{
    if(!await ownsWhatsAppTurnRoute(tx,{workspaceId:s.workspaceId,phoneNumberId:s.phoneNumberId,
      integrationId:s.wabaId+':'+s.phoneNumberId,provider:'whatsapp_cloud',expected:ownership}))return 0;
    const expired=await tx`UPDATE call_sessions cs SET status='cancelled',completed_at=clock_timestamp(),
        error_code='IMMEDIATE_CALL_REQUEST_EXPIRED'
      WHERE cs.id=${origin.call_id}::uuid AND cs.status='requested' AND cs.pilot_quarantined_at IS NULL
        AND cs.provider_call_id IS NULL AND cs.provider_accepted_at IS NULL AND cs.started_at IS NULL AND cs.completed_at IS NULL
        AND cs.dispatch_lease_owner IS NULL AND cs.dispatch_lease_until IS NULL
        AND NOT EXISTS(SELECT 1 FROM call_events ce WHERE ce.call_id=cs.id AND ce.event_type<>'requested')
        AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents intent WHERE intent.logical_key='call:'||cs.id)
      RETURNING cs.id`;
    return expired.length;
  });
}

/** Expiry is independent of acknowledgement: an undelivered promise cannot block the next call forever. */
export async function expireScopedUnattemptedDirectCalls(ownership: Ownership,
  identity: { captureId?: string; decisionId?: string }, deps: { db?: postgres.Sql } = {}): Promise<number> {
  if (!!identity.captureId === !!identity.decisionId) throw new Error('CALL_CONTINUATION_IDENTITY_REQUIRED');
  const db = deps.db ?? sql;
  const { scope: s } = ownership;
  return db.begin(async tx => {
    if (!await ownsWhatsAppTurnRoute(tx, { workspaceId:s.workspaceId,phoneNumberId:s.phoneNumberId,
      integrationId:`${s.wabaId}:${s.phoneNumberId}`,provider:'whatsapp_cloud',expected:ownership })) return 0;
    const candidates = await tx<{ id:string;phone:string;requested_at:Date }[]>`
      SELECT cs.id,'+'||si.sender_id AS phone,cs.requested_at FROM call_sessions cs
      JOIN agent_decisions ad ON ad.turn_id=cs.source_turn_id AND (cs.decision_id IS NULL OR cs.decision_id=ad.id)
      JOIN contacts contact ON contact.id=cs.contact_id AND contact.deleted_at IS NULL
      JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
      JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
        AND si.contact_id=c.contact_id AND si.workspace_id=${s.workspaceId}::uuid
        AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId} AND ('+'||si.sender_id=contact.phone OR
          ('+'||si.sender_id=${tester7602()}::text AND si.contact_id=${isolated7602.contactId}::uuid
            AND si.canonical_thread_id=${isolated7602.threadId}::uuid AND contact.phone=${isolated7602.internalKey}))
      WHERE cs.pilot_quarantined_at IS NULL AND cs.status='requested' AND cs.provider_call_id IS NULL AND cs.dispatch_lease_owner IS NULL AND cs.dispatch_lease_until IS NULL
        AND cs.requested_at<clock_timestamp()-make_interval(secs=>${IMMEDIATE_CALL_REQUEST_LIFETIME_MS/1000})
        AND (ad.id=${identity.decisionId ?? null}::uuid OR EXISTS(
          SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
          JOIN studyx_private.whatsapp_direct_attempts a ON a.provider_message_id=e.message_id
            AND a.workspace_id=e.workspace_id AND a.waba_id=e.business_account_id AND a.phone_number_id=e.phone_number_id
          JOIN agent_decision_outbound_parts p ON p.message_id=a.outbound_id AND p.decision_id=ad.id
          WHERE e.id=${identity.captureId ?? null}::uuid AND e.kind='status'
            AND e.workspace_id=si.workspace_id AND e.business_account_id=si.waba_id AND e.phone_number_id=si.phone_number_id
            AND a.revision=${ownership.revision} AND a.trace_id=ad.trace_id
            AND regexp_replace(a.destination,'^\\+','')=si.sender_id AND e.payload->>'recipient_id'=si.sender_id))
        AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents i
          WHERE i.logical_key='call:'||cs.id AND i.phase IN ('reserved','sending','uncertain'))
        AND NOT EXISTS(SELECT 1 FROM call_events ce WHERE ce.call_id=cs.id AND ce.event_type<>'requested')
      ORDER BY cs.requested_at,cs.id LIMIT 8 FOR UPDATE OF cs SKIP LOCKED`;
    let expired=0;
    for (const call of candidates) {
      if (!stabilizationOperationAllowed({scope:s,participantPhoneE164:call.phone,block:'calls',operationCreatedAt:call.requested_at})) continue;
      const changed=await tx`UPDATE call_sessions SET status='cancelled',completed_at=clock_timestamp(),error_code='IMMEDIATE_CALL_REQUEST_EXPIRED'
        WHERE id=${call.id}::uuid AND status='requested' AND provider_call_id IS NULL RETURNING id`;
      expired+=changed.length;
    }
    return expired;
  });
}

/** A receipt is durable work until acknowledged calls are sent or safely reconciled. */
export async function resumeAcknowledgedDirectCalls(ownership: Ownership, deps: { captureId?: string; decisionId?: string; db?: postgres.Sql;
  dispatch?: (callId: string, traceId: string, ownership: Ownership) => Promise<DirectCallDispatchResult> }) {
  if (!!deps.captureId === !!deps.decisionId) throw new Error('CALL_CONTINUATION_IDENTITY_REQUIRED');
  const db = deps.db ?? sql;
  const s = ownership.scope;
  await expireScopedUnattemptedDirectCalls(ownership, deps, { db });
  const pending = await db<Array<{ call_id: string; trace_id: string; requested_at: Date; phone: string }>>`SELECT cs.id AS call_id,ad.trace_id,cs.requested_at,'+'||si.sender_id AS phone
    FROM call_sessions cs JOIN agent_decisions ad ON ad.turn_id=cs.source_turn_id
    JOIN contacts contact ON contact.id=cs.contact_id AND contact.deleted_at IS NULL
    JOIN messages origin ON origin.id=ad.turn_id JOIN conversations c ON c.id=origin.conversation_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
      AND si.contact_id=c.contact_id AND si.workspace_id=${s.workspaceId}::uuid
      AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId} AND ('+'||si.sender_id=contact.phone OR
          ('+'||si.sender_id=${tester7602()}::text AND si.contact_id=${isolated7602.contactId}::uuid
            AND si.canonical_thread_id=${isolated7602.threadId}::uuid AND contact.phone=${isolated7602.internalKey}))
    WHERE cs.pilot_quarantined_at IS NULL AND cs.contact_id=c.contact_id AND cs.conversation_id=c.id AND (ad.id=${deps.decisionId ?? null}::uuid OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
      JOIN studyx_private.whatsapp_direct_attempts a ON a.provider_message_id=e.message_id
        AND a.workspace_id=e.workspace_id AND a.waba_id=e.business_account_id AND a.phone_number_id=e.phone_number_id
      JOIN agent_decision_outbound_parts p ON p.message_id=a.outbound_id
      WHERE e.id=${deps.captureId ?? null}::uuid AND e.kind='status' AND e.status IN ('delivered','read') AND p.decision_id=ad.id
        AND a.revision=${ownership.revision} AND a.trace_id=ad.trace_id
        AND regexp_replace(a.destination,'^\\+','')=si.sender_id
        AND e.payload->>'recipient_id'=si.sender_id
        AND e.workspace_id=${s.workspaceId}::uuid AND e.business_account_id=${s.wabaId} AND e.phone_number_id=${s.phoneNumberId}))
      AND (cs.decision_id IS NULL OR cs.decision_id=ad.id)
      AND EXISTS(SELECT 1 FROM agent_decision_outbound_parts p WHERE p.decision_id=ad.id)
      AND NOT EXISTS(SELECT 1 FROM agent_decision_outbound_parts p
        LEFT JOIN outbound_deliveries od ON od.message_id=p.message_id
        WHERE p.decision_id=ad.id AND od.state IS DISTINCT FROM 'delivered')
      AND (cs.status IN ('requested','dispatching','dispatch_ambiguous') OR EXISTS(
        SELECT 1 FROM studyx_private.whatsapp_send_intents i WHERE i.logical_key='call:'||cs.id
          AND i.workspace_id=${s.workspaceId}::uuid AND i.waba_id=${s.wabaId} AND i.phone_number_id=${s.phoneNumberId}
          AND i.contact_id=cs.contact_id AND i.trace_id=ad.trace_id AND i.phase IN ('sending','uncertain')))
    ORDER BY cs.created_at,cs.id LIMIT 8`;
  const dispatch = deps.dispatch ?? ((id, trace, owner) => dispatchAcknowledgedDirectCall(id, trace, owner, { db, requireStabilizationScope: true }));
  let retryAfterMs = 0;
  let resumed = 0;
  for (const call of pending) {
    if (!stabilizationOperationAllowed({ scope: s, participantPhoneE164: call.phone, block: 'calls', operationCreatedAt: call.requested_at })) continue;
    const result = await dispatch(call.call_id, call.trace_id, ownership);
    if (result.status === 'provider_accepted') resumed++;
    retryAfterMs = Math.max(retryAfterMs, result.retryAfterMs ?? 0);
  }
  return retryAfterMs ? { outcome: 'waiting' as const, resumed, waiting: true, retryAfterMs }
    : { outcome: 'done' as const, resumed, waiting: false };
}
