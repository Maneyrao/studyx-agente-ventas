import { isPilotConversationAllowed } from './postgres-whatsapp-pilot-policy';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '../ports/whatsapp-route';

export interface WhatsAppTurnRouteProof {
  workspaceId: string;
  phoneNumberId: string | null;
  provider: string;
  integrationId: string;
  expected?: { scope: WhatsAppScope; revision: number };
  directEnabled?: boolean;
}

export class WhatsAppNewerInboundError extends Error {
  readonly code = 'WHATSAPP_NEWER_INBOUND';
  constructor() { super('WHATSAPP_NEWER_INBOUND'); this.name = 'WhatsAppNewerInboundError'; }
}

/**
 * `supersedable` is true only when a newer capture exists that is ingestible (same predicate the
 * inbox uses before ingesting) and still has a live job, i.e. something will certainly answer it.
 * A missing proof is never "newer": it reports `supersedable: false`.
 */
export type WhatsAppInboundFreshness = { fresh: true } | { fresh: false; supersedable: boolean };

/** Run after the route lock in the same transaction that confirms effects/profile writes. */
export async function inspectWhatsAppInboundFreshness(db: DbClient, input: {
  scope: WhatsAppScope; sourceTurnId: string;
}): Promise<WhatsAppInboundFreshness> {
  const s = input.scope;
  const [source]=await db<{contact_id:string;conversation_id:string;sender_id:string}[]>`SELECT m.contact_id,m.conversation_id,si.sender_id
    FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
      AND si.workspace_id=${s.workspaceId}::uuid AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId}
    WHERE m.id=${input.sourceTurnId}::uuid`;
  if(!source || !await isPilotConversationAllowed(db,{workspaceId:s.workspaceId,contactId:source.contact_id,conversationId:source.conversation_id},source.sender_id,'turn')) throw new Error('PILOT_SCOPE_DENIED');
  const [proof] = await db<{ fresh: boolean; supersedable: boolean }[]>`
    WITH origin AS (
      SELECT m.batch_id, si.sender_id
      FROM messages m JOIN channel_events e ON e.id=m.source_event_id
        AND e.provider='whatsapp_cloud' AND e.integration_id=${s.wabaId + ':' + s.phoneNumberId}
      JOIN conversations c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
      JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
        AND si.contact_id=c.contact_id AND si.workspace_id=${s.workspaceId}::uuid
        AND si.waba_id=${s.wabaId} AND si.phone_number_id=${s.phoneNumberId}
      JOIN studyx_private.whatsapp_webhook_inbox receipt ON receipt.message_id=e.external_message_id
        AND receipt.workspace_id=si.workspace_id AND receipt.business_account_id=si.waba_id
        AND receipt.phone_number_id=si.phone_number_id AND receipt.kind='message'
        AND receipt.direct_batch_id=m.batch_id AND receipt.payload#>>'{message,from}'=si.sender_id
      WHERE m.id=${input.sourceTurnId}::uuid AND m.direction='inbound'
    ), latest AS (
      SELECT i.occurred_at,i.received_at,i.id,o.batch_id,o.sender_id
      FROM origin o JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=o.batch_id
        AND i.workspace_id=${s.workspaceId}::uuid AND i.business_account_id=${s.wabaId}
        AND i.phone_number_id=${s.phoneNumberId} AND i.kind='message'
        AND i.payload#>>'{message,from}'=o.sender_id
      ORDER BY i.occurred_at DESC,i.received_at DESC,i.id DESC LIMIT 1
    ), newer AS (
      SELECT n.id,n.preview_batch_id FROM latest
      JOIN studyx_private.whatsapp_webhook_inbox n ON n.workspace_id=${s.workspaceId}::uuid AND n.business_account_id=${s.wabaId}
        AND n.phone_number_id=${s.phoneNumberId} AND n.kind='message'
        AND n.payload#>>'{message,from}'=latest.sender_id
        AND n.direct_batch_id IS DISTINCT FROM latest.batch_id
        AND (n.occurred_at,n.received_at,n.id)>(latest.occurred_at,latest.received_at,latest.id)
    ) SELECT NOT EXISTS (SELECT 1 FROM newer) AS fresh,
      EXISTS (SELECT 1 FROM newer WHERE newer.preview_batch_id IS NULL -- inbox_claim never creates a job for preview captures
        AND studyx_private.whatsapp_capture_ingestible(newer.id,${s.workspaceId}::uuid,${s.wabaId},${s.phoneNumberId})
        -- Jobs are created lazily by the first claim: no row yet still means a job will be created.
        AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=newer.id AND j.state NOT IN ('pending','leased'))
      ) AS supersedable
    FROM latest`;
  if (!proof) return { fresh: false, supersedable: false };
  return proof.fresh ? { fresh: true } : { fresh: false, supersedable: proof.supersedable };
}

/** Throwing contract for callers that cannot supersede (profile capture, recovery feedback). */
export async function assertFreshWhatsAppInbound(db: DbClient, input: {
  scope: WhatsAppScope; sourceTurnId: string;
}): Promise<void> {
  if (!(await inspectWhatsAppInboundFreshness(db, input)).fresh) throw new WhatsAppNewerInboundError();
}

/** Call inside the effect transaction: the lock fences a concurrent route change. */
export async function ownsWhatsAppTurnRoute(db: DbClient, proof: WhatsAppTurnRouteProof): Promise<boolean> {
  const direct = proof.provider === 'whatsapp_cloud';
  if (direct && !(proof.directEnabled ?? process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true')) return false;
  if (!proof.phoneNumberId) return !direct && !proof.expected;
  const rows = await db<Array<{ owner: string; revision: number | string; waba_id: string }>>`
    SELECT * FROM studyx_private.whatsapp_route_ingress_lock(${proof.workspaceId}::uuid, ${proof.phoneNumberId})`;
  if (!rows.length) {
    const [history] = await db<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history
      WHERE workspace_id=${proof.workspaceId}::uuid AND phone_number_id=${proof.phoneNumberId}) AS found`;
    return !direct && !proof.expected && !history.found;
  }
  if (rows.length !== 1) return false;
  const row = rows[0];
  if (row.owner !== (direct ? 'meta' : 'botpress')) return false;
  if (direct && proof.integrationId !== `${row.waba_id}:${proof.phoneNumberId}`) return false;
  const expected = proof.expected;
  return !expected || (expected.scope.workspaceId === proof.workspaceId
    && expected.scope.phoneNumberId === proof.phoneNumberId && expected.scope.wabaId === row.waba_id
    && expected.revision === Number(row.revision));
}
