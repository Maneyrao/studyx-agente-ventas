import type { DbClient } from '@/lib/db/types';
import { createManagedOutboundSender, type ManagedOutboundSender } from '../../adapters/managed-outbound';
import {
  reserveSlot, stillSilent, stopSilenceOffer, SILENCE_AMBIGUOUS_REASON, SILENCE_RETRY_REASON,
} from '@/features/conversation/application/silence-call-offers';
import { systemJobHandlers, systemJobSettlers, type SystemJobHandler, type SystemJobSettler } from '../run-whatsapp-system-job';

type Payload = {
  workspaceSlug: string; phoneId: string; decisionId: string; leaseToken: string; workspaceId: string; contactId: string;
  conversationId: string; destination: string; callOfferCount: number; routeSnapshot: { owner: 'meta'; revision: number };
  text: string; authorizedEgress: unknown;
};

/** Sends a queued silence offer. The slot is reserved right before the send (beforeSend), exactly as the cron path does. */
export function createSilenceOfferHandler(db: DbClient,
  makeSender: (destination: string, beforeSend: () => Promise<boolean>) => ManagedOutboundSender
  = (destination, beforeSend) => createManagedOutboundSender(db as never, destination, undefined, true, beforeSend, true)): SystemJobHandler {
  return async job => {
    const p = job.payload as Payload;
    // A re-run after the send landed (crash before the job settled) is already done.
    const [done] = await db`SELECT 1 FROM agent_a_silence_offers WHERE decision_id=${p.decisionId} AND delivery_id IS NOT NULL`;
    if (done) return { outcome: 'sent', reason: null };
    // Right before sending: the offer must still be queued (not cancelled, stopped or re-leased) and still eligible
    // (source capture not quarantined, pilot/public gate open, contact still silent). Otherwise end it without sending.
    const [queued] = await db`SELECT 1 FROM agent_a_silence_offers WHERE decision_id=${p.decisionId} AND lease_token=${p.leaseToken}
      AND lease_until='infinity'::timestamptz AND delivery_id IS NULL AND stopped_at IS NULL`;
    if (!queued) return { outcome: 'permanent', reason: 'SILENCE_OFFER_NOT_QUEUED' };
    const scope = { workspaceSlug: p.workspaceSlug, phoneId: p.phoneId };
    const row = { decision_id: p.decisionId, lease_token: p.leaseToken, workspace_id: p.workspaceId, contact_id: p.contactId,
      conversation_id: p.conversationId, destination: p.destination, call_offer_count: p.callOfferCount, route_snapshot: p.routeSnapshot } as never;
    if (!await stillSilent(db, scope, row)) return { outcome: 'rejected_by_policy', reason: 'SILENCE_OFFER_NO_LONGER_ELIGIBLE' };
    const result = await makeSender(p.destination, () => reserveSlot(db, scope, row))({
      workspaceId: p.workspaceId, contactId: p.contactId, conversationId: p.conversationId,
      idempotencyKey: job.idempotencyKey, text: p.text, authorizedEgress: p.authorizedEgress as object,
      expectedWhatsAppRoute: p.routeSnapshot, preferredChannel: 'whatsapp', purpose: 'conversational',
    });
    if (result.outcome === 'sent' && result.channel === 'whatsapp' && result.deliveryId) return { outcome: 'sent', reason: null };
    if (result.outcome === 'sent') return { outcome: 'permanent', reason: result.reason };
    if (result.outcome !== 'retryable' || SILENCE_RETRY_REASON.test(result.reason ?? '')) return { outcome: result.outcome, reason: result.reason };
    // Timeout or lost acknowledgement: never reopen the budget or infer consent. Freeze the offer with its slot held.
    if (SILENCE_AMBIGUOUS_REASON.test(result.reason ?? '')) {
      await stopSilenceOffer(db, { decision_id: p.decisionId, lease_token: p.leaseToken }, true);
      return { outcome: 'retryable', reason: 'LOGICAL_SEND_UNCERTAIN' };
    }
    return { outcome: 'permanent', reason: result.reason };
  };
}

/** Closes the offer ledger: a retry only frees the slot; every other end stops the offer (idempotent). */
export function createSilenceOfferSettler(db: DbClient): SystemJobSettler {
  return async (job, settlement) => {
    const p = job.payload as Payload;
    const ref = { decision_id: p.decisionId, lease_token: p.leaseToken };
    if (settlement.state === 'pending') return stopSilenceOffer(db, ref, false, true);
    if (settlement.classification === 'completed') return;
    await stopSilenceOffer(db, ref);
  };
}

const lazyDb = async () => (await import('@/lib/db/orchestrator')).sql as unknown as DbClient;
systemJobHandlers.silence_offer = async job => createSilenceOfferHandler(await lazyDb())(job);
systemJobSettlers.silence_offer = async (job, settlement) => createSilenceOfferSettler(await lazyDb())(job, settlement);
