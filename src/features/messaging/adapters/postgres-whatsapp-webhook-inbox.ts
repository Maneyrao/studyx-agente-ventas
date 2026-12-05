import { jsonbParam } from '@/lib/db/json';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppWebhookAccount, WhatsAppWebhookEvent } from './whatsapp-webhook';

/** One atomic statement. An ambiguous commit can be retried without overwriting the first receipt. */
export async function captureWhatsAppWebhookBatch(
  workspaceSlug: string,
  account: WhatsAppWebhookAccount,
  events: readonly WhatsAppWebhookEvent[],
  client?: DbClient,
): Promise<void> {
  if (events.length === 0) return;
  const db = client ?? (await import('@/lib/db/orchestrator')).sql;
  const [result] = await db<Array<{ workspace_found: boolean }>>`
    WITH workspace AS (
      SELECT id FROM public.workspaces WHERE slug = ${workspaceSlug} AND status = 'active'
    ), captured AS (
      INSERT INTO studyx_private.whatsapp_webhook_inbox (
        workspace_id, business_account_id, phone_number_id, kind, message_id, status, occurred_at, payload
      )
      SELECT workspace.id, ${account.businessAccountId}, ${account.phoneNumberId},
             event.kind, event.message_id, event.status, event.occurred_at, event.payload
      FROM workspace
      CROSS JOIN jsonb_to_recordset(${jsonbParam(db, events)}) AS event (
        kind text, message_id text, status text, occurred_at timestamptz, payload jsonb
      )
      ON CONFLICT DO NOTHING
    )
    SELECT EXISTS (SELECT 1 FROM workspace) AS workspace_found
  `;
  if (!result?.workspace_found) throw new Error('WHATSAPP_CAPTURE_WORKSPACE_UNAVAILABLE');
}
