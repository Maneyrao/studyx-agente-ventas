import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';
import { logger } from '@/lib/observability/structured-log';
import { buildAuthorizedEgress, verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import type { ManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';

export interface DueChatFollowup {
  id: string;
  workspace_id: string;
  contact_id: string;
  conversation_id: string;
  thread_id: string;
  lease_token: string;
  topic: string;
  resume_text: string | null;
}
type Destination = { address: string; academyName: string; firstName: string | null };
export interface ChatFollowupStore {
  expire(): Promise<void>;
  claimDue(): Promise<DueChatFollowup[]>;
  destination(row: DueChatFollowup): Promise<Destination | null>;
  prepare(row: DueChatFollowup, text: string): Promise<boolean>;
  finish(row: DueChatFollowup, deliveryId: string | null, reason: string | null): Promise<void>;
}
export type ComposeChatFollowup = (input: { academyName: string; firstName: string | null; topic: string }) => Promise<string>;

export async function sendChatFollowups(deps: {
  store: ChatFollowupStore;
  compose: ComposeChatFollowup;
  sender(destination: string): ManagedOutboundSender;
}) {
  await deps.store.expire();
  const due = await deps.store.claimDue();
  const counts = { sent: 0, blocked: 0, retryable: 0 };
  await Promise.all(due.map(async (row) => {
    try {
      const destination = await deps.store.destination(row);
      if (!destination) {
        await deps.store.finish(row, null, 'WHATSAPP_INELIGIBLE');
        counts.blocked += 1;
        return;
      }
      const { academyName, firstName, address } = destination;
      const text = (row.resume_text ?? await deps.compose({ academyName, firstName, topic: row.topic })).trim();
      const authorizedEgress = buildAuthorizedEgress({ content: text, authorized_urls: [], protected_facts: [] });
      if (!text || !verifyAuthorizedEgress({ content: text, manifest: authorizedEgress }).ok) {
        throw new Error('UNSUPPORTED_CHAT_FOLLOWUP');
      }
      if (!await deps.store.prepare(row, text)) return;
      if ((await deps.store.destination(row))?.address !== address) {
        await deps.store.finish(row, null, 'WHATSAPP_INELIGIBLE');
        counts.blocked += 1;
        return;
      }
      const result = await deps.sender(address)({
        workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id,
        idempotencyKey: `agent-a-chat-followup:${row.id}`, text, authorizedEgress,
        preferredChannel: 'whatsapp', purpose: 'conversational',
      });
      if (isWhatsAppOperationalHold(result.reason)) { counts.retryable += 1; return; }
      const deliveryId = result.outcome === 'sent' && result.channel === 'whatsapp' ? result.deliveryId : null;
      if (result.outcome === 'retryable' && result.reason
        && /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING|DELIVERY_(?:IN_PROGRESS|LEASE_NOT_ACQUIRED))$/u.test(result.reason)) {
        counts.retryable += 1;
        return;
      }
      await deps.store.finish(row, deliveryId, deliveryId ? null : result.reason ?? 'NOT_SENT');
      if (deliveryId) counts.sent += 1;
      else counts.blocked += 1;
    } catch (error) {
      // Keep the lease and delivery key. The managed ledger fences an ambiguous delivery.
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]{3,80}$/u.test(error.message)
        ? error.message : 'CHAT_FOLLOWUP_RETRY';
      logger.warn({ event: 'conversation.chat_followup.retry', followup_id: row.id, code });
      counts.retryable += 1;
    }
  }));
  return counts;
}
