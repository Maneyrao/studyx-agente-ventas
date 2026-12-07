import type { DbClient } from '@/lib/db/types';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { requireLocalWhatsAppPreviewDatabase, WHATSAPP_PREVIEW_DATABASE_NAME } from '../domain/whatsapp-preview-input';
import { assertMetaTestBatchScope } from './postgres-whatsapp-meta-test-ingress';

export interface RestrictedMetaTestCommit {
  transport_ownership?: unknown;
  conversation_pipeline_v1?: unknown;
  decision: { business_action?: unknown; intent?: string; response_type?: string | null; reason_code?: string };
  agent_turn_v2?: {
    conversation_only?: boolean;
    requested_action?: { type: string } | null;
    proposal: {
      proposed_action: { type: string };
      chat_followup?: unknown;
      call_destination?: unknown;
      response: { call_offer?: unknown };
    };
  } | null;
}
/** Shape gate only; provenance and original factual/egress guards remain mandatory. */
export function isRestrictedMetaTestCommit(input: RestrictedMetaTestCommit): boolean {
  if (input.transport_ownership != null || input.conversation_pipeline_v1 != null || input.decision.business_action != null) return false;
  const turn = input.agent_turn_v2;
  if (!turn) return input.decision.intent === 'opt_out' && input.decision.response_type === 'opt_out_ack'
    && input.decision.reason_code === 'EXPLICIT_OPT_OUT_ACK';
  const proposal = turn.proposal;
  return turn.conversation_only === true && proposal.proposed_action.type === 'none'
    && (turn.requested_action == null || turn.requested_action.type === 'none')
    && proposal.chat_followup == null && proposal.call_destination == null && proposal.response.call_offer == null;
}

/** Narrow compatibility exception for the original signed, allowlisted local pilot. */
export async function isRestrictedLocalMetaTestTurn(db: DbClient, turnId: string): Promise<boolean> {
  let workspaceSlug: string;
  try {
    requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
    workspaceSlug = loadBusinessWorkspaceConfig().workspaceSlug;
  } catch { return false; }
  const businessAccountId = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() ?? '';
  const phoneNumberId = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() ?? '';
  if (!/^[0-9]{1,32}$/u.test(businessAccountId) || !/^[0-9]{1,32}$/u.test(phoneNumberId)) return false;
  const recipients = (process.env.STUDYX_META_TEST_RECIPIENTS ?? '').split(',').map(value => value.trim())
    .filter(value => /^\+[1-9][0-9]{7,14}$/u.test(value) && !value.startsWith('+999'));
  if (recipients.length === 0) return false;
  const integrationId = `${businessAccountId}:${phoneNumberId}`;
  const rows = await db<Array<{ workspace_id: string; contact_id: string; thread_id: string; conversation_id: string;
    batch_id: string; phone: string; external_conversation_id: string }>>`
    SELECT w.id AS workspace_id,c.id AS contact_id,t.id AS thread_id,co.id AS conversation_id,
      m.batch_id,c.phone,t.external_conversation_id
    FROM public.messages m
    JOIN public.channel_events e ON e.id=m.source_event_id AND e.direction='inbound'
      AND e.provider='whatsapp_cloud' AND e.channel='whatsapp' AND e.integration_id=${integrationId}
    JOIN public.conversations co ON co.id=m.conversation_id AND co.channel='whatsapp'
    JOIN public.contacts c ON c.id=m.contact_id AND c.id=co.contact_id AND c.deleted_at IS NULL
    JOIN public.channel_threads t ON t.id=e.channel_thread_id AND t.id=co.channel_thread_id
      AND t.contact_id=c.id AND e.contact_id=c.id AND t.provider=e.provider AND t.channel=e.channel
      AND t.integration_id=e.integration_id AND t.external_conversation_id=e.external_conversation_id AND t.unusable_at IS NULL
    JOIN public.workspace_contacts wc ON wc.contact_id=c.id AND wc.lifecycle_status='active'
    JOIN public.workspaces w ON w.id=wc.workspace_id AND w.slug=${workspaceSlug} AND w.status='active'
      AND w.environment IN ('sandbox','staging')
    JOIN studyx_private.whatsapp_webhook_inbox cap ON cap.preview_batch_id=m.batch_id AND cap.direct_batch_id IS NULL
      AND cap.workspace_id=w.id AND cap.business_account_id=${businessAccountId} AND cap.phone_number_id=${phoneNumberId}
      AND cap.kind='message' AND cap.message_id=e.external_message_id
      AND cap.payload#>>'{message,id}'=e.external_message_id AND cap.payload#>>'{message,type}'='text'
      AND cap.payload#>>'{message,from}'=substr(c.phone,2) AND cap.payload#>>'{message,text,body}'=m.content
    WHERE current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME} AND m.id=${turnId}::uuid AND m.direction='inbound'
      AND c.phone=ANY(${recipients}::text[]) AND t.external_conversation_id=${integrationId}||':'||c.phone
      AND t.metadata->>'workspace_id'=w.id::text AND t.metadata->>'business_account_id'=${businessAccountId}
      AND t.metadata->>'bot_phone_number_id'=${phoneNumberId} AND t.metadata->>'external_user_id'=c.phone
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=w.id
        AND r.waba_id=${businessAccountId} AND r.phone_number_id=${phoneNumberId})
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history r WHERE r.workspace_id=w.id
        AND r.waba_id=${businessAccountId} AND r.phone_number_id=${phoneNumberId})
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox direct WHERE direct.direct_batch_id=m.batch_id)
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox direct WHERE direct.preview_batch_id=m.batch_id
        AND direct.direct_batch_id IS NOT NULL)
  `;
  if (rows.length !== 1) return false;
  const row = rows[0];
  try {
    await assertMetaTestBatchScope(db,row.batch_id, { scope: { workspaceId:row.workspace_id,businessAccountId,phoneNumberId,
      integrationId,externalConversationId:row.external_conversation_id,phone:row.phone }, contact:{id:row.contact_id},
    thread_id:row.thread_id,conversation_id:row.conversation_id });
    return true;
  } catch { return false; }
}
