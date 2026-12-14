import type { ChatFollowupLanePayload } from '@/features/conversation/application/send-chat-followups';
import { isWhatsAppOperationalHold } from '../whatsapp-operational-hold';
import { systemJobHandlers, systemJobSettlers, type SystemJobHandler, type SystemJobSettler } from '../run-whatsapp-system-job';

// The database client is loaded on first use: importing this file only registers the handler.
const loadSql = async () => (await import('@/lib/db/orchestrator')).sql;

/** Provider refusals the cron has always treated as "try again" rather than final. */
const RETRYABLE = /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING|DELIVERY_(?:IN_PROGRESS|LEASE_NOT_ACQUIRED))$/u;

/**
 * Sends the follow-up the cron composed, under the cron's own delivery key (exactly-once through the async
 * dispatch ledger), so running it twice after a crash never produces a second message.
 */
export const chatFollowupHandler: SystemJobHandler = async (job) => {
  const payload = job.payload as ChatFollowupLanePayload;
  const { PostgresChatFollowups } = await import('@/features/conversation/adapters/postgres-chat-followups');
  // The follow-up may have been cancelled, expired or quarantined since it was queued.
  if (!await new PostgresChatFollowups(await loadSql()).stillQueued(job.ledgerId)) {
    return { outcome: 'rejected_by_policy', reason: 'CHAT_FOLLOWUP_NO_LONGER_QUEUED' };
  }
  const { createManagedOutboundSender } = await import('../../adapters/managed-outbound');
  const result = await createManagedOutboundSender(await loadSql(), payload.address, undefined, true, undefined, true)({
    workspaceId: payload.workspaceId, contactId: payload.contactId, conversationId: payload.conversationId,
    idempotencyKey: job.idempotencyKey, text: payload.text, authorizedEgress: payload.authorizedEgress,
    preferredChannel: 'whatsapp', purpose: 'conversational', leaseGuard: job.leaseOwned,
  });
  if (result.outcome === 'sent' && result.channel === 'whatsapp' && result.deliveryId) return { outcome: 'sent', reason: null };
  if (isWhatsAppOperationalHold(result.reason)) return { outcome: 'retryable', reason: result.reason };
  if (result.outcome === 'retryable' && result.reason && RETRYABLE.test(result.reason)) return { outcome: 'retryable', reason: result.reason };
  return { outcome: result.outcome === 'sent' || result.outcome === 'retryable' ? 'permanent' : result.outcome, reason: result.reason ?? 'NOT_SENT' };
};

/** Moves the follow-up row out of 'queued' once the lane has decided. A retry (pending) leaves it queued. */
export const chatFollowupSettler: SystemJobSettler = async (job, settlement) => {
  const { PostgresChatFollowups } = await import('@/features/conversation/adapters/postgres-chat-followups');
  const store = new PostgresChatFollowups(await loadSql());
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
