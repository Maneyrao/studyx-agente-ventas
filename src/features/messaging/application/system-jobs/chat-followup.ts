import { sql } from '@/lib/db/orchestrator';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import type { ChatFollowupLanePayload } from '@/features/conversation/application/send-chat-followups';
import { createManagedOutboundSender } from '../../adapters/managed-outbound';
import { isWhatsAppOperationalHold } from '../whatsapp-operational-hold';
import { systemJobHandlers, systemJobSettlers, type SystemJobHandler, type SystemJobSettler } from '../run-whatsapp-system-job';

/** Provider refusals the cron has always treated as "try again" rather than final. */
const RETRYABLE = /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING|DELIVERY_(?:IN_PROGRESS|LEASE_NOT_ACQUIRED))$/u;

/**
 * Sends the follow-up the cron composed, under the cron's own delivery key (exactly-once through the async
 * dispatch ledger), so running it twice after a crash never produces a second message.
 */
export const chatFollowupHandler: SystemJobHandler = async (job) => {
  const payload = job.payload as ChatFollowupLanePayload;
  const result = await createManagedOutboundSender(sql, payload.address, undefined, true, undefined, true)({
    workspaceId: payload.workspaceId, contactId: payload.contactId, conversationId: payload.conversationId,
    idempotencyKey: job.idempotencyKey, text: payload.text, authorizedEgress: payload.authorizedEgress,
    preferredChannel: 'whatsapp', purpose: 'conversational',
  });
  if (result.outcome === 'sent' && result.channel === 'whatsapp' && result.deliveryId) return { outcome: 'sent', reason: null };
  if (isWhatsAppOperationalHold(result.reason)) return { outcome: 'retryable', reason: result.reason };
  if (result.outcome === 'retryable' && result.reason && RETRYABLE.test(result.reason)) return { outcome: 'retryable', reason: result.reason };
  return { outcome: result.outcome === 'sent' || result.outcome === 'retryable' ? 'permanent' : result.outcome, reason: result.reason ?? 'NOT_SENT' };
};

/** Moves the follow-up row out of 'queued' once the lane has decided. A retry (pending) leaves it queued. */
export const chatFollowupSettler: SystemJobSettler = async (job, settlement) => {
  const store = new PostgresChatFollowups(sql);
  switch (settlement.classification) {
    case 'completed': return store.settleQueued(job.ledgerId, 'sent', null);
    case 'superseded': return store.settleQueued(job.ledgerId, 'cancelled', settlement.reason);
    case 'expired':
      return settlement.reason === 'SYSTEM_JOB_EXPIRED'
        ? store.settleQueued(job.ledgerId, 'expired', 'TIME_EXPIRED') : store.settleQueued(job.ledgerId, 'unsent', settlement.reason);
    case 'failed_final': return store.settleQueued(job.ledgerId, 'unsent', settlement.reason);
    default: return;
  }
};

systemJobHandlers.chat_followup = chatFollowupHandler;
systemJobSettlers.chat_followup = chatFollowupSettler;
