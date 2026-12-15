import { loadOpenSupportHoldV1 } from '@/lib/repositories/contact-support-hold.repository';
import { jsonbParam } from '@/lib/db/json';
import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
import { resolveOwnedWhatsAppRoute } from '@/features/messaging/adapters/whatsapp-owned-outbound';
import {
  CHAT_FOLLOWUP_GRACE_MINUTES, CHAT_FOLLOWUP_WINDOW_MARGIN_MS,
  chatFollowupsEnabled, isChatFollowupTimeAllowed,
  type ChatFollowupCapability, type ChatFollowupProposal,
} from '@/shared/conversation/chat-followup';
import type { DbClient } from '@/lib/db/types';
import { chatFollowupKey, type ChatFollowupLaneJob, type ChatFollowupStore, type DueChatFollowup } from '../application/send-chat-followups';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

interface ChatScope {
  conversation_id: string;
  contact_id: string;
  workspace_slug?: string;
  workspace_id?: string;
}
interface InboundScope extends ChatScope { turn_id: string }
interface WhatsAppWindow {
  workspace_id: string;
  thread_id: string;
  destination: string;
  academy_name: string;
  contact_name: string | null;
  contact_phone: string;
  workspace_timezone: string;
  now: Date;
  deadline: Date;
  /** Present when a Meta-owned route resolved: what a system job must pin. */
  route?: { revision: number; wabaId: string; phoneNumberId: string };
}

/** Independent of any voice session, tied to the authorized WhatsApp conversation. */
async function loadWindow(db: DbClient, scope: ChatScope): Promise<WhatsAppWindow | null> {
  const [row] = await db<WhatsAppWindow[]>`
    SELECT workspace.id AS workspace_id, thread.id AS thread_id,
      COALESCE((SELECT si.sender_id FROM studyx_private.whatsapp_scoped_identities si JOIN studyx_private.whatsapp_routes r USING(workspace_id,waba_id,phone_number_id) WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id AND r.owner='meta'), thread.metadata->>'botpress_conversation_id') AS destination,
      workspace.display_name AS academy_name, contact.name AS contact_name,
      contact.phone AS contact_phone, workspace.timezone AS workspace_timezone,
      now() AS now, permission.reply_window_expires_at AS deadline
    FROM conversations conv
    JOIN contacts contact ON contact.id = conv.contact_id AND contact.deleted_at IS NULL
      AND contact.lifecycle_status = 'active' AND contact.status <> 'inactivo'
    JOIN channel_threads thread ON thread.id = conv.channel_thread_id AND thread.provider IN ('botpress','whatsapp_cloud')
      AND thread.unusable_at IS NULL AND (NULLIF(thread.metadata->>'botpress_conversation_id', '') IS NOT NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id))
    LEFT JOIN channel_account_thread_bindings binding ON binding.canonical_thread_id = thread.id AND binding.contact_id = contact.id
    JOIN workspaces workspace ON workspace.id = COALESCE(binding.workspace_id,(SELECT si.workspace_id FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id)) AND workspace.status = 'active'
    JOIN workspace_contacts member ON member.workspace_id = workspace.id AND member.contact_id = contact.id
      AND member.lifecycle_status = 'active'
    JOIN contact_channel_permissions permission ON permission.contact_id = contact.id AND permission.channel = 'whatsapp'
    WHERE conv.id = ${scope.conversation_id}::uuid AND conv.contact_id = ${scope.contact_id}::uuid
      AND conv.status = 'open' AND conv.channel = 'whatsapp' AND permission.reply_window_expires_at > now()
      AND (${scope.workspace_slug ?? null}::text IS NULL OR workspace.slug = ${scope.workspace_slug ?? null})
      AND (${scope.workspace_id ?? null}::uuid IS NULL OR workspace.id = ${scope.workspace_id ?? null}::uuid)
      AND NOT EXISTS (
        SELECT 1 FROM contact_channel_permissions denied
        WHERE denied.contact_id = contact.id AND denied.consent_status = 'revoked'
      )
    LIMIT 1
  `;
  if (!row) return null;
  const owned = await resolveOwnedWhatsAppRoute(db,{workspaceId:row.workspace_id,contactId:scope.contact_id,conversationId:scope.conversation_id} as Parameters<typeof resolveOwnedWhatsAppRoute>[1],'followup');
  if (owned) {
    if (owned === 'hold' || owned.owner === 'paused' || !owned.windowExpiresAt || new Date(owned.windowExpiresAt)<=row.now) return null;
    return {...row,deadline:new Date(owned.windowExpiresAt),destination:owned.owner === 'meta' ? owned.senderId : owned.destination!,
      ...(owned.owner === 'meta' ? { route: { revision: owned.revision, wabaId: owned.scope.wabaId, phoneNumberId: owned.scope.phoneNumberId } } : {})};
  }
  return row;
}

async function findChatFollowupReply(db: DbClient, scope: InboundScope, window: WhatsAppWindow) {
  const rows = await db<Array<{ id: string; scheduled_at: Date; topic: string; state: 'offered' | 'sent'; offer_seq: string; submitted_at: Date }>>`
    SELECT f.id, f.scheduled_at, f.topic, f.state, offer.conversation_seq AS offer_seq, d.submitted_at
    FROM agent_a_chat_followups f
    JOIN outbound_deliveries d ON ((f.state = 'offered' AND d.message_id = f.offer_message_id)
      OR (f.state = 'sent' AND d.id = f.delivery_id))
      AND d.provider IN ('botpress','whatsapp_cloud') AND d.state IN ('submitted','delivered')
      AND d.channel = 'whatsapp' AND d.submitted_at IS NOT NULL
    JOIN messages offer ON offer.id = d.message_id AND offer.contact_id = f.contact_id
      AND offer.conversation_id = f.conversation_id AND offer.direction = 'outbound'
    JOIN messages inbound ON inbound.id = ${scope.turn_id}::uuid AND inbound.direction = 'inbound'
      AND inbound.conversation_id = f.conversation_id AND inbound.contact_id = f.contact_id
      AND inbound.created_at >= d.submitted_at AND inbound.conversation_seq IS NOT NULL
      AND (f.state = 'sent' OR inbound.conversation_seq > offer.conversation_seq)
    WHERE f.pilot_quarantined_at IS NULL AND f.workspace_id = ${window.workspace_id}::uuid AND f.thread_id = ${window.thread_id}::uuid
      AND f.conversation_id = ${scope.conversation_id}::uuid AND f.contact_id = ${scope.contact_id}::uuid
      AND f.scheduled_at >= now() - interval '24 hours'
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        LEFT JOIN outbound_deliveries other ON other.message_id = m.id
        WHERE m.conversation_id = f.conversation_id AND m.contact_id = f.contact_id
          AND m.id <> offer.id AND m.id <> inbound.id
          AND (
            (m.direction = 'outbound'
              AND COALESCE(other.submitted_at, m.created_at) BETWEEN d.submitted_at AND inbound.created_at)
            OR (m.direction = 'inbound' AND m.conversation_seq < inbound.conversation_seq
              AND (m.created_at >= d.submitted_at OR m.conversation_seq > offer.conversation_seq)
              AND (inbound.batch_id IS NULL OR m.batch_id IS DISTINCT FROM inbound.batch_id OR m.created_at < d.submitted_at))
          )
      )
    ORDER BY d.submitted_at DESC, f.id DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function loadChatFollowupCapability(db: DbClient, scope: InboundScope): Promise<ChatFollowupCapability | null> {
  if (!chatFollowupsEnabled() || await loadOpenSupportHoldV1(db, scope.contact_id)) return null;
  const window = await loadWindow(db, scope);
  if (!window) return null;
  const now = window.now.toISOString();
  const before = new Date(window.deadline.getTime() - CHAT_FOLLOWUP_WINDOW_MARGIN_MS).toISOString();
  if (before <= now) return null;
  const [offer, scheduled] = await Promise.all([
    findChatFollowupReply(db, scope, window),
    db<Array<{ scheduled_at: Date }>>`
      SELECT scheduled_at FROM agent_a_chat_followups
      WHERE workspace_id = ${window.workspace_id}::uuid AND contact_id = ${scope.contact_id}::uuid
        AND conversation_id = ${scope.conversation_id}::uuid AND thread_id = ${window.thread_id}::uuid
        AND state = 'scheduled' AND scheduled_at >= now()
    `,
  ]);
  return {
    now, before,
    pending_offer: offer?.state === 'offered' && isChatFollowupTimeAllowed(offer.scheduled_at.toISOString(), now, before)
      ? { id: offer.id, topic: offer.topic, scheduled_at: offer.scheduled_at.toISOString() } : null,
    scheduled_at: scheduled[0]?.scheduled_at.toISOString() ?? null,
    reply_is_chat_only: offer !== null,
  };
}

/** Called only inside the Agent A decision/outbox transaction. The topic is inert copy context. */
export async function recordChatFollowup(
  db: DbClient, scope: InboundScope, proposal: ChatFollowupProposal,
  finalMessage: { id: string; content: string },
): Promise<boolean> {
  if (!chatFollowupsEnabled() || await loadOpenSupportHoldV1(db, scope.contact_id)) return false;
  const window = await loadWindow(db, scope);
  if (!window) return false;
  const now = window.now.toISOString();
  const before = new Date(window.deadline.getTime() - CHAT_FOLLOWUP_WINDOW_MARGIN_MS).toISOString();
  const fits = (at: string) => isChatFollowupTimeAllowed(at, now, before);

  const acceptedOffer = proposal.type === 'accept' ? await findChatFollowupReply(db, scope, window) : null;
  if (proposal.type === 'accept' && (acceptedOffer?.state !== 'offered' || acceptedOffer.id !== proposal.offer_id
    || !fits(acceptedOffer.scheduled_at.toISOString()))) return false;
  if (proposal.type === 'offer') {
    if (!fits(proposal.scheduled_at) || proposal.offer_message !== finalMessage.content.trim()) return false;
  } else {
    const [source] = await db<{ id: string }[]>`
      SELECT src.id FROM agent_intervention_inbound_v1(${scope.turn_id}::uuid) src
      WHERE src.id = ${proposal.source_message_id}::uuid AND strpos(src.content, ${proposal.source_quote}) > 0
        ${acceptedOffer
          ? db`AND src.conversation_seq > ${acceptedOffer.offer_seq}::bigint AND src.created_at >= ${acceptedOffer.submitted_at}`
          : db``}
    `;
    if (!source) return false;
  }
  if (proposal.type === 'request' && !fits(proposal.scheduled_at)) return false;

  // A replacement offer is not acceptance of a reschedule. Keep the earlier booking
  // until the customer agrees to the new time (or explicitly cancels it).
  const previous = await db<Array<{ state: string }>>`
    SELECT state
    FROM agent_a_chat_followups
    WHERE workspace_id = ${window.workspace_id}::uuid AND contact_id = ${scope.contact_id}::uuid
      AND conversation_id = ${scope.conversation_id}::uuid AND state IN ('offered','scheduled','queued')
    FOR UPDATE
  `;
  if (proposal.type === 'cancel' && previous.length === 0) return false;
  await db`
    UPDATE agent_a_chat_followups
    SET state = 'cancelled', lease_token = NULL, lease_until = NULL, result_reason = ${proposal.type === 'cancel' ? 'CUSTOMER_CANCELLED' : 'SUPERSEDED'}
    WHERE workspace_id = ${window.workspace_id}::uuid AND contact_id = ${scope.contact_id}::uuid
      AND conversation_id = ${scope.conversation_id}::uuid
      AND (state = 'offered' OR (state IN ('scheduled','queued') AND ${proposal.type} <> 'offer'))
      AND id IS DISTINCT FROM ${acceptedOffer?.id ?? null}::uuid
  `;
  if (proposal.type === 'cancel') return true;
  if (proposal.type === 'accept') {
    const result = await db<{ id: string }[]>`
      UPDATE agent_a_chat_followups SET state = 'scheduled', accepted_at = now(),
        accepted_message_id = ${proposal.source_message_id}::uuid
      WHERE pilot_quarantined_at IS NULL AND id = ${acceptedOffer!.id}::uuid AND state = 'offered' RETURNING id
    `;
    return result.length === 1;
  }
  await db`
    INSERT INTO agent_a_chat_followups (
      workspace_id, contact_id, conversation_id, thread_id, state, scheduled_at, topic,
      offer_message_id, accepted_message_id, accepted_at
    ) VALUES (
      ${window.workspace_id}::uuid, ${scope.contact_id}::uuid, ${scope.conversation_id}::uuid, ${window.thread_id}::uuid,
      ${proposal.type === 'offer' ? 'offered' : 'scheduled'}, ${proposal.scheduled_at}::timestamptz, ${proposal.topic},
      ${proposal.type === 'offer' ? finalMessage.id : null}::uuid,
      ${proposal.type === 'request' ? proposal.source_message_id : null}::uuid,
      CASE WHEN ${proposal.type} = 'request' THEN now() ELSE NULL END
    )
  `;
  return true;
}

export class PostgresChatFollowups implements ChatFollowupStore {
  constructor(private readonly db: DbClient) {}

  async expire(): Promise<void> {
    const line = loadDeploymentLine();
    await this.db`
      UPDATE agent_a_chat_followups
      SET state = 'expired', lease_until = NULL, lease_token = NULL, result_reason = 'TIME_EXPIRED'
      WHERE pilot_quarantined_at IS NULL AND ((state = 'offered' AND scheduled_at <= now())
        OR (state IN ('scheduled','queued') AND scheduled_at + make_interval(mins => ${CHAT_FOLLOWUP_GRACE_MINUTES}) <= now()
          AND (lease_until IS NULL OR lease_until <= now())))
        AND studyx_private.whatsapp_line_owns(workspace_id,contact_id,conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
    `;
  }

  async claimDue(): Promise<DueChatFollowup[]> {
    await quarantinePilotEffectQueue(this.db,'followup');
    const line = loadDeploymentLine();
    return this.db<DueChatFollowup[]>`
      WITH due AS (
        SELECT id FROM agent_a_chat_followups
        WHERE pilot_quarantined_at IS NULL AND (whatsapp_route->>'owner' IS DISTINCT FROM 'meta' OR (${process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true'} AND studyx_private.whatsapp_pilot_conversation_allowed(workspace_id,contact_id,conversation_id,${jsonbParam(this.db,loadWhatsAppPilotScope())},'followup')))
          AND studyx_private.whatsapp_line_owns(workspace_id,contact_id,conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
          AND studyx_private.followup_route_current(conversation_id,whatsapp_route)
          AND state = 'scheduled' AND scheduled_at <= now()
          AND scheduled_at + make_interval(mins => ${CHAT_FOLLOWUP_GRACE_MINUTES}) > now()
          AND (lease_until IS NULL OR lease_until <= now())
          AND NOT EXISTS (SELECT 1 FROM contact_support_holds h WHERE h.contact_id=agent_a_chat_followups.contact_id AND h.status='open')
        ORDER BY scheduled_at, id LIMIT 5 FOR UPDATE SKIP LOCKED
      )
      UPDATE agent_a_chat_followups f SET lease_until = now() + interval '90 seconds', lease_token = gen_random_uuid()
      FROM due WHERE f.id = due.id
      RETURNING f.id, f.workspace_id, f.contact_id, f.conversation_id, f.thread_id, f.topic, f.lease_token, f.resume_text
    `;
  }

  async destination(row: DueChatFollowup) {
    await quarantinePilotEffectQueue(this.db,'followup');
    if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true'){
      const [paused]=await this.db`SELECT id FROM agent_a_chat_followups WHERE pilot_quarantined_at IS NULL AND id=${row.id}::uuid AND whatsapp_route->>'owner'='meta'
        AND studyx_private.whatsapp_pilot_conversation_allowed(workspace_id,contact_id,conversation_id,${jsonbParam(this.db,loadWhatsAppPilotScope())},'followup')`;
      if(paused)throw new Error('DIRECT_DISABLED');
    }
    const [active] = await this.db<{ id: string }[]>`
      SELECT id FROM agent_a_chat_followups
      WHERE pilot_quarantined_at IS NULL AND studyx_private.followup_route_current(conversation_id,whatsapp_route) AND id = ${row.id}::uuid AND state = 'scheduled' AND lease_token = ${row.lease_token}::uuid
        AND lease_until > now()
        AND scheduled_at + make_interval(mins => ${CHAT_FOLLOWUP_GRACE_MINUTES}) > now()
        AND NOT EXISTS (SELECT 1 FROM contact_support_holds h WHERE h.contact_id=agent_a_chat_followups.contact_id AND h.status='open')
    `;
    if (!active) return null;
    const window = await loadWindow(this.db, row);
    if (!window || window.thread_id !== row.thread_id) return null;
    return {
      address: window.destination, academyName: window.academy_name, firstName: window.contact_name?.trim().split(/\s+/u)[0] ?? null,
      quietHours: { phoneE164: window.contact_phone, workspaceTimezone: window.workspace_timezone, windowExpiresAt: window.deadline },
      route: window.route,
    };
  }

  async defer(row: DueChatFollowup, until: Date): Promise<void> {
    await this.db`
      UPDATE agent_a_chat_followups SET scheduled_at = ${until.toISOString()}::timestamptz, lease_token = NULL, lease_until = NULL
      WHERE pilot_quarantined_at IS NULL AND id = ${row.id}::uuid AND state = 'scheduled' AND lease_token = ${row.lease_token}::uuid
    `;
  }

  async prepare(row: DueChatFollowup, text: string): Promise<boolean> {
    const result = await this.db<{ id: string }[]>`
      UPDATE agent_a_chat_followups SET resume_text = COALESCE(resume_text, ${text})
      WHERE pilot_quarantined_at IS NULL AND id = ${row.id}::uuid AND state = 'scheduled' AND lease_token = ${row.lease_token}::uuid
        AND lease_until > now() AND (resume_text IS NULL OR resume_text = ${text})
      RETURNING id
    `;
    return result.length === 1;
  }

  async finish(row: DueChatFollowup, deliveryId: string | null, reason: string | null): Promise<void> {
    await this.db`
      UPDATE agent_a_chat_followups
      SET state = CASE WHEN ${deliveryId}::uuid IS NULL AND NOT studyx_private.followup_route_current(conversation_id,whatsapp_route)
          AND scheduled_at + make_interval(mins => ${CHAT_FOLLOWUP_GRACE_MINUTES}) > now()
          AND NOT EXISTS (SELECT 1 FROM contact_channel_permissions permission WHERE permission.contact_id=agent_a_chat_followups.contact_id AND permission.consent_status='revoked')
          THEN 'scheduled' ELSE ${deliveryId ? 'sent' : 'blocked'} END, delivery_id = ${deliveryId}::uuid,
        result_reason = ${reason}, lease_token = NULL, lease_until = NULL
      WHERE pilot_quarantined_at IS NULL AND id = ${row.id}::uuid AND state = 'scheduled' AND lease_token = ${row.lease_token}::uuid
    `;
  }

  /**
   * Hands a composed follow-up to the system lane and takes it off the cron's claim. The job is idempotent on the
   * follow-up's delivery key, so a crash between the two statements re-enqueues the same job on the next lease.
   */
  async enqueue(row: DueChatFollowup, job: ChatFollowupLaneJob): Promise<boolean> {
    // One statement: the job exists only if this cron still holds the lease and the row moved to 'queued'.
    const queued = await this.db<{ id: string }[]>`
      WITH moved AS (
        UPDATE agent_a_chat_followups SET state = 'queued', lease_token = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${row.id}::uuid AND state = 'scheduled' AND lease_token = ${row.lease_token}::uuid
        RETURNING id
      )
      SELECT moved.id FROM moved, LATERAL studyx_private.whatsapp_system_enqueue(${row.workspace_id}::uuid,${job.wabaId},${job.phoneNumberId},
        ${row.contact_id}::uuid,'chat_followup',moved.id,${chatFollowupKey(row.id)},${jsonbParam(this.db, job.payload)},
        ${jsonbParam(this.db, { owner: 'meta', revision: job.revision })},${job.composedAfter.toISOString()}::timestamptz,'contact_hours',
        ${job.windowExpiresAt.toISOString()}::timestamptz)
    `;
    return queued.length === 1;
  }

  /** The lane handler's last look before sending: still queued, not quarantined, still inside the pilot scope. */
  async stillQueued(id: string): Promise<boolean> {
    await quarantinePilotEffectQueue(this.db, 'followup');
    const rows = await this.db<{ id: string }[]>`
      SELECT id FROM agent_a_chat_followups
      WHERE id = ${id}::uuid AND state = 'queued' AND pilot_quarantined_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM contact_support_holds h WHERE h.contact_id=agent_a_chat_followups.contact_id AND h.status='open')
        AND studyx_private.whatsapp_pilot_conversation_allowed(workspace_id,contact_id,conversation_id,${jsonbParam(this.db,loadWhatsAppPilotScope())},'followup')
    `;
    return rows.length === 1;
  }

  /**
   * The lane's final word for a queued follow-up. Idempotent: only a 'queued' row moves. A job that ended without a
   * send goes through the same route/consent rule as `finish` (back on the schedule when the route simply moved).
   */
  async settleQueued(id: string, outcome: 'sent' | 'cancelled' | 'expired' | 'unsent', reason: string | null): Promise<void> {
    if (outcome === 'sent') {
      await this.db`
        UPDATE agent_a_chat_followups f SET state = 'sent', result_reason = NULL, lease_token = NULL, lease_until = NULL,
          delivery_id = (SELECT d.id FROM outbound_deliveries d WHERE d.contact_id = f.contact_id AND d.channel = 'whatsapp'
            AND d.idempotency_key = ${chatFollowupKey(id)} AND d.state IN ('submitted','delivered') ORDER BY d.created_at DESC LIMIT 1)
        WHERE f.pilot_quarantined_at IS NULL AND f.id = ${id}::uuid AND f.state = 'queued'
      `;
    } else if (outcome === 'unsent') {
      await this.db`
        UPDATE agent_a_chat_followups
        SET state = CASE WHEN NOT studyx_private.followup_route_current(conversation_id,whatsapp_route)
            AND scheduled_at + make_interval(mins => ${CHAT_FOLLOWUP_GRACE_MINUTES}) > now()
            AND NOT EXISTS (SELECT 1 FROM contact_channel_permissions permission WHERE permission.contact_id=agent_a_chat_followups.contact_id AND permission.consent_status='revoked')
            THEN 'scheduled' ELSE 'blocked' END, result_reason = ${reason}, lease_token = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND state = 'queued'
      `;
    } else {
      await this.db`
        UPDATE agent_a_chat_followups SET state = ${outcome}, result_reason = ${reason}, lease_token = NULL, lease_until = NULL
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND state = 'queued'
      `;
    }
  }
}
