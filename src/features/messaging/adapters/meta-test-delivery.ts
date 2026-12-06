import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { isExplicitOptOut } from '@/lib/heuristics/opt-out';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { withSerializableTransaction as transaction } from '@/lib/db/transaction';
import type { DbClient } from '@/lib/db/types';
import { authorizeDeliveryContinuation } from '@/lib/services/delivery-continuation.service';
import { evaluateSendEligibility } from '../domain/eligibility';
import { requireLocalWhatsAppPreviewDatabase, WHATSAPP_PREVIEW_DATABASE_NAME } from '../domain/whatsapp-preview-input';
import { ConfirmedChannelError, type MessageChannel } from '../ports/message-channel';
import { PostgresChannelIdentityStore } from './postgres-channel-identity-store';

interface MetaTestScope { workspaceId: string; businessAccountId: string; phoneNumberId: string }
interface MetaTestPart extends MetaTestScope {
  part: { id: string; text: string; attempt: number };
  phone: string;
  traceId: string;
}
type Outcome = 'held' | 'uncertain' | 'retry_pending' | 'accepted' | 'sent' | 'failed' | 'delivered' | 'read';
export type MetaTestSendResult = { outcome: Outcome; reason?: string; retryAfterSeconds?: number };

function configured(scope: MetaTestScope): boolean {
  requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
  return /^[0-9]{1,32}$/u.test(scope.businessAccountId) && /^[0-9]{1,32}$/u.test(scope.phoneNumberId)
    && process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() === scope.businessAccountId
    && process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() === scope.phoneNumberId;
}

function recipientAllowed(phone: string) {
  return /^\+[1-9][0-9]{7,14}$/u.test(phone) && !phone.startsWith('+999')
    && (process.env.STUDYX_META_TEST_RECIPIENTS ?? '').split(',').some(entry => entry.trim() === phone);
}

async function previous(db: DbClient, i: MetaTestPart): Promise<MetaTestSendResult | undefined> {
  const [r] = await db<Array<{ outcome: Outcome; error_code: string | null; delay: number | null }>>`
    SELECT CASE WHEN read_at IS NOT NULL THEN 'read' WHEN delivered_at IS NOT NULL THEN 'delivered'
      WHEN failed_at IS NOT NULL THEN 'failed' WHEN sent_at IS NOT NULL THEN 'sent'
      WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN retry_available_at IS NOT NULL THEN 'retry_pending'
      ELSE 'uncertain' END AS outcome, error_code,
      CASE WHEN retry_available_at IS NOT NULL THEN greatest(0,ceil(extract(epoch FROM retry_available_at-clock_timestamp())))::int END AS delay
    FROM studyx_private.meta_test_deliveries l
    JOIN messages m ON m.id=l.outbound_id AND m.content=${i.part.text}
    JOIN workspaces w ON w.id=l.workspace_id AND w.slug=${loadBusinessWorkspaceConfig().workspaceSlug}
      AND w.status='active' AND w.environment IN ('sandbox','staging')
    WHERE current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME} AND outbound_id = ${i.part.id}::uuid AND workspace_id = ${i.workspaceId}::uuid
      AND business_account_id = ${i.businessAccountId} AND phone_number_id = ${i.phoneNumberId}
      AND trace_id = ${i.traceId}::uuid AND attempt = ${i.part.attempt} AND destination = ${i.phone}`;
  return r && { outcome: r.outcome, ...(r.delay !== null ? { retryAfterSeconds: r.delay } : {}), ...(r.error_code && ['failed', 'uncertain', 'retry_pending'].includes(r.outcome) ? { reason: r.error_code } : {}) };
}

async function scopeCheck(db: DbClient, i: MetaTestPart): Promise<string | null> {
  const integration = `${i.businessAccountId}:${i.phoneNumberId}`;
  // The receipt, thread, committed part, destination, outbox and active tenant must agree.
  // A newer signed capture can precede canonical ingestion; hold during that gap as well.
  const [r] = await db<Array<{ contact_id: string; manifest: unknown; window_open: boolean; recent_capture: boolean; fresh: boolean; ack_text: string | null }>>`
    SELECT c.id AS contact_id, msg.metadata->'authorized_egress' AS manifest,
      perm.reply_window_expires_at > clock_timestamp() AS window_open,
      cap.occurred_at > clock_timestamp() - interval '24 hours' AND cap.occurred_at <= clock_timestamp() AS recent_capture,
      CASE WHEN od.purpose='consent_confirmation' AND ad.intent='opt_out' AND ad.response_type='opt_out_ack'
        AND ad.reason_code='EXPLICIT_OPT_OUT_ACK' AND ad.response=msg.content AND part.part_index=0
        AND perm.consent_status='revoked' THEN (
          SELECT ack.content FROM consent_events ce
          JOIN messages ack ON ack.source_event_id=ce.source_event_id AND ack.contact_id=c.id
            AND ack.direction='inbound' AND ack.conversation_id=conv.id AND ack.batch_id=origin.batch_id
            AND ack.metadata @> '{"opt_out_ack_eligible":true}'::jsonb
          JOIN channel_events ae ON ae.id=ack.source_event_id AND ae.provider=t.provider AND ae.integration_id=t.integration_id
            AND ae.channel_thread_id=t.id AND ae.contact_id=c.id AND ae.direction='inbound'
          JOIN studyx_private.whatsapp_webhook_inbox ac ON ac.kind='message' AND ac.preview_batch_id=origin.batch_id
            AND ac.workspace_id=w.id AND ac.business_account_id=cap.business_account_id AND ac.phone_number_id=cap.phone_number_id
            AND ac.message_id=ae.external_message_id AND ac.payload#>>'{message,from}'=substr(c.phone,2)
            AND ac.occurred_at > clock_timestamp()-interval '24 hours' AND ac.occurred_at <= clock_timestamp()
          WHERE ce.id=perm.evidence_event_id AND ce.contact_id=c.id AND ce.channel='whatsapp'
            AND ce.consent_status='revoked' AND ce.source='inbound_explicit_opt_out'
        ) END AS ack_text,
      NOT EXISTS (
        SELECT 1 FROM studyx_private.whatsapp_webhook_inbox newer
        WHERE newer.kind='message' AND newer.workspace_id=cap.workspace_id AND newer.business_account_id=cap.business_account_id
          AND newer.phone_number_id=cap.phone_number_id AND newer.payload#>>'{message,from}'=substr(c.phone,2)
          AND newer.preview_batch_id IS DISTINCT FROM origin.batch_id
          AND (newer.occurred_at,newer.received_at) > (cap.occurred_at,cap.received_at)
      ) AS fresh
    FROM outbound_deliveries od
    JOIN messages msg ON msg.id=od.message_id AND msg.direction='outbound' AND msg.content=${i.part.text}
      AND NOT (msg.metadata ? 'course_program')
    JOIN agent_decision_outbound_parts part ON part.message_id=msg.id
    JOIN agent_decisions ad ON ad.id=part.decision_id AND ad.trace_id=${i.traceId}::uuid AND ad.business_action IS NULL
    JOIN messages origin ON origin.id=ad.turn_id AND origin.conversation_id=od.conversation_id
      AND origin.direction='inbound' AND msg.in_reply_to=origin.id
    JOIN outbox_events oe ON oe.delivery_id=od.id AND oe.payload->'authorized_egress'=msg.metadata->'authorized_egress'
    JOIN conversations conv ON conv.id=od.conversation_id AND conv.channel='whatsapp' AND conv.status='open'
    JOIN contacts c ON c.id=od.contact_id AND c.id=conv.contact_id AND c.phone=od.destination AND c.phone=${i.phone}
    JOIN workspace_contacts member ON member.contact_id=c.id AND member.workspace_id=${i.workspaceId}::uuid
      AND member.lifecycle_status='active'
    JOIN workspaces w ON w.id=member.workspace_id AND w.environment IN ('sandbox','staging') AND w.status='active'
      AND w.slug=${loadBusinessWorkspaceConfig().workspaceSlug}
    JOIN channel_threads t ON t.id=conv.channel_thread_id AND t.contact_id=c.id AND t.channel='whatsapp'
      AND t.provider=od.provider AND t.integration_id=od.integration_id AND t.unusable_at IS NULL
      AND t.external_conversation_id=${integration} || ':' || c.phone AND t.metadata->>'workspace_id'=w.id::text
      AND t.metadata->>'business_account_id'=${i.businessAccountId} AND t.metadata->>'bot_phone_number_id'=${i.phoneNumberId}
      AND t.metadata->>'external_user_id'=c.phone
    JOIN channel_events e ON e.id=origin.source_event_id AND e.provider=t.provider AND e.integration_id=t.integration_id
      AND e.channel_thread_id=t.id AND e.contact_id=c.id AND e.direction='inbound'
    JOIN studyx_private.whatsapp_webhook_inbox cap ON cap.workspace_id=w.id AND cap.kind='message'
      AND cap.business_account_id=${i.businessAccountId} AND cap.phone_number_id=${i.phoneNumberId}
      AND cap.message_id=e.external_message_id AND cap.preview_batch_id=origin.batch_id
      AND cap.payload#>>'{message,from}'=substr(c.phone,2)
    JOIN contact_channel_permissions perm ON perm.contact_id=c.id AND perm.channel='whatsapp'
    WHERE od.message_id=${i.part.id}::uuid AND od.attempt_count=${i.part.attempt} AND od.channel='whatsapp'
      AND od.provider='whatsapp_cloud' AND od.integration_id=${integration}
      AND current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME}
    FOR UPDATE OF od,conv,c`;
  if (!r) return 'META_TEST_SCOPE_MISMATCH';
  const firstOptOutAck = r.ack_text !== null && isExplicitOptOut(r.ack_text);
  if (!r.recent_capture || (!firstOptOutAck && !r.window_open)) return 'WHATSAPP_WINDOW_CLOSED';
  if (!r.fresh) return 'NEWER_INBOUND';
  const facts = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(i.workspaceId, r.contact_id);
  if (!facts) return 'CONTACT_UNAVAILABLE';
  // Revocation itself is not a ban on its single, committed acknowledgement. All other-channel
  // revocations, sandbox locks and contact blocks still apply, even for this acknowledgement.
  const eligibility = evaluateSendEligibility(firstOptOutAck
    ? { ...facts, consentByChannel: { ...facts.consentByChannel, whatsapp: 'unknown' } } : facts);
  if (!eligibility.allowed) return eligibility.reason ?? 'CONTACT_UNAVAILABLE';
  const verification = verifyAuthorizedEgress({ content: i.part.text, manifest: r.manifest });
  if (!verification.ok) return `EGRESS_${verification.reason}`;
  // The pilot supports ordinary text only. Payment links and other actions stay on their
  // existing paths, even if a different trusted committer authorized such a message.
  return (r.manifest as { authorized_urls: unknown[] }).authorized_urls.length ? 'META_TEST_EXTERNAL_LINK' : null;
}

async function check(db: DbClient, input: MetaTestPart): Promise<MetaTestSendResult | undefined> {
  const prior = await previous(db, input);
  if (prior && !(prior.outcome === 'retry_pending' && prior.retryAfterSeconds === 0)) return prior;
  const reason = await scopeCheck(db, input);
  if (reason) return { outcome: 'held', reason };
}

export async function sendMetaTestPart(input: MetaTestPart, channel: MessageChannel): Promise<MetaTestSendResult> {
  const i = input;
  if (!configured(i) || !recipientAllowed(i.phone) || channel.provider !== 'whatsapp_cloud' || channel.channel !== 'whatsapp'
    || channel.integrationId !== `${i.businessAccountId}:${i.phoneNumberId}` || !i.part.text.trim()
    || i.part.text.length > channel.maxTextLength || !Number.isSafeInteger(i.part.attempt) || i.part.attempt < 1)
    return { outcome: 'held', reason: 'META_TEST_CONFIGURATION_MISMATCH' };

  const initial = await transaction(db => check(db, i));
  if (initial) {
    if (['accepted','sent','delivered','read'].includes(initial.outcome)) {
      await reconcileMetaTestStatuses(i.workspaceId, i.businessAccountId, i.phoneNumberId);
      return (await transaction(db => previous(db, i)))!;
    }
    return initial;
  }
  const fenced = await authorizeDeliveryContinuation({ outbound_id: i.part.id, delivery_attempt: i.part.attempt,
    trace_id: i.traceId, workspaceSlug: loadBusinessWorkspaceConfig().workspaceSlug });
  if (fenced.outcome !== 'authorized') {
    const prior = await transaction(db => previous(db, i));
    if (prior?.outcome === 'retry_pending') return { outcome: fenced.reason === 'SEND_ALREADY_STARTED' ? 'uncertain' : 'held',
      reason: fenced.reason ?? fenced.outcome };
    return prior ?? { outcome: fenced.reason === 'SEND_ALREADY_STARTED' ? 'uncertain' : 'held',
      reason: fenced.reason ?? fenced.outcome };
  }
  const reserved = await transaction(async db => {
    const denied = await check(db, i);
    if (denied) return denied;
    const rows = await db`INSERT INTO studyx_private.meta_test_deliveries AS ledger (
      outbound_id,attempt,trace_id,workspace_id,business_account_id,phone_number_id,destination)
      SELECT od.message_id,od.attempt_count,${i.traceId}::uuid,${i.workspaceId}::uuid,${i.businessAccountId},${i.phoneNumberId},od.destination
      FROM outbound_deliveries od WHERE od.message_id=${i.part.id}::uuid AND od.attempt_count=${i.part.attempt}
        AND od.state='leased' AND od.physical_send_state='started' AND od.provider_message_id IS NULL
      ON CONFLICT (outbound_id) DO UPDATE SET request_count=ledger.request_count+1, retry_available_at=NULL, error_code=NULL
      WHERE ledger.retry_available_at <= clock_timestamp() AND ledger.request_count<3 AND ledger.accepted_at IS NULL
        AND ledger.failed_at IS NULL AND ledger.trace_id=excluded.trace_id AND ledger.attempt=excluded.attempt
        AND ledger.workspace_id=excluded.workspace_id AND ledger.business_account_id=excluded.business_account_id
        AND ledger.phone_number_id=excluded.phone_number_id AND ledger.destination=excluded.destination
      RETURNING outbound_id`;
    if (!rows.length) return { outcome: 'uncertain', reason: 'META_TEST_RESERVATION_UNAVAILABLE' } as const;
  });
  if (reserved) return reserved;
  // Never put an HTTP call inside a transaction that retries. A crash after the fence leaves an
  // uncertain send forever unless real provider evidence is recovered. There is no blind resend.
  let wamid: string;
  try {
    const response = await channel.sendText({ text: i.part.text, destination: i.phone, correlationId: i.part.id });
    wamid = response.providerMessageId;
    if (!/^wamid\.[!-~]{1,506}$/u.test(wamid)) throw new Error('META_INVALID_ACCEPTANCE');
  } catch (error) {
    // A generic HTTP 5xx/408 may originate at an intermediary after submission. Only an
    // explicit provider refusal permits another physical call (never a network timeout or unreadable 200).
    const confirmed = error instanceof ConfirmedChannelError && !/^WHATSAPP_(?:5[0-9]{2}|408|131000)$/u.test(error.code);
    const reason = confirmed ? error.code : 'META_TEST_SEND_UNCERTAIN';
    return transaction(async db => {
      if (confirmed && error.kind === 'transient' && /^WHATSAPP_(?:429|4|80007|130429|131056|131048)$/u.test(reason)) {
        const [retry] = await db<Array<{ delay: number }>>`UPDATE studyx_private.meta_test_deliveries l
          SET error_code=${reason},retry_available_at=clock_timestamp()+greatest(${error.retryAfterSeconds ?? 0}::int,
            CASE WHEN request_count=1 THEN 5 ELSE 30 END)*interval '1 second'
          FROM outbound_deliveries od WHERE od.message_id=l.outbound_id AND l.outbound_id=${i.part.id}::uuid
            AND l.accepted_at IS NULL AND l.failed_at IS NULL AND l.retry_available_at IS NULL AND l.request_count<3
            AND od.state='leased' AND od.attempt_count=l.attempt AND od.physical_send_state='started' AND od.provider_message_id IS NULL
          RETURNING greatest(1,ceil(extract(epoch FROM retry_available_at-clock_timestamp())))::int AS delay`;
        if (retry) {
          // Reopen the shared continuation fence only after a proven refusal, atomically with the
          // private retry deadline. The next worker must reacquire it and revalidate the part.
          await db`UPDATE outbound_deliveries SET physical_send_state='reserved',last_error_code=${reason}
            WHERE message_id=${i.part.id}::uuid AND attempt_count=${i.part.attempt} AND state='leased'`;
          return { outcome: 'retry_pending' as const, reason, retryAfterSeconds: retry.delay };
        }
      }
      await db`UPDATE studyx_private.meta_test_deliveries SET error_code=${reason},
        failed_at=CASE WHEN ${confirmed} THEN now() ELSE NULL END WHERE outbound_id=${i.part.id}::uuid AND accepted_at IS NULL`;
      await db`UPDATE outbound_deliveries SET
        state=CASE WHEN ${confirmed} THEN 'dead_letter' ELSE state END, last_error_code=${reason},
        lease_until=NULL, leased_by=NULL, reconciliation_state=${confirmed ? 'abandoned' : 'ambiguous_paused'},
        reconciliation_reason=${reason}, reconciled_at=now()
        WHERE message_id=${i.part.id}::uuid AND attempt_count=${i.part.attempt} AND state='leased'`;
      if (confirmed) await db`UPDATE outbox_events oe SET state='dead_letter', lease_until=NULL,leased_by=NULL,last_error_code=${reason}
        FROM outbound_deliveries od WHERE oe.delivery_id=od.id AND od.message_id=${i.part.id}::uuid AND oe.state='leased'`;
      return { outcome: confirmed ? 'failed' as const : 'uncertain' as const, reason };
    });
  }
  await transaction(async db => {
    await db`UPDATE studyx_private.meta_test_deliveries SET provider_message_id=${wamid}, accepted_at=clock_timestamp()
      WHERE outbound_id=${i.part.id}::uuid AND accepted_at IS NULL`;
  });
  await reconcileMetaTestStatuses(i.workspaceId, i.businessAccountId, i.phoneNumberId);
  return (await transaction(db => previous(db, i)))!;
}

/** A signed "sent" webhook still does not confirm delivery. Persist independent evidence so late,
 * duplicate or contradictory events do not erase read/delivered evidence. This also repairs the
 * canonical history if the worker exited after recording the HTTP acceptance. No provider calls. */
export async function reconcileMetaTestStatuses(workspaceId: string, businessAccountId: string, phoneNumberId: string) {
  if (!configured({ workspaceId, businessAccountId, phoneNumberId })) throw new Error('META_TEST_ACCOUNT_MISMATCH');
  return transaction(async db => {
    const slug = loadBusinessWorkspaceConfig().workspaceSlug;
    const rows = await db<Array<{ outbound_id: string; wamid: string; accepted_at: Date; delivered_at: Date | null;
      read_at: Date | null; failed_at: Date | null; attempt: number }>>`
      WITH evidence AS (
        SELECT l.outbound_id,
          min(i.occurred_at) FILTER (WHERE i.status='sent') AS sent_at,
          min(i.occurred_at) FILTER (WHERE i.status='failed') AS failed_at,
          min(i.occurred_at) FILTER (WHERE i.status='delivered') AS delivered_at,
          min(i.occurred_at) FILTER (WHERE i.status='read') AS read_at
        FROM studyx_private.meta_test_deliveries l
        JOIN workspaces w ON w.id=l.workspace_id AND w.status='active' AND w.environment IN ('sandbox','staging') AND w.slug=${slug}
        LEFT JOIN studyx_private.whatsapp_webhook_inbox i ON i.kind='status'
          AND i.workspace_id=l.workspace_id AND i.business_account_id=l.business_account_id AND i.phone_number_id=l.phone_number_id
          AND i.message_id=l.provider_message_id AND (i.payload->>'recipient_id' IS NULL OR i.payload->>'recipient_id'=substr(l.destination,2))
          AND i.occurred_at BETWEEN l.started_at-interval '5 minutes' AND clock_timestamp()+interval '5 minutes'
        WHERE l.workspace_id=${workspaceId}::uuid AND l.business_account_id=${businessAccountId} AND l.phone_number_id=${phoneNumberId}
          AND l.accepted_at IS NOT NULL AND current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME}
        GROUP BY l.outbound_id
      ) UPDATE studyx_private.meta_test_deliveries l SET sent_at=least(l.sent_at,e.sent_at),failed_at=least(l.failed_at,e.failed_at),
        delivered_at=least(l.delivered_at,e.delivered_at), read_at=least(l.read_at,e.read_at)
        FROM evidence e, outbound_deliveries od WHERE l.outbound_id=e.outbound_id AND od.message_id=l.outbound_id
          AND (
            (l.sent_at,l.failed_at,l.delivered_at,l.read_at) IS DISTINCT FROM
              (least(l.sent_at,e.sent_at),least(l.failed_at,e.failed_at),least(l.delivered_at,e.delivered_at),least(l.read_at,e.read_at))
            OR od.state='leased'
            OR (od.state='submitted' AND (coalesce(l.delivered_at,l.read_at) IS NOT NULL
              OR (l.failed_at IS NOT NULL AND od.last_error_code IS DISTINCT FROM 'META_WEBHOOK_FAILED')))
          )
        RETURNING l.outbound_id,l.provider_message_id AS wamid,l.accepted_at,l.attempt,l.failed_at,l.delivered_at,l.read_at`;
    for (const r of rows) {
      await db`UPDATE outbound_deliveries SET state='submitted', provider_message_id=${r.wamid}, submitted_at=${r.accepted_at},
        lease_until=NULL, leased_by=NULL,last_error_code=NULL, reconciliation_state=NULL, reconciliation_reason=NULL,reconciled_at=NULL
        WHERE message_id=${r.outbound_id}::uuid AND attempt_count=${r.attempt} AND state='leased' AND provider_message_id IS NULL`;
      await db`UPDATE outbox_events oe SET state='published',published_at=${r.accepted_at}, lease_until=NULL, leased_by=NULL
        FROM outbound_deliveries od WHERE oe.delivery_id=od.id AND od.message_id=${r.outbound_id}::uuid AND oe.state='leased'
          AND od.provider_message_id=${r.wamid} AND od.attempt_count=${r.attempt}`;
      const deliveryAt = r.delivered_at ?? r.read_at;
      if (deliveryAt) {
        await db`UPDATE outbound_deliveries SET state='delivered', delivered_at=greatest(submitted_at,least(${deliveryAt},now())),
          last_error_code=NULL WHERE message_id=${r.outbound_id}::uuid AND attempt_count=${r.attempt}
            AND provider_message_id=${r.wamid} AND state='submitted'`;
      } else if (r.failed_at) {
        // The submission really happened. Retain it, with the asynchronous failure, so a late
        // delivered/read receipt can still advance it. No outbox job is rearmed.
        await db`UPDATE outbound_deliveries SET last_error_code='META_WEBHOOK_FAILED' WHERE message_id=${r.outbound_id}::uuid
          AND provider_message_id=${r.wamid} AND state='submitted' AND last_error_code IS DISTINCT FROM 'META_WEBHOOK_FAILED'`;
      }
    }
    return rows.length;
  });
}

/** Optional decoration of a claimed reply, called without awaiting it before model generation.
 * Meta pairs the typing indicator with marking the inbound message read. It never acknowledges
 * an outbound delivery, changes consent, retries, or blocks the conversational response. */
export async function signalMetaTestTyping(batchId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
    const business = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() ?? '';
    const number = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() ?? '';
    const token = process.env.WHATSAPP_CLOUD_ACCESS_TOKEN?.trim();
    const version = process.env.WHATSAPP_CLOUD_GRAPH_API_VERSION?.trim() ?? '';
    if (!token || !/^v[1-9][0-9]?\.[0-9]{1,2}$/u.test(version) || !/^[0-9]{1,32}$/u.test(business)
      || !/^[0-9]{1,32}$/u.test(number)) return;
    const receipt = await transaction(async db => {
      const [r] = await db<Array<{ id: string; phone: string; workspace_id: string; contact_id: string }>>`
        SELECT i.message_id AS id, c.phone, c.id AS contact_id, i.workspace_id
        FROM inbound_batches b
        JOIN conversations conv ON conv.id=b.conversation_id AND conv.channel='whatsapp' AND conv.status='open'
        JOIN contacts c ON c.id=conv.contact_id AND c.id=b.contact_id
        JOIN channel_threads t ON t.id=conv.channel_thread_id AND t.contact_id=c.id AND t.provider='whatsapp_cloud'
          AND t.integration_id=${business+':'+number} AND t.external_conversation_id=t.integration_id||':'||c.phone
          AND t.unusable_at IS NULL
        JOIN messages m ON m.batch_id=b.id AND m.contact_id=c.id AND m.conversation_id=conv.id AND m.direction='inbound'
        JOIN channel_events e ON e.id=m.source_event_id AND e.provider=t.provider AND e.integration_id=t.integration_id
          AND e.direction='inbound' AND e.channel_thread_id=t.id AND e.contact_id=c.id
        JOIN studyx_private.whatsapp_webhook_inbox i ON i.preview_batch_id=b.id AND i.kind='message'
          AND i.message_id=e.external_message_id AND i.payload#>>'{message,from}'=substr(c.phone,2)
          AND i.business_account_id=${business} AND i.phone_number_id=${number} AND i.payload#>>'{message,type}'='text'
        JOIN workspaces w ON w.id=i.workspace_id AND w.id::text=t.metadata->>'workspace_id' AND w.slug=${loadBusinessWorkspaceConfig().workspaceSlug}
          AND w.status='active' AND w.environment IN ('sandbox','staging')
        JOIN workspace_contacts wc ON wc.workspace_id=w.id AND wc.contact_id=c.id AND wc.lifecycle_status='active'
        JOIN contact_channel_permissions cp ON cp.contact_id=c.id AND cp.channel='whatsapp' AND cp.reply_window_expires_at>now()
        WHERE b.id=${batchId}::uuid AND b.state='claimed' AND b.lease_until>now() AND b.claimed_by LIKE 'meta-test:%'
          AND current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME} AND i.occurred_at BETWEEN now()-interval '24 hours' AND now()
          AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_webhook_inbox later WHERE later.kind='message'
            AND later.workspace_id=w.id AND later.business_account_id=i.business_account_id AND later.phone_number_id=i.phone_number_id
            AND later.payload#>>'{message,from}'=substr(c.phone,2) AND later.preview_batch_id IS DISTINCT FROM b.id
            AND (later.occurred_at,later.received_at)>(i.occurred_at,i.received_at))
        ORDER BY i.occurred_at DESC,i.received_at DESC,i.id DESC LIMIT 1`;
      if (!r || !recipientAllowed(r.phone) || !/^wamid\.[!-~]{1,506}$/u.test(r.id)) return null;
      const facts = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(r.workspace_id, r.contact_id);
      return facts && evaluateSendEligibility(facts).allowed ? r.id : null;
    });
    if (!receipt) return;
    await fetchImpl(`https://graph.facebook.com/${version}/${number}/messages`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: receipt, typing_indicator: { type: 'text' } }),
    });
  } catch { /* Never fail or delay a turn because the typing indicator is unavailable. */ }
}
