import { laneOn } from '@/features/messaging/domain/whatsapp-system-lane';
import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';
import { logger } from '@/lib/observability/structured-log';
import { buildAuthorizedEgress, verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { quietHoursDecisionV1 } from '@/shared/conversation/contact-quiet-hours';
import { CHAT_FOLLOWUP_WINDOW_MARGIN_MS } from '@/shared/conversation/chat-followup';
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
type Destination = {
  address: string; academyName: string; firstName: string | null;
  quietHours?: { phoneE164: string | null; workspaceTimezone: string; windowExpiresAt: Date };
  /** Set when the number is owned by the direct (Meta) route. */
  route?: { revision: number; wabaId: string; phoneNumberId: string };
};
/** Everything the lane's handler needs to send what this cron composed. */
export type ChatFollowupLanePayload = {
  address: string; text: string; authorizedEgress: ReturnType<typeof buildAuthorizedEgress>;
  workspaceId: string; contactId: string; conversationId: string;
};
export type ChatFollowupLaneJob = {
  wabaId: string; phoneNumberId: string; revision: number; payload: ChatFollowupLanePayload;
  composedAfter: Date; windowExpiresAt: Date;
};
export const chatFollowupKey = (id: string) => `agent-a-chat-followup:${id}`;
/** STUDYX_LANE_CHAT_FOLLOWUP=true moves the send onto the per-chat system lane (Meta-owned routes only). */
const laneEnabled = () => laneOn('CHAT_FOLLOWUP');
export interface ChatFollowupStore {
  expire(): Promise<void>;
  claimDue(): Promise<DueChatFollowup[]>;
  destination(row: DueChatFollowup): Promise<Destination | null>;
  prepare(row: DueChatFollowup, text: string): Promise<boolean>;
  finish(row: DueChatFollowup, deliveryId: string | null, reason: string | null): Promise<void>;
  /** Move a leased booking to a later time and release the lease. */
  defer(row: DueChatFollowup, until: Date): Promise<void>;
  /** Hand the composed follow-up to the system lane and mark it queued so this cron does not claim it again. */
  enqueue?(row: DueChatFollowup, job: ChatFollowupLaneJob): Promise<boolean>;
}
export type ComposeChatFollowup = (input: { academyName: string; firstName: string | null; topic: string }) => Promise<string>;

export async function sendChatFollowups(deps: {
  store: ChatFollowupStore;
  compose: ComposeChatFollowup;
  sender(destination: string): ManagedOutboundSender;
  now?: () => Date;
}) {
  await deps.store.expire();
  const due = await deps.store.claimDue();
  const counts = { sent: 0, blocked: 0, retryable: 0 };
  const lane = laneEnabled();
  const queued = { queued: 0 };
  await Promise.all(due.map(async (row) => {
    try {
      const destination = await deps.store.destination(row);
      if (!destination) {
        await deps.store.finish(row, null, 'WHATSAPP_INELIGIBLE');
        counts.blocked += 1;
        return;
      }
      const { academyName, firstName, address, quietHours } = destination;
      if (quietHours) {
        const quiet = quietHoursDecisionV1({
          phoneE164: quietHours.phoneE164, workspaceTimezone: quietHours.workspaceTimezone,
          now: (deps.now ?? (() => new Date()))(),
        });
        if (!quiet.allowed) {
          // Same 23 h cap the booking honours: never defer into the last hour of the reply window.
          if (quiet.nextOpenAt.getTime() >= quietHours.windowExpiresAt.getTime() - CHAT_FOLLOWUP_WINDOW_MARGIN_MS) {
            await deps.store.finish(row, null, 'QUIET_HOURS_WINDOW_CLOSED');
            counts.blocked += 1;
          } else {
            await deps.store.defer(row, quiet.nextOpenAt);
            counts.retryable += 1;
          }
          return;
        }
      }
      // Taken before composing: anything the contact writes while the message is being composed makes it stale.
      const composedAfter = (deps.now ?? (() => new Date()))();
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
      if (lane && destination.route && deps.store.enqueue) {
        const windowExpiresAt = quietHours?.windowExpiresAt;
        if (windowExpiresAt && await deps.store.enqueue(row, {
          ...destination.route, composedAfter, windowExpiresAt,
          payload: { address, text, authorizedEgress, workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id },
        })) queued.queued += 1;
        return;
      }
      const result = await deps.sender(address)({
        workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id,
        idempotencyKey: chatFollowupKey(row.id), text, authorizedEgress,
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
  return lane ? { ...counts, ...queued } : counts;
}
