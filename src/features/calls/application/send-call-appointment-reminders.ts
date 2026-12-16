import { laneOn } from '@/features/messaging/domain/whatsapp-system-lane';
import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';
import { APPOINTMENT_TEMPLATE_TEXT, appointmentReminderKey, appointmentTemplateConfig } from '../domain/call-appointments';
import { buildAuthorizedEgress, verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import type { ManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import type { ComposePostCallFollowup } from '../ports/post-call-followup-composer';
import type { CronBudget } from '@/lib/cron/budget';
import type { AppointmentTemplateTarget } from '@/features/messaging/adapters/botpress-appointment-template.channel';

export interface DueCallAppointment {
  readonly id: string;
  readonly revision: number;
  readonly call_id: string;
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly conversation_id: string;
  readonly destination: string;
  readonly academy_name: string;
  readonly contact_name: string | null;
  readonly reminder_text: string | null;
  readonly use_template: boolean;
  readonly user_phone: string;
  readonly bot_phone_number_id: string;
  /** Set only when the number is owned by the direct (Meta) route: what a system job must pin. */
  readonly lane?: { revision: number; wabaId: string; phoneNumberId: string; notAfter: Date };
}

/** Everything the lane's handler needs to send what this cron composed. */
export type AppointmentReminderLanePayload = {
  destination: string; text: string; authorizedEgress: ReturnType<typeof buildAuthorizedEgress>;
  workspaceId: string; contactId: string; conversationId: string; revision: number;
  useTemplate: boolean; userPhone: string; botPhoneNumberId: string;
};
export type AppointmentReminderLaneJob = {
  wabaId: string; phoneNumberId: string; revision: number; payload: AppointmentReminderLanePayload;
  composedAfter: Date; notAfter: Date;
};
/** STUDYX_LANE_APPOINTMENT_REMINDER=true moves the send onto the per-chat system lane (Meta-owned routes only). */
const laneEnabled = () => laneOn('APPOINTMENT_REMINDER');

export interface CallAppointmentReminderStore {
  expire(): Promise<void>;
  claimDue(): Promise<DueCallAppointment[]>;
  prepare(appointment: DueCallAppointment, text: string): Promise<boolean>;
  finish(appointment: DueCallAppointment, result: { deliveryId: string | null; reason: string | null }): Promise<void>;
  /** Hand the prepared reminder to the system lane and mark it queued so this cron does not claim it again. */
  enqueue?(appointment: DueCallAppointment, job: AppointmentReminderLaneJob): Promise<boolean>;
}

/** Nothing is claimed with less than this left: composing plus sending can take ~30 s. */
export const REMINDER_CLAIM_RESERVE_MS = 20_000;
/** Kept free after any composer or sender call so the route can still answer. */
export const REMINDER_CALL_RESERVE_MS = 5_000;

/** A WhatsApp send is not started with less than this left. */
export const REMINDER_SEND_RESERVE_MS = 10_000;

/** Never places a call. Only returns a WhatsApp question with one idempotency key per revision. */
export async function sendCallAppointmentReminders(deps: {
  store: CallAppointmentReminderStore;
  compose: ComposePostCallFollowup;
  sender(destination: string, template?: AppointmentTemplateTarget): ManagedOutboundSender;
  template?: ReturnType<typeof appointmentTemplateConfig>;
  now?: () => Date;
  /** Absent: unbounded (tests, scripts). The cron route always passes its deadline. */
  budget?: CronBudget;
}): Promise<{ sent: number; blocked: number; retryable: number; queued?: number }> {
  const totals = { sent: 0, blocked: 0, retryable: 0 };
  const { budget } = deps;
  // A claim burns a 90 s lease and an attempt; never take work there is no time to finish.
  if (budget && !budget.hasBudget(REMINDER_CLAIM_RESERVE_MS)) return totals;
  const bounded = <T>(work: Promise<T>) => (budget ? budget.within(work, REMINDER_CALL_RESERVE_MS) : work);
  await deps.store.expire();
  const work = await deps.store.claimDue();
  const lane = laneEnabled();
  let queued = 0;
  await Promise.all(work.map(async (appointment) => {
    try {
      const template = appointment.use_template && deps.template?.botPhoneNumberId === appointment.bot_phone_number_id
        ? { ...deps.template, destination: appointment.destination, userPhone: appointment.user_phone } : undefined;
      if (appointment.use_template && !template) {
        await deps.store.finish(appointment, { deliveryId: null, reason: 'APPROVED_WHATSAPP_TEMPLATE_REQUIRED' });
        totals.blocked += 1;
        return;
      }
      // Taken before composing: anything the contact writes while the reminder is being composed makes it stale.
      const composedAfter = (deps.now ?? (() => new Date()))();
      const text = appointment.reminder_text ?? (template ? APPOINTMENT_TEMPLATE_TEXT : await bounded(deps.compose({
        brief: { schema_version: 1, scenario: 'appointment_availability', objective: 'confirm_appointment_availability',
          payment_state: 'not_applicable', allowed_next_steps: ['continue_chat'] },
        call: { call_id: appointment.call_id, status: 'completed', result: null,
          analysis_status: 'completed', disconnection_reason: null },
        context: {
          academy_name: appointment.academy_name,
          customer: { contact_intake: { nombre: appointment.contact_name?.trim().split(/\s+/u)[0] ?? null,
            apellido: null, correo: null, telefono: null } },
          selected_course: null, selected_payment_plan: null, history: [],
          call_context: { course_interest: null, conversation_summary: null }, analysis: null, failure_code: null,
        },
      })));
      const authorizedEgress = buildAuthorizedEgress({ content: text, authorized_urls: [], protected_facts: [] });
      if (!verifyAuthorizedEgress({content: text, manifest: authorizedEgress}).ok) throw new Error('UNSUPPORTED_REMINDER');
      if (!await deps.store.prepare(appointment, text)) return;
      if (lane && appointment.lane && deps.store.enqueue) {
        if (await deps.store.enqueue(appointment, { ...appointment.lane, composedAfter,
          payload: { destination: appointment.destination, text, authorizedEgress, workspaceId: appointment.workspace_id,
            contactId: appointment.contact_id, conversationId: appointment.conversation_id, revision: appointment.revision,
            useTemplate: appointment.use_template, userPhone: appointment.user_phone, botPhoneNumberId: appointment.bot_phone_number_id } })) queued += 1;
        return;
      }
      // The send itself is never abandoned mid-flight (its outcome would be unknown): without time, keep the lease.
      if (budget && !budget.hasBudget(REMINDER_SEND_RESERVE_MS)) { totals.retryable += 1; return; }
      const sent = await deps.sender(appointment.destination, template)({
        workspaceId: appointment.workspace_id, contactId: appointment.contact_id,
        conversationId: appointment.conversation_id, text, authorizedEgress,
        idempotencyKey: appointmentReminderKey(appointment.id, appointment.revision),
        preferredChannel: 'whatsapp', purpose: 'conversational',
      });
      if (isWhatsAppOperationalHold(sent.reason)) { totals.retryable += 1; return; }
      const deliveryId = sent.outcome === 'sent' && sent.channel === 'whatsapp' ? sent.deliveryId : null;
      if (sent.outcome === 'retryable' && sent.reason
        && /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING|DELIVERY_(?:IN_PROGRESS|LEASE_NOT_ACQUIRED))$/u.test(sent.reason)) {
        // Confirmed failure/no attempt: keep the lease, immutable copy and key.
        // An ambiguous provider send is *not* retried blindly.
        totals.retryable += 1;
        return;
      }
      await deps.store.finish(appointment, { deliveryId, reason: deliveryId ? null : sent.reason ?? 'NOT_SENT' });
      if (deliveryId) totals.sent += 1;
      else totals.blocked += 1;
    } catch {
      // Leave the bounded lease in place. A retry reuses the first authored text and the same send key.
      totals.retryable += 1;
    }
  }));
  return lane ? { ...totals, queued } : totals;
}
