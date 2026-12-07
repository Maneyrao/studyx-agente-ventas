import type { DbClient } from '@/lib/db/types';
import type { Contact } from '@/lib/services/contact.service';
import { auditLog } from '@/lib/audit/logger';
import { getOrCreateOpenConversation } from '@/lib/services/conversation.service';
import { lockWhatsAppCapture, WhatsAppPreviewHold } from './postgres-whatsapp-preview';
import type { WhatsAppWebhookAccount } from './whatsapp-webhook';

type Scope = {
  workspaceId: string; integrationId: string; externalConversationId: string; phone: string;
  businessAccountId: string; phoneNumberId: string;
};

/** The provider identity, account, workspace and verified sender must all agree. */
export async function resolveMetaTestTarget(db: DbClient, workspaceSlug: string, captureId: string, account: WhatsAppWebhookAccount) {
  const { capture, normalized } = await lockWhatsAppCapture(db, workspaceSlug, captureId, account);
  const payload = capture.payload as { message?: { id?: unknown } } | null;
  if (payload?.message?.id !== capture.message_id) throw new WhatsAppPreviewHold('CAPTURE_MESSAGE_ID_MISMATCH');
  const integrationId = `${account.businessAccountId}:${account.phoneNumberId}`;
  const scope: Scope = { ...account, workspaceId: capture.workspace_id, phone: normalized.phone,
    integrationId, externalConversationId: `${integrationId}:${normalized.phone}` };

  // The phone key on contacts is global. Reusing an existing phone must never
  // grant a new workspace membership or reactivate an archived one.
  // The legacy resolver logs the full phone on every receipt. Keep the test
  // sender in the protected database and audit by contact ID only.
  const [created] = await db<Contact[]>`INSERT INTO public.contacts (phone, channel_origin)
    VALUES (${scope.phone}, 'whatsapp') ON CONFLICT (phone) DO NOTHING RETURNING *`;
  const contact = created ?? (await db<Contact[]>`SELECT * FROM public.contacts WHERE phone = ${scope.phone} FOR UPDATE`)[0];
  if (!contact || contact.deleted_at !== null) throw new WhatsAppPreviewHold('META_TEST_CONTACT_SCOPE_CONFLICT');
  if (created) {
    await auditLog({ action: 'contact.created', entity_type: 'contact', entity_id: contact.id,
      event_key: `meta-test:${captureId}:contact`, correlation_id: captureId, payload: { channel: 'whatsapp' } }, db);
  } else {
    const members = await db<Array<{ workspace_id: string; lifecycle_status: string }>>`SELECT workspace_id, lifecycle_status
      FROM public.workspace_contacts WHERE contact_id = ${contact.id}::uuid FOR UPDATE`;
    if (members.length !== 1 || members[0]?.workspace_id !== scope.workspaceId || members[0].lifecycle_status !== 'active') {
      throw new WhatsAppPreviewHold('META_TEST_CONTACT_SCOPE_CONFLICT');
    }
  }

  // channel_account_thread_bindings is explicitly reserved for Botpress.
  // Keep the direct account and tenant proof on the direct provider's thread.
  const [thread] = await db<Array<{ id: string }>>`INSERT INTO public.channel_threads
    (contact_id, provider, integration_id, channel, external_conversation_id, metadata)
    VALUES (${contact.id}::uuid, 'whatsapp_cloud', ${integrationId}, 'whatsapp', ${scope.externalConversationId},
      jsonb_build_object('workspace_id', ${scope.workspaceId}::text, 'business_account_id', ${account.businessAccountId}::text,
        'bot_phone_number_id', ${account.phoneNumberId}::text, 'external_user_id', ${scope.phone}::text))
    ON CONFLICT (provider, integration_id, external_conversation_id) DO UPDATE SET last_seen_at = now()
    WHERE channel_threads.contact_id = EXCLUDED.contact_id AND channel_threads.channel = EXCLUDED.channel
      AND channel_threads.unusable_at IS NULL AND channel_threads.metadata @> EXCLUDED.metadata
    RETURNING id`;
  if (!thread) throw new WhatsAppPreviewHold('META_TEST_THREAD_SCOPE_CONFLICT');

  // A retransmission can arrive after the original chat is closed. Return
  // that capture's original turn without opening/replacing any conversation.
  if (capture.preview_batch_id) {
    const [original] = await db<Array<{ id: string }>>`SELECT co.id FROM public.inbound_batches b
      JOIN public.conversations co ON co.id = b.conversation_id
      JOIN public.messages m ON m.batch_id = b.id
      JOIN public.channel_events e ON e.id = m.source_event_id
      WHERE b.id = ${capture.preview_batch_id}::uuid AND co.channel_thread_id = ${thread.id}::uuid
        AND co.contact_id = ${contact.id}::uuid AND m.direction = 'inbound'
        AND e.external_message_id = ${capture.message_id} AND e.channel_thread_id = ${thread.id}::uuid`;
    if (!original) throw new WhatsAppPreviewHold('CAPTURE_CONVERSATION_MISMATCH');
    return { capture, normalized, scope, thread_id: thread.id, conversation_id: original.id, contact };
  }

  const [open] = await db<Array<{ id: string; channel_thread_id: string | null }>>`SELECT id, channel_thread_id
    FROM public.conversations WHERE contact_id = ${contact.id}::uuid AND channel = 'whatsapp' AND status = 'open'
    FOR UPDATE`;
  // The normal Botpress flow can adopt an unbound chat or close the previous
  // chat. Neither operation is allowed for a message from the Meta test number.
  if (open && open.channel_thread_id !== thread.id) throw new WhatsAppPreviewHold('META_TEST_THREAD_SCOPE_CONFLICT');
  const conversation = open ?? await getOrCreateOpenConversation(contact.id, 'whatsapp', { db, channel_thread_id: thread.id });
  return { capture, normalized, scope, thread_id: thread.id, conversation_id: conversation.id, contact };
}

export async function assertMetaTestBatchScope(db: DbClient, batchId: string,
  target: { scope: Scope; contact: { id: string }; thread_id: string; conversation_id: string }): Promise<void> {
  const { scope, contact, thread_id, conversation_id } = target;
  const [proof] = await db<Array<{ valid: boolean }>>`
    SELECT b.contact_id = ${contact.id}::uuid AND b.conversation_id = ${conversation_id}::uuid AND
      NOT EXISTS (SELECT 1 FROM public.messages m LEFT JOIN public.channel_events e ON e.id = m.source_event_id
        LEFT JOIN studyx_private.whatsapp_webhook_inbox receipt ON receipt.workspace_id = ${scope.workspaceId}::uuid
          AND receipt.business_account_id = ${scope.businessAccountId} AND receipt.phone_number_id = ${scope.phoneNumberId}
          AND receipt.kind = 'message' AND receipt.message_id = e.external_message_id AND receipt.preview_batch_id = b.id
          AND receipt.payload #>> '{message,id}' = e.external_message_id AND receipt.payload #>> '{message,type}' = 'text'
          AND receipt.payload #>> '{message,from}' = ${scope.phone.slice(1)}
          AND receipt.payload #>> '{message,text,body}' = m.content
        WHERE m.batch_id = b.id AND m.direction = 'inbound' AND
          (receipt.id IS NULL OR m.contact_id IS DISTINCT FROM b.contact_id OR m.conversation_id IS DISTINCT FROM b.conversation_id
           OR e.provider IS DISTINCT FROM 'whatsapp_cloud' OR e.integration_id IS DISTINCT FROM ${scope.integrationId}
           OR e.channel IS DISTINCT FROM 'whatsapp' OR e.channel_thread_id IS DISTINCT FROM ${thread_id}::uuid
           OR e.contact_id IS DISTINCT FROM b.contact_id OR e.external_conversation_id IS DISTINCT FROM ${scope.externalConversationId}))
      AS valid FROM public.inbound_batches b WHERE b.id = ${batchId}::uuid`;
  if (!proof?.valid) throw new WhatsAppPreviewHold('META_TEST_BATCH_SCOPE_CONFLICT');
}
