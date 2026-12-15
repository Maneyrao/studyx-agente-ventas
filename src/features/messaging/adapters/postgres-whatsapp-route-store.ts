import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppOwner, WhatsAppRoute, WhatsAppRouteReservation, WhatsAppRouteStore, WhatsAppScope, WhatsAppSendIntent } from '../ports/whatsapp-route';

type Row = { owner: WhatsAppOwner; revision: string | number; reservation_token?: string };
function route(scope: WhatsAppScope, row?: Row): WhatsAppRoute | null {
  return row ? { ...scope, owner: row.owner, revision: Number(row.revision) } : null;
}
export class PostgresWhatsAppRouteStore implements WhatsAppRouteStore {
  constructor(private readonly db: DbClient = sql) {}
  async resolve(scope: WhatsAppScope) {
    const [row] = await this.db<Row[]>`SELECT owner, revision FROM studyx_private.whatsapp_routes
      WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}`;
    return route(scope, row);
  }
  async create(scope: WhatsAppScope, owner: WhatsAppOwner) {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_create(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${owner})`;
    return route(scope, row);
  }
  async changeOwner(scope: WhatsAppScope, expectedRevision: number, owner: WhatsAppOwner) {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_change(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${expectedRevision}::bigint,${owner})`;
    return route(scope, row);
  }
  async reserve(scope: WhatsAppScope, owner: 'meta' | 'botpress', revision: number): Promise<WhatsAppRouteReservation | null> {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_reserve(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${revision}::bigint,${owner})`;
    const resolved = route(scope, row);
    return resolved && row?.reservation_token ? { ...resolved, token: row.reservation_token } : null;
  }
  async reserveIntent(scope:WhatsAppScope,owner:'meta'|'botpress',revision:number,intent:WhatsAppSendIntent):Promise<WhatsAppRouteReservation|null> {
    const [row]=await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_send_reserve(${scope.workspaceId}::uuid,
      ${scope.wabaId},${scope.phoneNumberId},${owner},${revision}::bigint,${intent.logicalKey},${intent.contactId??null}::uuid,
      ${intent.outboundId??null}::uuid,${intent.attempt??null}::integer,${intent.traceId??null}::uuid)`;
    const resolved=route(scope,row);return resolved&&row?.reservation_token?{...resolved,token:row.reservation_token}:null;
  }
  async markSending(scope:WhatsAppScope,token:string) {
    const [row]=await this.db<{started:boolean}[]>`SELECT studyx_private.whatsapp_send_start(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${token}::uuid) AS started`;
    return row.started;
  }
  async release(scope: WhatsAppScope, token: string, outcome: 'confirmed' | 'not_sent' | 'uncertain') {
    const [row] = await this.db<{ released: boolean }[]>`SELECT studyx_private.whatsapp_route_release(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${token}::uuid,${outcome}) AS released`;
    return row.released;
  }
  async wasMigrated(scope: WhatsAppScope) {
    const [row] = await this.db<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history
      WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}) AS found`;
    return row.found;
  }
}

/** True while this contact has an unconfirmed (uncertain) send on the line: its next send must wait, not be dropped. */
export async function hasUncertainWhatsAppSendForContact(db: DbClient, scope: WhatsAppScope, contactId: string): Promise<boolean> {
  const [row] = await db<{ uncertain: boolean }[]>`SELECT EXISTS (
    SELECT 1 FROM studyx_private.whatsapp_send_intents i
    WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.waba_id=${scope.wabaId} AND i.phone_number_id=${scope.phoneNumberId}
      AND i.contact_id=${contactId}::uuid AND i.phase='uncertain') AS uncertain`;
  return row?.uncertain === true;
}

export type WhatsAppUnsentEffect =
  | {kind:'part';outboundId:string;attempt:number;traceId:string}
  | {kind:'call';callId:string;traceId:string};
/** A reservation may finish between failed reserve and classification. A free
 * unchanged route is retryable only with durable proof our own effect is unsent. */
export async function isWhatsAppNumberBusyForOtherContact(db: DbClient, scope: WhatsAppScope,
  owner: 'meta' | 'botpress', revision: number, contactId: string, effect?: WhatsAppUnsentEffect): Promise<boolean> {
  const logicalKey=effect ? effect.kind==='part' ? `part:${effect.outboundId}` : `call:${effect.callId}` : null;
  const [row] = await db<{ busy: boolean }[]>`WITH own_effect AS (
    SELECT (
      (${effect?.kind ?? null}::text='part' AND EXISTS (
        SELECT 1 FROM public.outbound_deliveries od JOIN public.agent_decision_outbound_parts part ON part.message_id=od.message_id
        JOIN public.agent_decisions ad ON ad.id=part.decision_id
        JOIN public.conversations conversation ON conversation.id=od.conversation_id AND conversation.contact_id=od.contact_id
        JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=conversation.channel_thread_id AND si.contact_id=od.contact_id
          AND si.workspace_id=${scope.workspaceId}::uuid AND si.waba_id=${scope.wabaId} AND si.phone_number_id=${scope.phoneNumberId}
        WHERE od.message_id=${effect?.kind==='part'?effect.outboundId:null}::uuid AND od.contact_id=${contactId}::uuid
          AND od.attempt_count=${effect?.kind==='part'?effect.attempt:null}::integer
          AND od.physical_send_state='reserved' AND od.state='leased' AND od.provider_message_id IS NULL
          AND ad.trace_id=${effect?.traceId ?? null}::uuid))
      OR (${effect?.kind ?? null}::text='call' AND EXISTS (
        SELECT 1 FROM public.call_sessions cs JOIN public.agent_decisions ad ON ad.turn_id=cs.source_turn_id
        JOIN public.messages origin ON origin.id=cs.source_turn_id AND origin.contact_id=cs.contact_id
        JOIN public.conversations conversation ON conversation.id=origin.conversation_id AND conversation.contact_id=cs.contact_id
        JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=conversation.channel_thread_id AND si.contact_id=cs.contact_id
          AND si.workspace_id=${scope.workspaceId}::uuid AND si.waba_id=${scope.wabaId} AND si.phone_number_id=${scope.phoneNumberId}
        WHERE cs.id=${effect?.kind==='call'?effect.callId:null}::uuid AND cs.contact_id=${contactId}::uuid
          AND (cs.workspace_id IS NULL OR cs.workspace_id=${scope.workspaceId}::uuid) AND cs.status='requested' AND cs.provider_call_id IS NULL
          AND ad.trace_id=${effect?.traceId ?? null}::uuid))
    ) AND NOT EXISTS (
      SELECT 1 FROM studyx_private.whatsapp_send_intents own
      WHERE own.workspace_id=${scope.workspaceId}::uuid AND own.waba_id=${scope.wabaId} AND own.phone_number_id=${scope.phoneNumberId}
        AND own.logical_key=${logicalKey} AND (own.phase IN ('sending','uncertain','abandoned') OR own.contact_id<>${contactId}::uuid
          OR own.trace_id IS DISTINCT FROM ${effect?.traceId ?? null}::uuid
          OR own.outbound_id IS DISTINCT FROM ${effect?.kind==='part'?effect.outboundId:null}::uuid
          OR own.attempt IS DISTINCT FROM ${effect?.kind==='part'?effect.attempt:null}::integer)
    ) AS unsent
  ) SELECT EXISTS (
    SELECT 1 FROM studyx_private.whatsapp_routes r CROSS JOIN own_effect proof
    WHERE r.workspace_id=${scope.workspaceId}::uuid AND r.waba_id=${scope.wabaId} AND r.phone_number_id=${scope.phoneNumberId}
      AND r.owner=${owner} AND r.revision=${revision} AND r.reservation_uncertain=false
      AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_send_intents pending
        WHERE pending.workspace_id=r.workspace_id AND pending.waba_id=r.waba_id AND pending.phone_number_id=r.phone_number_id
          AND pending.contact_id=${contactId}::uuid AND pending.phase='uncertain')
      AND (${effect?.kind ?? null}::text IS NULL OR proof.unsent)
      AND ((r.reservation_token IS NULL AND proof.unsent) OR EXISTS (
        SELECT 1 FROM studyx_private.whatsapp_send_intents intent
        WHERE intent.workspace_id=r.workspace_id AND intent.waba_id=r.waba_id AND intent.phone_number_id=r.phone_number_id
          AND intent.route_token=r.reservation_token AND intent.owner=r.owner AND intent.revision=r.revision
          AND intent.contact_id<>${contactId}::uuid AND intent.phase IN ('reserved','sending') AND intent.lease_until>clock_timestamp()
      ))
  ) AS busy`;
  return row?.busy === true;
}
