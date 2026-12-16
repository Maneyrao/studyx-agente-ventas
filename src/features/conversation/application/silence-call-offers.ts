import { laneOn } from '@/features/messaging/domain/whatsapp-system-lane';
import { loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
import { isPilotConversationAllowed } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import type postgres from 'postgres';
import type { DbClient } from '@/lib/db/types';
import { buildAuthorizedEgress, verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import type { ManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { solicitsACall, confirmsACall } from '../domain/operational-promise-guard';
import { quietHoursDecisionV1 } from '@/shared/conversation/contact-quiet-hours';
import { PROACTIVE_CALL_OFFER_LIMIT_V1 } from '@/shared/conversation/call-offer-format';
import { logger } from '@/lib/observability/structured-log';

export type SilenceTopic = { course: string | null; previouslyOffered: boolean; previousInvitation?: string; rewrite?: boolean };
type Offer = {
  decision_id: string; source_delivery_id: string; lease_token: string; workspace_id: string;
  conversation_id: string; contact_id: string; destination: string; contact_phone: string | null; call_offer_count: number;
  route_snapshot: { owner: 'legacy' } | { owner: 'meta' | 'botpress'; revision: number };
  course: string | null; body: string | null; prior_parts: string[]; waba_id: string | null; submitted_at: Date;
};
type Scope = { workspaceSlug: string; phoneId: string };

export async function claimSilenceOffers(db: DbClient, scope: Scope) {
  // A configured pilot never picks up historical Botpress work, even if its selector is invalid.
  const pilot = loadWhatsAppPilotScope();
  const restricted = process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true'
    || process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON !== undefined;
  const direct = process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true' && pilot
    && pilot.phoneNumberId === scope.phoneId && pilot.wabaId === process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim()
    && pilot.phoneNumberId === process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim()
    && pilot.allowedEffects.includes('message') && pilot.allowedEffects.includes('followup');
  if (restricted && !direct) return [];
  return db<Offer[]>`
    WITH due AS (
      SELECT v.* FROM agent_a_silence_due v
      LEFT JOIN agent_a_silence_offers f USING (decision_id)
      WHERE v.call_offer_count < ${PROACTIVE_CALL_OFFER_LIMIT_V1}
        AND NOT EXISTS (SELECT 1 FROM conversation_sales_context_states_v1 s
        WHERE s.conversation_id=v.conversation_id AND s.silence_offer_reservation IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM contact_support_holds h WHERE h.contact_id=v.contact_id AND h.status='open')
        AND v.slug=${scope.workspaceSlug} AND v.bot_phone_number_id=${scope.phoneId}
        AND ((v.waba_id IS NULL AND NOT ${restricted})
          OR (v.workspace_id=${pilot?.workspaceId ?? null}::uuid AND v.waba_id=${pilot?.wabaId ?? null}
            AND v.destination ~ '^[1-9][0-9]{7,14}$'
            AND (${!!pilot && 'mode' in pilot} OR v.destination=${pilot && 'participantPhoneE164' in pilot ? pilot.participantPhoneE164.slice(1) : null})))
        AND (f.decision_id IS NULL OR (f.lease_until<=now() AND f.delivery_id IS NULL AND f.stopped_at IS NULL
          AND f.source_delivery_id=v.source_delivery_id AND f.route_snapshot=v.route_snapshot))
      ORDER BY v.submitted_at,v.decision_id LIMIT 12
    ), claimed AS (
      INSERT INTO agent_a_silence_offers AS f (decision_id,workspace_id,contact_id,conversation_id,source_delivery_id,route_snapshot)
      SELECT decision_id,workspace_id,contact_id,conversation_id,source_delivery_id,route_snapshot FROM due
      ON CONFLICT (decision_id) DO UPDATE SET lease_token=gen_random_uuid(),lease_until=now()+interval '75 seconds'
      WHERE f.delivery_id IS NULL AND f.stopped_at IS NULL AND f.lease_until<=now()
        AND f.source_delivery_id=excluded.source_delivery_id AND f.route_snapshot=excluded.route_snapshot
      RETURNING *
    )
    SELECT claimed.*,due.destination,due.course,due.call_offer_count,due.waba_id,due.submitted_at,
      (SELECT c.phone FROM contacts c WHERE c.id=claimed.contact_id) AS contact_phone,
      ARRAY(
        SELECT m.content FROM messages m
        JOIN outbound_deliveries d ON d.message_id=m.id AND d.state IN ('submitted','delivered')
        LEFT JOIN agent_decisions a ON a.turn_id=m.in_reply_to
        LEFT JOIN agent_a_silence_offers previous ON previous.delivery_id=d.id
        WHERE m.conversation_id=claimed.conversation_id AND m.contact_id=claimed.contact_id
          AND m.direction='outbound' AND d.channel='whatsapp' AND d.provider IN ('botpress','whatsapp_cloud')
          AND (a.response_type='call_offer' OR previous.offered_at IS NOT NULL)
        ORDER BY d.submitted_at DESC NULLS LAST, m.part_index DESC LIMIT 6
      ) AS prior_parts
    FROM claimed JOIN due USING(decision_id)
  `;
}

export async function stillSilent(db: DbClient, scope: Scope, row: Offer): Promise<boolean> {
  if (row.route_snapshot.owner === 'meta' && !await isPilotConversationAllowed(db, {
    workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id,
  }, row.destination, 'followup')) return false;
  const rows = await db`
    SELECT 1 FROM agent_a_silence_offers f JOIN agent_a_silence_due v USING(decision_id,source_delivery_id,route_snapshot)
    WHERE f.decision_id=${row.decision_id} AND f.lease_token=${row.lease_token} AND f.lease_until>now()
      AND f.delivery_id IS NULL AND f.stopped_at IS NULL AND v.destination=${row.destination}
      AND v.slug=${scope.workspaceSlug} AND v.bot_phone_number_id=${scope.phoneId}
      AND v.workspace_id=f.workspace_id AND v.contact_id=f.contact_id AND v.conversation_id=f.conversation_id
      AND v.call_offer_count=${row.call_offer_count}
      AND NOT EXISTS (SELECT 1 FROM contact_support_holds h WHERE h.contact_id=f.contact_id AND h.status='open')
  `;
  return rows.length === 1;
}

export async function reserveSlot(db: DbClient, scope: Scope, row: Offer) {
  const reserved = await db`
    UPDATE conversation_sales_context_states_v1 s
    SET silence_offer_reservation=f.decision_id, silence_offer_until='infinity'::timestamptz
    FROM agent_a_silence_offers f JOIN agent_a_silence_due v USING(decision_id,source_delivery_id,route_snapshot)
    WHERE f.decision_id=${row.decision_id} AND f.lease_token=${row.lease_token}
      AND f.lease_until>now()+interval '10 seconds' AND f.delivery_id IS NULL AND f.stopped_at IS NULL
      AND v.slug=${scope.workspaceSlug} AND v.bot_phone_number_id=${scope.phoneId} AND v.destination=${row.destination}
      AND s.workspace_id=f.workspace_id AND s.conversation_id=f.conversation_id AND s.contact_id=f.contact_id
      AND s.call_offer_count=${row.call_offer_count} AND s.call_preference='unknown'
      AND s.call_offer_status IN ('not_offered','offered') AND s.payment_reported_at IS NULL
      AND (s.silence_offer_until IS NULL OR s.silence_offer_until<=now())
    RETURNING s.conversation_id`;
  return reserved.length === 1 && await stillSilent(db, scope, row);
}

// Compare the invitation itself, ignoring accents, punctuation and emoji.
function repeatsInvitation(text: string, previous: string): boolean {
  const words = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  const a = words(text);
  const b = words(previous);
  if (!a.length || !b.length) return false;
  if (a.join(' ').includes(b.join(' ')) || b.join(' ').includes(a.join(' '))) return true;
  const left = new Set(a);
  const right = new Set(b);
  const shared = [...left].filter(word => right.has(word)).length;
  return 2 * shared / (left.size + right.size) >= 0.8;
}

async function variedInvitation(row: Offer, compose: (topic: SilenceTopic) => Promise<string>) {
  const previousInvitation = row.prior_parts.flatMap(part => part.split(/(?<=[.!?])\s+|\n+/u).reverse())
    .find(part => solicitsACall(part, true));
  const topic = { course: row.course, previouslyOffered: row.call_offer_count > 0 || !!previousInvitation,
    previousInvitation: previousInvitation?.replace(/https?:\/\/\S+|\S+@\S+|\+?[\d .()-]{6,}/gu, '…').slice(0, 300) };
  for (const rewrite of [false, true]) {
    const text = (row.body ?? await compose({ ...topic, rewrite })).trim();
    const authorizedEgress = buildAuthorizedEgress({ content: text, authorized_urls: [], protected_facts: [] });
    if (text.length <= 260 && solicitsACall(text, true) && !confirmsACall(text)
      && text.endsWith('?') && text.split('?').length === 2 && !/https?:|www\.|@|\d|\$/iu.test(text)
      && (!previousInvitation || !repeatsInvitation(text, previousInvitation))
      && verifyAuthorizedEgress({ content: text, manifest: authorizedEgress }).ok) {
      return { text, authorizedEgress };
    }
    // Never change a previously reserved delivery's content on a retry.
    if (row.body) break;
  }
  throw new Error('INVALID_SILENCE_INVITATION');
}

/** Ends (or, with `retry`, only unreserves) an offer. Idempotent: every statement is guarded by the lease token. */
export async function stopSilenceOffer(db: DbClient, row: Pick<Offer, 'decision_id' | 'lease_token'>, holdSlot = false, retry = false) {
  if (!retry) await db`UPDATE agent_a_silence_offers SET stopped_at=now()
    WHERE decision_id=${row.decision_id} AND lease_token=${row.lease_token} AND delivery_id IS NULL`;
  if (!holdSlot) await db`UPDATE conversation_sales_context_states_v1 s
    SET silence_offer_reservation=NULL,silence_offer_until=NULL
    FROM agent_a_silence_offers f WHERE f.decision_id=${row.decision_id} AND f.lease_token=${row.lease_token}
      AND s.conversation_id=f.conversation_id AND s.silence_offer_reservation=f.decision_id AND (f.stopped_at IS NOT NULL OR ${retry})`;
}

export const silenceOfferLaneEnabled = () => laneOn('SILENCE_OFFER');
export const SILENCE_OFFER_WINDOW_MS = 30 * 60_000;
/** The retryable provider answers that mean "nothing was sent, try again later". */
export const SILENCE_RETRY_REASON = /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING)$/u;
export const SILENCE_AMBIGUOUS_REASON = /AMBIGUOUS|TIMEOUT|UNREADABLE|MESSAGE_ID_MISSING|IN_PROGRESS/u;

/**
 * Hands a composed offer to the per-chat system lane instead of sending it here. "Queued" is the ledger's infinite
 * lease: the cron cannot re-claim it and the settler closes it. The guarded CAS runs first and the job is enqueued in
 * the SAME transaction only if it won, so a stopped or re-leased offer never gets a job. Returns whether it queued.
 */
export async function queueSilenceOffer(db: DbClient, scope: Scope, row: Offer, text: string, authorizedEgress: unknown,
  composedAfter: Date = new Date()): Promise<boolean> {
  const payload = { workspaceSlug: scope.workspaceSlug, phoneId: scope.phoneId, decisionId: row.decision_id, leaseToken: row.lease_token,
    workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id, destination: row.destination,
    callOfferCount: row.call_offer_count, routeSnapshot: row.route_snapshot, text, authorizedEgress };
  const notAfter = new Date(new Date(row.submitted_at).getTime() + SILENCE_OFFER_WINDOW_MS).toISOString();
  const queue = async (tx: DbClient) => {
    const won = await tx`UPDATE agent_a_silence_offers SET lease_until='infinity'::timestamptz
      WHERE decision_id=${row.decision_id} AND lease_token=${row.lease_token} AND lease_until>now()
        AND delivery_id IS NULL AND stopped_at IS NULL AND body IS NOT NULL RETURNING decision_id`;
    if (!won.length) return false;
    await tx`SELECT studyx_private.whatsapp_system_enqueue(${row.workspace_id}::uuid,${row.waba_id},${scope.phoneId},${row.contact_id}::uuid,
      'silence_offer',${row.decision_id}::uuid,${'silence-call:' + row.decision_id},${JSON.stringify(payload)}::text::jsonb,
      ${JSON.stringify(row.route_snapshot)}::text::jsonb,${composedAfter.toISOString()}::timestamptz,'contact_hours',NULL,${notAfter}::timestamptz)`;
    return true;
  };
  return 'begin' in db ? await (db as postgres.Sql).begin(tx => queue(tx as unknown as DbClient)) as boolean : queue(db);
}

export async function sendSilenceOffers(db: DbClient, scope: Scope, deps: {
  compose(topic: SilenceTopic): Promise<string>;
  sender(destination: string, beforeSend: () => Promise<boolean>): ManagedOutboundSender;
  now?: () => Date;
}) {
  const due = await claimSilenceOffers(db, scope);
  const [workspace] = due.length
    ? await db<{ timezone: string }[]>`SELECT timezone FROM workspaces WHERE slug=${scope.workspaceSlug}`
    : [];
  const counts: { sent: number; stopped: number; deferred: number; queued?: number } = { sent: 0, stopped: 0, deferred: 0 };
  await Promise.all(due.map(async row => {
    const stop = async (holdSlot = false, retry = false) => {
      await stopSilenceOffer(db, row, holdSlot, retry);
      if (retry) counts.deferred++;
      else counts.stopped++;
    };
    // The view only offers a 15-30 minute window, so an offer cannot wait for 09:00: skip it.
    // The lease is left to expire; nothing is reserved or marked stopped.
    if (!quietHoursDecisionV1({
      // The destination is a Botpress conversation id on inherited threads, never a phone there.
      phoneE164: row.contact_phone, workspaceTimezone: workspace?.timezone ?? 'America/Argentina/Buenos_Aires',
      now: (deps.now ?? (() => new Date()))(),
    }).allowed) { counts.deferred++; return; }
    try {
      // Taken before composing: anything the contact writes while the offer is being composed makes it stale.
      // Wall clock, not deps.now (which only drives the quiet-hours rule): it is compared with the contact's real messages.
      const composedAfter = new Date();
      const { text, authorizedEgress } = await variedInvitation(row, deps.compose);
      if (!await stillSilent(db, scope, row)) return stop();
      const saved = await db`UPDATE agent_a_silence_offers SET body=${text}
        WHERE decision_id=${row.decision_id} AND lease_token=${row.lease_token} AND lease_until>now()
          AND delivery_id IS NULL AND stopped_at IS NULL RETURNING decision_id`;
      if (!saved.length) return;
      if (silenceOfferLaneEnabled() && row.route_snapshot.owner === 'meta' && row.waba_id) {
        if (await queueSilenceOffer(db, scope, row, text, authorizedEgress, composedAfter)) counts.queued = (counts.queued ?? 0) + 1;
        return;
      }
      const result = await deps.sender(row.destination, () => reserveSlot(db, scope, row))({
        workspaceId: row.workspace_id, contactId: row.contact_id, conversationId: row.conversation_id,
        idempotencyKey: 'silence-call:' + row.decision_id, text, authorizedEgress,
        ...(row.route_snapshot.owner === 'legacy' ? {} : { expectedWhatsAppRoute: row.route_snapshot }),
        preferredChannel: 'whatsapp', purpose: 'conversational',
      });
      if (result.outcome === 'sent' && result.channel === 'whatsapp' && result.deliveryId) counts.sent++;
      else if (result.outcome === 'retryable' && SILENCE_RETRY_REASON.test(result.reason ?? '')) await stop(false, true);
      // Timeout or lost acknowledgement: never reopen the budget or infer consent.
      else if (result.outcome === 'retryable' && SILENCE_AMBIGUOUS_REASON.test(result.reason ?? '')) await stop(true);
      else await stop();
    } catch {
      // Preserve the lease and the same managed delivery key across failures.
      logger.warn({ event: 'conversation.silence_offer.deferred', decision_id: row.decision_id });
      counts.deferred++;
    }
  }));
  return counts;
}
