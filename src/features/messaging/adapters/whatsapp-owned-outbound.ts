import type { WhatsAppPilotEffect } from '../domain/whatsapp-pilot-policy';
import { isPilotConversationAllowed } from './postgres-whatsapp-pilot-policy';
import { ConfirmedChannelError } from '../ports/message-channel';
import type { DbClient } from '@/lib/db/types';
import type { SendOutboundMessageInput, SendOutboundMessageResult } from '../application/send-outbound-message';
import type { ChannelIdentityStore } from '../ports/channel-identity-store';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { PostgresWhatsAppRouteStore } from './postgres-whatsapp-route-store';
import { PostgresChannelIdentityStore } from './postgres-channel-identity-store';
import { evaluateSendEligibility } from '../domain/eligibility';

export type OwnedWhatsAppRoute = { scope: WhatsAppScope; owner: 'meta' | 'botpress' | 'paused'; revision: number;
  senderId: string; conversationId: string; destination: string | null; windowExpiresAt: string | null };
/** No scope after migration is a hold, never permission to fall back to legacy OAuth. */
export async function resolveOwnedWhatsAppRoute(db: DbClient, input: SendOutboundMessageInput, effect:WhatsAppPilotEffect='message'): Promise<OwnedWhatsAppRoute | 'hold' | null> {
  const rows = await db<Array<{ workspace_id: string; waba_id: string; phone_number_id: string; owner: OwnedWhatsAppRoute['owner']; revision: number;
    sender_id: string; conversation_id: string; destination: string | null; window_expires_at: string | null }>>`
    SELECT si.workspace_id,si.waba_id,si.phone_number_id,r.owner,r.revision,si.sender_id,c.id AS conversation_id,
      t.metadata->>'botpress_conversation_id' AS destination,
      greatest((SELECT max(i.occurred_at)+interval '24 hours' FROM studyx_private.whatsapp_webhook_inbox i
       WHERE i.workspace_id=si.workspace_id AND i.business_account_id=si.waba_id AND i.phone_number_id=si.phone_number_id
       AND i.kind='message' AND i.payload#>>'{message,from}'=si.sender_id AND i.occurred_at<=clock_timestamp()),
      (SELECT max(message_occurrence_v1(m.metadata,m.created_at))+interval '24 hours' FROM messages m
       JOIN channel_events e ON e.id=m.source_event_id AND e.provider='botpress' AND e.direction='inbound' AND e.status='processed'
       JOIN channel_account_thread_bindings b ON b.canonical_thread_id=e.channel_thread_id AND b.integration_id=e.integration_id
         AND b.workspace_id=si.workspace_id AND b.contact_id=si.contact_id AND b.bot_phone_number_id=si.phone_number_id
       WHERE m.contact_id=si.contact_id AND m.direction='inbound' AND b.canonical_thread_id=si.canonical_thread_id
         AND b.integration_id=si.legacy_integration_id AND e.payload#>>'{message,metadata,bot_phone_number_id}'=si.phone_number_id
         AND message_occurrence_v1(m.metadata,m.created_at)<=clock_timestamp())) AS window_expires_at
    FROM conversations c JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
      AND si.contact_id=c.contact_id AND si.workspace_id=${input.workspaceId}::uuid
    JOIN channel_threads t ON t.id=si.canonical_thread_id AND t.unusable_at IS NULL
    JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
    WHERE c.contact_id=${input.contactId}::uuid AND c.channel='whatsapp' AND c.status='open'
      AND (${input.conversationId ?? null}::uuid IS NULL OR c.id=${input.conversationId ?? null}::uuid)`;
  if (rows.length === 1) {
    const r = rows[0];
    if(r.owner==='meta' && !await isPilotConversationAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:r.conversation_id},r.sender_id,effect)) return 'hold';
    return { scope: { workspaceId: r.workspace_id, wabaId: r.waba_id, phoneNumberId: r.phone_number_id },
      owner: r.owner, revision: Number(r.revision), senderId: r.sender_id, conversationId: r.conversation_id,
      destination: r.destination, windowExpiresAt: r.window_expires_at };
  }
  if (rows.length) return 'hold';
  const [migrated] = await db`SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id
    JOIN studyx_private.whatsapp_route_history h ON h.workspace_id=${input.workspaceId}::uuid
      AND h.phone_number_id=t.metadata->>'bot_phone_number_id'
    WHERE c.contact_id=${input.contactId}::uuid AND c.channel='whatsapp'
      AND (${input.conversationId ?? null}::uuid IS NULL OR c.id=${input.conversationId ?? null}::uuid) LIMIT 1`;
  return migrated ? 'hold' : null;
}
export function ownedWhatsAppIdentities(db: DbClient, route: OwnedWhatsAppRoute): ChannelIdentityStore {
  const generic = new PostgresChannelIdentityStore(db);
  return {
    loadEligibilityFacts: async (...args) => {
      const facts = await generic.loadEligibilityFacts(...args);
      return facts ? { ...facts, replyWindowExpiresAt: { ...facts.replyWindowExpiresAt, whatsapp: route.windowExpiresAt } } : null;
    },
    listUsableIdentities: async () => [{ channel: 'whatsapp', provider: route.owner === 'meta' ? 'whatsapp_cloud' : 'botpress',
      integrationId: `${route.scope.wabaId}:${route.scope.phoneNumberId}`, destination: route.owner === 'meta' ? route.senderId : route.destination ?? '', lastSeenAt: new Date().toISOString() }],
    markIdentityUnusable: (...args) => generic.markIdentityUnusable(...args), closeReplyWindow: (...args) => generic.closeReplyWindow(...args),
  };
}
export const ownedRouteHold = (reason: string): SendOutboundMessageResult => ({ outcome: 'rejected_by_policy', channel: null, providerMessageId: null, deliveryId: null, reason });
/** A durable logical effect key is shared across providers. Uncertain sends retain both fences. */
export async function sendOnOwnedWhatsAppRoute(db: DbClient, input: SendOutboundMessageInput, route: OwnedWhatsAppRoute,
  send: (onProviderFailure:(error:unknown)=>void) => Promise<SendOutboundMessageResult>,
  options:{approvedOutsideWindowTemplate?:true}={}): Promise<SendOutboundMessageResult> {
  if (route.owner === 'paused' || (route.owner === 'botpress' && !route.destination)) return ownedRouteHold('WHATSAPP_ROUTE_PAUSED_OR_UNBOUND');
  if(route.owner==='meta' && !await isPilotConversationAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:route.conversationId},route.senderId,'message')) return ownedRouteHold('PILOT_SCOPE_DENIED');
  const routes = new PostgresWhatsAppRouteStore(db);
  let confirmedRetry=false;let reservedRecovery=false;
  const [recovery] = await db<{route_token:string;result:SendOutboundMessageResult|null;id:string|null;state:string|null;provider_message_id:string|null;confirmed_refusal:boolean;request_count:number;retry_available_at:Date|null}[]>`
    SELECT dispatch.route_token,dispatch.result,od.id,od.state,od.provider_message_id,dispatch.confirmed_refusal,dispatch.request_count,dispatch.retry_available_at
    FROM studyx_private.whatsapp_async_dispatches dispatch LEFT JOIN outbound_deliveries od
      ON od.contact_id=dispatch.contact_id AND od.idempotency_key=dispatch.idempotency_key AND od.channel='whatsapp'
    WHERE dispatch.workspace_id=${input.workspaceId}::uuid AND dispatch.contact_id=${input.contactId}::uuid
      AND dispatch.idempotency_key=${input.idempotencyKey}
    ORDER BY (od.state IN ('submitted','delivered')) DESC NULLS LAST LIMIT 1`;
  if (recovery) {
    if (recovery.result) { await routes.release(route.scope,recovery.route_token,'confirmed'); return recovery.result; }
    if (recovery.id && recovery.provider_message_id && ['submitted','delivered'].includes(recovery.state ?? '')) {
      const result:SendOutboundMessageResult={outcome:'sent',channel:'whatsapp',deliveryId:recovery.id,providerMessageId:recovery.provider_message_id,reason:null};
      await db`UPDATE studyx_private.whatsapp_async_dispatches SET result=${db.json({...result})},settled_at=clock_timestamp()
        WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND idempotency_key=${input.idempotencyKey}`;
      if (route.owner === 'meta') await db`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,
        revision,route_token,destination,provider_message_id,accepted_at)
        SELECT od.message_id,od.attempt_count,${recovery.route_token}::uuid,${route.scope.workspaceId}::uuid,${route.scope.wabaId},${route.scope.phoneNumberId},
          ${route.revision},${recovery.route_token}::uuid,od.destination,od.provider_message_id,od.submitted_at
        FROM outbound_deliveries od WHERE od.id=${recovery.id}::uuid AND od.provider='whatsapp_cloud' AND od.state IN ('submitted','delivered')
        ON CONFLICT(outbound_id) DO NOTHING`;
      await routes.release(route.scope,recovery.route_token,'confirmed'); return result;
    }
    if(recovery.confirmed_refusal && recovery.request_count<3 && recovery.retry_available_at) {
      if(new Date(recovery.retry_available_at).getTime()>Date.now()) return {outcome:'retryable',channel:'whatsapp',providerMessageId:null,deliveryId:recovery.id,reason:'CONFIRMED_RETRY_PENDING'};
      confirmedRetry=true;
    } else if(recovery.request_count===0&&!recovery.id) reservedRecovery=true;
    else return ownedRouteHold('LOGICAL_SEND_UNCERTAIN');
  }
  const reservation = await routes.reserveIntent(route.scope, route.owner, route.revision,{logicalKey:`async:${input.idempotencyKey}`,contactId:input.contactId});
  if (!reservation) return ownedRouteHold('WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT');
  let disposition: 'confirmed' | 'not_sent' | 'uncertain' = 'not_sent';
  try {
    // Re-resolve scoped window and membership immediately before each provider operation.
    const current = await resolveOwnedWhatsAppRoute(db, input);
    const facts = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(input.workspaceId, input.contactId);
    if (!current || current === 'hold' || current.owner !== route.owner || current.revision !== route.revision
      || (!options.approvedOutsideWindowTemplate && (!current.windowExpiresAt || new Date(current.windowExpiresAt).getTime() <= Date.now()))
      || !facts || !evaluateSendEligibility(facts).allowed) return ownedRouteHold('WHATSAPP_SCOPED_SEND_NOT_ALLOWED');
    const inserted = await db`INSERT INTO studyx_private.whatsapp_async_dispatches(workspace_id,contact_id,idempotency_key,route_token)
      VALUES(${input.workspaceId}::uuid,${input.contactId}::uuid,${input.idempotencyKey},${reservation.token}::uuid)
      ON CONFLICT(workspace_id,contact_id,idempotency_key) DO UPDATE SET route_token=excluded.route_token
      WHERE (${confirmedRetry} AND whatsapp_async_dispatches.confirmed_refusal AND whatsapp_async_dispatches.retry_available_at<=clock_timestamp())
        OR (${reservedRecovery} AND whatsapp_async_dispatches.request_count=0 AND whatsapp_async_dispatches.result IS NULL)
      RETURNING idempotency_key`;
    if (!inserted.length) {
      const [existing] = await db<{ result: SendOutboundMessageResult | null }[]>`SELECT result FROM studyx_private.whatsapp_async_dispatches
        WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND idempotency_key=${input.idempotencyKey}`;
      return existing?.result ?? ownedRouteHold('LOGICAL_SEND_UNCERTAIN');
    }
    // Gate pre-existing legacy provider sends with the same effect key as well.
    const [legacy] = await db`SELECT id FROM outbound_deliveries WHERE contact_id=${input.contactId}::uuid
      AND idempotency_key=${input.idempotencyKey} AND (state IN ('leased','submitted','delivered') OR (physical_send_state='started' AND NOT ${confirmedRetry}) OR (state='failed_retryable' AND NOT ${confirmedRetry})) LIMIT 1`;
    if (legacy) return ownedRouteHold('LOGICAL_SEND_ALREADY_RESERVED');
    if(route.owner==='meta' && !await isPilotConversationAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:route.conversationId},current.senderId,'message')) return ownedRouteHold('PILOT_SCOPE_DENIED');
    if(!await routes.markSending(route.scope,reservation.token)) return ownedRouteHold('SEND_INTENT_OWNER_CHANGED');
    disposition = 'uncertain';
    let failure:unknown;
    await db`UPDATE studyx_private.whatsapp_async_dispatches SET request_count=request_count+1,confirmed_refusal=false,retry_available_at=NULL WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND idempotency_key=${input.idempotencyKey}`;
    const result = await send(error=>{failure=error;});
    if(result.outcome==='retryable' && failure instanceof ConfirmedChannelError && failure.kind==='transient'
      && /^WHATSAPP_(?:429|4|80007|130429|131056|131048)$/u.test(failure.code)) {
      const [retry]=await db<{request_count:number}[]>`UPDATE studyx_private.whatsapp_async_dispatches SET confirmed_refusal=true,
        retry_available_at=clock_timestamp()+greatest(${failure.retryAfterSeconds??0},CASE WHEN request_count=1 THEN 5 ELSE 30 END)*interval '1 second'
        WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND idempotency_key=${input.idempotencyKey} RETURNING request_count`;
      disposition='confirmed';
      if(retry.request_count<3) return result;
      result.outcome='permanent';result.reason='CONFIRMED_RETRY_EXHAUSTED';
    }
    if (route.owner === 'meta' && result.outcome === 'sent' && result.deliveryId && result.providerMessageId) {
      await db`INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,
        revision,route_token,destination,provider_message_id,accepted_at)
        SELECT od.message_id,od.attempt_count,${reservation.token}::uuid,${route.scope.workspaceId}::uuid,${route.scope.wabaId},${route.scope.phoneNumberId},
          ${route.revision},${reservation.token}::uuid,od.destination,od.provider_message_id,od.submitted_at
        FROM outbound_deliveries od WHERE od.id=${result.deliveryId}::uuid AND od.provider='whatsapp_cloud' AND od.state='submitted'
        ON CONFLICT(outbound_id) DO NOTHING`;
    }
    if (result.outcome !== 'retryable') {
      disposition = 'confirmed';
      // Result contains only identifiers and normalized codes; never audit credentials/content.
      await db`UPDATE studyx_private.whatsapp_async_dispatches SET result=${db.json({ ...result })},settled_at=clock_timestamp()
        WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND idempotency_key=${input.idempotencyKey}`;
    }
    return result;
  } finally { await routes.release(route.scope, reservation.token, disposition); }
}
