import { jsonbParam } from '@/lib/db/json';
import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
import { evaluateSendEligibility } from '@/features/messaging/domain/eligibility';
import type { DbClient } from '@/lib/db/types';
import { CALL_APPOINTMENT_GRACE_MINUTES, CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES, callAppointmentsEnabled } from '../domain/call-appointments';
import { appointmentReminderKey } from '../domain/call-appointments';
import type { AppointmentReminderLaneJob, CallAppointmentReminderStore, DueCallAppointment } from '../application/send-call-appointment-reminders';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

export interface LiveCallAppointment {
  readonly id: string;
  readonly revision: number;
}

/** Exclusive upper bound for free-form reminders in the same WhatsApp thread as the voice handoff. */
export async function loadWhatsAppAppointmentDeadline(db: DbClient, callId: string): Promise<string | null> {
  const [call] = await db<Array<{workspace_id:string;contact_id:string;conversation_id:string}>>`SELECT workspace_id,contact_id,conversation_id FROM call_sessions WHERE pilot_quarantined_at IS NULL AND id=${callId}::uuid`;
  if (!call) return null;
  const [{ resolveOwnedWhatsAppRoute }, { PostgresChannelIdentityStore }] = await Promise.all([
    import('@/features/messaging/adapters/whatsapp-owned-outbound'),
    import('@/features/messaging/adapters/postgres-channel-identity-store'),
  ]);
  const owned = await resolveOwnedWhatsAppRoute(db,{workspaceId:call.workspace_id,contactId:call.contact_id,conversationId:call.conversation_id} as Parameters<typeof resolveOwnedWhatsAppRoute>[1]);
  if (owned) {
    if (owned === 'hold' || owned.owner === 'paused' || !owned.windowExpiresAt) return null;
    const facts = await new PostgresChannelIdentityStore(db).loadEligibilityFacts(call.workspace_id,call.contact_id);
    const cutoff = new Date(owned.windowExpiresAt).getTime()-CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES*60_000;
    return facts && evaluateSendEligibility(facts).allowed && cutoff>Date.now() ? new Date(cutoff).toISOString() : null;
  }
  const [row] = await db<{ cutoff: Date }[]>`
    SELECT permission.reply_window_expires_at - make_interval(mins => ${CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES}) AS cutoff
    FROM call_sessions AS cs
    JOIN workspaces AS workspace ON workspace.id = cs.workspace_id AND workspace.status = 'active'
    JOIN contacts AS contact ON contact.id = cs.contact_id AND contact.deleted_at IS NULL
      AND contact.lifecycle_status = 'active' AND contact.status <> 'inactivo'
    JOIN workspace_contacts AS member ON member.workspace_id = cs.workspace_id AND member.contact_id = cs.contact_id
      AND member.lifecycle_status = 'active'
    JOIN conversations AS conv ON conv.id = cs.conversation_id AND conv.contact_id = cs.contact_id
      AND conv.channel = 'whatsapp' AND conv.status = 'open'
    JOIN channel_threads AS thread ON thread.id = conv.channel_thread_id AND thread.provider = 'botpress'
      AND thread.unusable_at IS NULL AND NULLIF(thread.metadata->>'botpress_conversation_id', '') IS NOT NULL
    JOIN channel_account_thread_bindings AS binding ON binding.canonical_thread_id = thread.id
      AND binding.workspace_id = cs.workspace_id AND binding.contact_id = cs.contact_id
    JOIN contact_channel_permissions AS permission ON permission.contact_id = cs.contact_id AND permission.channel = 'whatsapp'
    WHERE cs.pilot_quarantined_at IS NULL AND cs.id = ${callId}::uuid AND cs.provider = 'retell'
      AND permission.reply_window_expires_at > now() + make_interval(mins => ${CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES})
      AND NOT EXISTS (
        SELECT 1 FROM contact_channel_permissions AS denied WHERE denied.contact_id = cs.contact_id
          AND denied.consent_status = 'revoked'
      )
  `;
  return row?.cutoff?.toISOString() ?? null;
}

type AppointmentTurn = { turn_id: string; conversation_id: string; contact_id: string };

/** Scope to this intervention after the most recent real, provider-accepted reminder. */
export async function findLiveCallAppointment(
  db: DbClient,
  input: AppointmentTurn,
  lock = false,
): Promise<LiveCallAppointment | null> {
  if (!callAppointmentsEnabled()) return null;
  // The shared resilient client executes nested SQL tags as separate queries.
  // Use the native transaction client for fragments; keep the reservation's
  // existing transaction so its row lock lasts through consumption.
  if (!lock && 'begin' in db) {
    return db.begin('read only', tx => queryLiveCallAppointment(tx, input, false));
  }
  return queryLiveCallAppointment(db, input, lock);
}

async function queryLiveCallAppointment(db: DbClient, input: AppointmentTurn, lock: boolean): Promise<LiveCallAppointment | null> {
  const rows = await db<LiveCallAppointment[]>`
    SELECT f.id, f.appointment_revision AS revision
    FROM retell_followup_requests f
    JOIN call_sessions origin ON origin.id = f.call_id AND origin.contact_id = f.contact_id
      AND origin.workspace_id = f.workspace_id
    JOIN messages turn ON turn.id = ${input.turn_id}::uuid AND turn.direction = 'inbound'
      AND turn.contact_id = f.contact_id AND turn.conversation_id = origin.conversation_id
    JOIN outbound_deliveries delivery ON delivery.id = f.reminder_delivery_id
      AND delivery.contact_id = f.contact_id AND delivery.conversation_id = origin.conversation_id
      AND delivery.channel = 'whatsapp' AND delivery.state IN ('submitted', 'delivered')
    JOIN messages reminder ON reminder.id = delivery.message_id
    WHERE f.pilot_quarantined_at IS NULL AND origin.pilot_quarantined_at IS NULL AND studyx_private.followup_route_current(origin.conversation_id,f.whatsapp_route) AND f.contact_id = ${input.contact_id}::uuid AND origin.conversation_id = ${input.conversation_id}::uuid
      AND f.appointment_state = 'reminded' AND f.channel = 'llamada'
      AND turn.conversation_seq IS NOT NULL
      AND delivery.submitted_at IS NOT NULL AND turn.created_at >= delivery.submitted_at
      AND NOT EXISTS (
        SELECT 1 FROM messages batch_message WHERE turn.batch_id IS NOT NULL
          AND batch_message.batch_id = turn.batch_id AND batch_message.direction = 'inbound'
          AND batch_message.created_at < delivery.submitted_at
      )
      AND now() >= f.scheduled_at
      AND now() < f.scheduled_at + make_interval(mins => ${CALL_APPOINTMENT_GRACE_MINUTES})
      AND NOT EXISTS (
        SELECT 1 FROM messages other
        LEFT JOIN outbound_deliveries other_delivery ON other_delivery.message_id = other.id
        WHERE other.conversation_id = turn.conversation_id AND other.contact_id = turn.contact_id
          AND other.id <> turn.id AND other.id <> reminder.id
          AND (
            (other.direction = 'outbound'
              AND COALESCE(other_delivery.submitted_at, other.created_at) >= delivery.submitted_at
              AND COALESCE(other_delivery.submitted_at, other.created_at) <= turn.created_at)
            OR (other.direction = 'inbound' AND other.created_at >= delivery.submitted_at
              AND other.conversation_seq < turn.conversation_seq
              AND (other.batch_id IS DISTINCT FROM turn.batch_id OR turn.batch_id IS NULL))
          )
      )
    ORDER BY delivery.submitted_at DESC, f.id DESC
    LIMIT 1
    ${lock ? db`FOR UPDATE OF f` : db``}
  `;
  return rows[0] ?? null;
}

export async function consumeCallAppointment(db: DbClient, appointment: LiveCallAppointment): Promise<void> {
  const rows = await db<{ id: string }[]>`
    UPDATE retell_followup_requests SET appointment_state = 'reserved', updated_at = now()
    WHERE pilot_quarantined_at IS NULL AND id = ${appointment.id}::uuid AND appointment_revision = ${appointment.revision}
      AND appointment_state = 'reminded' RETURNING id
  `;
  if (!rows.length) throw new Error('CALL_APPOINTMENT_CONFIRMATION_STALE');
}

export class PostgresCallAppointmentReminders implements CallAppointmentReminderStore {
  constructor(private readonly db: DbClient) {}

  async expire(): Promise<void> {
    const line = loadDeploymentLine();
    await this.db`
      UPDATE retell_followup_requests SET appointment_state = 'expired', reminder_lease_until = NULL,
        appointment_reason = 'WINDOW_EXPIRED', updated_at = now()
      WHERE appointment_state IN ('planned', 'reminded', 'queued')
        AND scheduled_at + make_interval(mins => ${CALL_APPOINTMENT_GRACE_MINUTES}) <= now()
        AND studyx_private.whatsapp_line_owns(workspace_id,contact_id,(SELECT origin.conversation_id FROM call_sessions origin WHERE origin.id=call_id),${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
    `;
  }

  async claimDue(): Promise<DueCallAppointment[]> {
    await quarantinePilotEffectQueue(this.db,'followup');
    const line = loadDeploymentLine();
    const appointments = await this.db<Array<Omit<DueCallAppointment, 'lane'> & { scheduled_at: Date | string }>>`
      WITH due AS (
        SELECT f.id, origin.conversation_id, COALESCE((SELECT si.sender_id FROM studyx_private.whatsapp_scoped_identities si JOIN studyx_private.whatsapp_routes r USING(workspace_id,waba_id,phone_number_id) WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id AND r.owner='meta'), thread.metadata->>'botpress_conversation_id') AS destination,
               workspace.display_name AS academy_name, contact.name AS contact_name, contact.phone AS user_phone,
               COALESCE((SELECT si.phone_number_id FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id),binding.bot_phone_number_id) AS bot_phone_number_id,
               COALESCE(f.reminder_uses_template, permission.reply_window_expires_at IS NULL
                 OR permission.reply_window_expires_at <= now() + interval '1 minute') AS use_template
        FROM retell_followup_requests f
        JOIN call_sessions origin ON origin.id = f.call_id AND origin.contact_id = f.contact_id
          AND origin.workspace_id = f.workspace_id AND origin.status = 'completed'
          AND origin.result IS DISTINCT FROM 'no_contactar'
        JOIN conversations conv ON conv.id = origin.conversation_id AND conv.status = 'open'
          AND conv.channel = 'whatsapp' AND conv.contact_id = f.contact_id
        JOIN channel_threads thread ON thread.id = conv.channel_thread_id AND thread.provider IN ('botpress','whatsapp_cloud')
          AND thread.unusable_at IS NULL AND (NULLIF(thread.metadata->>'botpress_conversation_id', '') IS NOT NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.contact_id=conv.contact_id))
        LEFT JOIN channel_account_thread_bindings binding ON binding.canonical_thread_id = thread.id
          AND binding.workspace_id = f.workspace_id AND binding.contact_id = f.contact_id
        JOIN workspaces workspace ON workspace.id = f.workspace_id AND workspace.status = 'active'
        JOIN contacts contact ON contact.id = f.contact_id
        LEFT JOIN contact_channel_permissions permission ON permission.contact_id = f.contact_id AND permission.channel = 'whatsapp'
        WHERE f.pilot_quarantined_at IS NULL AND origin.pilot_quarantined_at IS NULL AND (binding.canonical_thread_id IS NOT NULL OR EXISTS (SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=thread.id AND si.workspace_id=f.workspace_id AND si.contact_id=f.contact_id))
          AND (f.whatsapp_route->>'owner' IS DISTINCT FROM 'meta' OR (${process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true'} AND studyx_private.whatsapp_pilot_conversation_allowed(f.workspace_id,f.contact_id,origin.conversation_id,${jsonbParam(this.db,loadWhatsAppPilotScope())},'followup')))
          AND studyx_private.whatsapp_line_owns(f.workspace_id,f.contact_id,origin.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
          AND studyx_private.followup_route_current(origin.conversation_id,f.whatsapp_route) AND f.appointment_state = 'planned' AND f.scheduled_at <= now()
          AND f.scheduled_at + make_interval(mins => ${CALL_APPOINTMENT_GRACE_MINUTES}) > now()
          AND (f.reminder_lease_until IS NULL OR f.reminder_lease_until <= now())
          AND NOT EXISTS (
            SELECT 1 FROM call_sessions newer WHERE newer.workspace_id = f.workspace_id
              AND newer.contact_id = f.contact_id AND newer.requested_at > origin.requested_at
          )
        ORDER BY f.scheduled_at, f.id LIMIT 10 FOR UPDATE OF f SKIP LOCKED
      )
      UPDATE retell_followup_requests f SET reminder_lease_until = now() + interval '90 seconds'
      FROM due WHERE f.id = due.id
      RETURNING f.id, f.appointment_revision AS revision, f.scheduled_at, f.call_id, f.workspace_id,
        f.contact_id, due.conversation_id, due.destination, due.academy_name, due.contact_name, f.reminder_text,
        due.use_template, due.user_phone, due.bot_phone_number_id
    `;
    if (!appointments.length) return [];
    const { resolveOwnedWhatsAppRoute } = await import('@/features/messaging/adapters/whatsapp-owned-outbound');
    return Promise.all(appointments.map(async ({scheduled_at,...appointment})=>{
      const route = await resolveOwnedWhatsAppRoute(this.db,{workspaceId:appointment.workspace_id,contactId:appointment.contact_id,conversationId:appointment.conversation_id} as Parameters<typeof resolveOwnedWhatsAppRoute>[1]);
      const lane = route && route !== 'hold' && route.owner === 'meta' ? { lane: { revision: route.revision, wabaId: route.scope.wabaId,
        phoneNumberId: route.scope.phoneNumberId, notAfter: new Date(new Date(scheduled_at).getTime() + CALL_APPOINTMENT_GRACE_MINUTES * 60_000) } } : {};
      if (route && route !== 'hold' && !appointment.reminder_text) return {...appointment,...lane,use_template:!route.windowExpiresAt || new Date(route.windowExpiresAt).getTime()<=Date.now()+60_000};
      return {...appointment,...lane};
    }));
  }

  async prepare(appointment: DueCallAppointment, text: string): Promise<boolean> {
    await quarantinePilotEffectQueue(this.db,'followup');
    const rows = await this.db<{ id: string }[]>`
      UPDATE retell_followup_requests SET reminder_text = COALESCE(reminder_text, ${text}),
        reminder_uses_template = COALESCE(reminder_uses_template, ${appointment.use_template})
      WHERE pilot_quarantined_at IS NULL AND id = ${appointment.id}::uuid AND appointment_revision = ${appointment.revision}
        AND appointment_state = 'planned' AND reminder_lease_until > now()
        AND (reminder_text IS NULL OR reminder_text = ${text})
      RETURNING id
    `;
    return rows.length === 1;
  }

  async finish(appointment: DueCallAppointment, result: { deliveryId: string | null; reason: string | null }): Promise<void> {
    await this.db`
      UPDATE retell_followup_requests SET appointment_state = ${result.deliveryId ? 'reminded' : 'blocked'},
        reminder_delivery_id = ${result.deliveryId}::uuid,
        appointment_reason = ${result.reason}, reminder_lease_until = NULL, updated_at = now()
      WHERE pilot_quarantined_at IS NULL AND id = ${appointment.id}::uuid AND appointment_revision = ${appointment.revision}
        AND appointment_state = 'planned'
    `;
  }

  /**
   * Hands the prepared reminder to the system lane and takes it off the cron's claim. One statement: the job exists only
   * if this cron still holds the lease on this revision and the row moved to 'queued'. The job is idempotent on the
   * reminder's delivery key, so a crash cannot produce a second job or a second message.
   */
  async enqueue(appointment: DueCallAppointment, job: AppointmentReminderLaneJob): Promise<boolean> {
    const queued = await this.db<{ id: string }[]>`
      WITH moved AS (
        UPDATE retell_followup_requests SET appointment_state = 'queued', reminder_lease_until = NULL, updated_at = now()
        WHERE pilot_quarantined_at IS NULL AND id = ${appointment.id}::uuid AND appointment_revision = ${appointment.revision}
          AND appointment_state = 'planned' AND reminder_lease_until > now()
        RETURNING id
      )
      SELECT moved.id FROM moved, LATERAL studyx_private.whatsapp_system_enqueue(${appointment.workspace_id}::uuid,${job.wabaId},${job.phoneNumberId},
        ${appointment.contact_id}::uuid,'appointment_reminder',moved.id,${appointmentReminderKey(appointment.id, appointment.revision)},
        ${jsonbParam(this.db, job.payload)},${jsonbParam(this.db, { owner: 'meta', revision: job.revision })},
        ${job.composedAfter.toISOString()}::timestamptz,'none',NULL::timestamptz,${job.notAfter.toISOString()}::timestamptz)
    `;
    return queued.length === 1;
  }

  /** The lane handler's last look before sending: same revision still queued, not quarantined, no newer call, inside the pilot scope. */
  async stillQueued(id: string, revision: number): Promise<boolean> {
    await quarantinePilotEffectQueue(this.db, 'followup');
    const rows = await this.db<{ id: string }[]>`
      SELECT f.id FROM retell_followup_requests f
      JOIN call_sessions origin ON origin.id = f.call_id AND origin.contact_id = f.contact_id AND origin.workspace_id = f.workspace_id
      WHERE f.id = ${id}::uuid AND f.appointment_revision = ${revision} AND f.appointment_state = 'queued'
        AND f.pilot_quarantined_at IS NULL AND origin.pilot_quarantined_at IS NULL
        AND f.scheduled_at + make_interval(mins => ${CALL_APPOINTMENT_GRACE_MINUTES}) > now()
        AND NOT EXISTS (SELECT 1 FROM call_sessions newer WHERE newer.workspace_id = f.workspace_id
          AND newer.contact_id = f.contact_id AND newer.requested_at > origin.requested_at)
        AND studyx_private.whatsapp_pilot_conversation_allowed(f.workspace_id,f.contact_id,origin.conversation_id,${jsonbParam(this.db,loadWhatsAppPilotScope())},'followup')
    `;
    return rows.length === 1;
  }

  /** The lane's final word for a queued reminder. Idempotent: only a 'queued' row of this revision moves. */
  async settleQueued(id: string, revision: number, outcome: 'sent' | 'blocked' | 'cancelled' | 'expired', reason: string | null): Promise<void> {
    if (outcome === 'sent') {
      await this.db`
        UPDATE retell_followup_requests f SET reminder_lease_until = NULL, updated_at = now(),
          reminder_delivery_id = d.id, appointment_state = CASE WHEN d.id IS NULL THEN 'blocked' ELSE 'reminded' END,
          appointment_reason = CASE WHEN d.id IS NULL THEN 'NOT_SENT' ELSE NULL END
        FROM (SELECT (SELECT x.id FROM outbound_deliveries x WHERE x.contact_id = f2.contact_id AND x.channel = 'whatsapp'
            AND x.idempotency_key = ${appointmentReminderKey(id, revision)} AND x.state IN ('submitted','delivered')
            ORDER BY x.created_at DESC LIMIT 1) AS id FROM retell_followup_requests f2 WHERE f2.id = ${id}::uuid) d
        WHERE f.pilot_quarantined_at IS NULL AND f.id = ${id}::uuid AND f.appointment_revision = ${revision} AND f.appointment_state = 'queued'
      `;
    } else {
      await this.db`
        UPDATE retell_followup_requests SET appointment_state = ${outcome}, appointment_reason = ${reason},
          reminder_lease_until = NULL, updated_at = now()
        WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND appointment_revision = ${revision} AND appointment_state = 'queued'
      `;
    }
  }
}
