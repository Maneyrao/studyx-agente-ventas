import type { DbClient } from '@/lib/db/types';
import type { Contact } from '@/lib/services/contact.service';
import { normalizeCapturedWhatsAppText, WHATSAPP_PREVIEW_DATABASE_NAME } from '../domain/whatsapp-preview-input';
import type { WhatsAppWebhookAccount } from './whatsapp-webhook';

export class WhatsAppPreviewHold extends Error {
  constructor(public readonly code: string) { super(code); this.name = 'WhatsAppPreviewHold'; }
}

export async function assertPreviewBatchScope(db: DbClient, batchId: string): Promise<void> {
  const [scope] = await db<Array<{ mixed: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM public.messages m
      LEFT JOIN public.channel_events e ON e.id = m.source_event_id
      WHERE m.batch_id = ${batchId}::uuid AND m.direction = 'inbound'
        AND e.provider IS DISTINCT FROM 'whatsapp_cloud') AS mixed
  `;
  if (scope.mixed) throw new WhatsAppPreviewHold('BATCH_HAS_NON_PREVIEW_MESSAGES');
}

/** Both local modes start with the same signed, account-scoped receipt. */
export async function lockWhatsAppCapture(db: DbClient, workspaceSlug: string, captureId: string, account: WhatsAppWebhookAccount) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(captureId)) {
    throw new WhatsAppPreviewHold('INVALID_CAPTURE_ID');
  }
  const [capture] = await db<Array<{
    workspace_id: string; business_account_id: string; phone_number_id: string; message_id: string;
    occurred_at: Date; payload: unknown; kind: 'message' | 'status'; preview_batch_id: string | null;
  }>>`
    SELECT i.workspace_id, i.business_account_id, i.phone_number_id, i.message_id, i.occurred_at,
           i.payload, i.kind, i.preview_batch_id
    FROM studyx_private.whatsapp_webhook_inbox i
    JOIN public.workspaces w ON w.id = i.workspace_id
    WHERE i.id = ${captureId}::uuid AND w.slug = ${workspaceSlug} AND w.status = 'active'
      AND i.business_account_id = ${account.businessAccountId} AND i.phone_number_id = ${account.phoneNumberId}
      AND w.environment IN ('sandbox','staging') AND current_database() = ${WHATSAPP_PREVIEW_DATABASE_NAME}
    FOR UPDATE OF i
  `;
  if (!capture) throw new WhatsAppPreviewHold('CAPTURE_NOT_IN_PREVIEW_WORKSPACE');
  if (capture.kind !== 'message') throw new WhatsAppPreviewHold('NOT_AN_INBOUND_MESSAGE');
  const normalized = normalizeCapturedWhatsAppText(capture.payload);
  if ('held' in normalized) throw new WhatsAppPreviewHold(normalized.held);

  return { capture, normalized };
}

/** Preview only attaches to an existing, verified Botpress chat. */
export async function resolveWhatsAppPreviewTarget(db: DbClient, workspaceSlug: string, captureId: string, account: WhatsAppWebhookAccount) {
  const { capture, normalized } = await lockWhatsAppCapture(db, workspaceSlug, captureId, account);
  const targets = await db<Array<{ contact: Contact; conversation_id: string; thread_id: string }>>`
    SELECT to_jsonb(c) AS contact, conv.id AS conversation_id, binding.canonical_thread_id AS thread_id
    FROM public.channel_account_thread_bindings binding
    JOIN public.workspace_contacts member ON member.workspace_id = binding.workspace_id
      AND member.contact_id = binding.contact_id AND member.lifecycle_status = 'active'
    JOIN public.contacts c ON c.id = binding.contact_id AND c.deleted_at IS NULL
    JOIN public.conversations conv ON conv.channel_thread_id = binding.canonical_thread_id
      AND conv.contact_id = c.id AND conv.channel = 'whatsapp' AND conv.status = 'open'
    WHERE binding.workspace_id = ${capture.workspace_id}::uuid AND binding.channel = 'whatsapp'
      AND binding.bot_phone_number_id = ${capture.phone_number_id} AND c.phone = ${normalized.phone}
    FOR UPDATE OF c, conv
  `;
  if (targets.length !== 1) throw new WhatsAppPreviewHold('CANONICAL_WHATSAPP_CHAT_UNRESOLVED');
  return { capture, normalized, ...targets[0]! };
}
