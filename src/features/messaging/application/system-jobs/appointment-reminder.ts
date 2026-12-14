import type { AppointmentReminderLanePayload } from '@/features/calls/application/send-call-appointment-reminders';
import { isWhatsAppOperationalHold } from '../whatsapp-operational-hold';
import { systemJobHandlers, systemJobSettlers, type SystemJobHandler, type SystemJobSettler } from '../run-whatsapp-system-job';

// The database client is loaded on first use: importing this file only registers the handler.
const loadSql = async () => (await import('@/lib/db/orchestrator')).sql;
const loadStore = async () => new (await import('@/features/calls/adapters/postgres-call-appointments')).PostgresCallAppointmentReminders(await loadSql());

/** Provider refusals the cron has always treated as "try again" rather than final. */
const RETRYABLE = /^(?:BOTPRESS_HTTP_(?:429|5\d\d)|WHATSAPP_(?:429|4|80007|130429|131056|131048)|CONFIRMED_RETRY_PENDING|DELIVERY_(?:IN_PROGRESS|LEASE_NOT_ACQUIRED))$/u;
const NO_LONGER_QUEUED = 'CALL_APPOINTMENT_NO_LONGER_QUEUED';

/**
 * Sends the reminder the cron prepared, under the cron's own delivery key (exactly-once through the async dispatch
 * ledger), so running it twice after a crash never produces a second message.
 */
export const appointmentReminderHandler: SystemJobHandler = async (job) => {
  const payload = job.payload as AppointmentReminderLanePayload;
  // Cancelled, rescheduled, expired, quarantined or followed by a newer call since it was queued: nothing to send.
  if (!await (await loadStore()).stillQueued(job.ledgerId, payload.revision)) return { outcome: 'rejected_by_policy', reason: NO_LONGER_QUEUED };
  const { appointmentTemplateConfig } = await import('@/features/calls/domain/call-appointments');
  const config = appointmentTemplateConfig();
  const template = payload.useTemplate && config?.botPhoneNumberId === payload.botPhoneNumberId
    ? { ...config, destination: payload.destination, userPhone: payload.userPhone } : undefined;
  if (payload.useTemplate && !template) return { outcome: 'rejected_by_policy', reason: 'APPROVED_WHATSAPP_TEMPLATE_REQUIRED' };
  const { createManagedOutboundSender } = await import('../../adapters/managed-outbound');
  const result = await createManagedOutboundSender(await loadSql(), payload.destination, template, false, undefined, true)({
    workspaceId: payload.workspaceId, contactId: payload.contactId, conversationId: payload.conversationId,
    idempotencyKey: job.idempotencyKey, text: payload.text, authorizedEgress: payload.authorizedEgress,
    preferredChannel: 'whatsapp', purpose: 'conversational', leaseGuard: job.leaseOwned,
  });
  if (result.outcome === 'sent' && result.channel === 'whatsapp' && result.deliveryId) return { outcome: 'sent', reason: null };
  if (isWhatsAppOperationalHold(result.reason)) return { outcome: 'retryable', reason: result.reason };
  if (result.outcome === 'retryable' && result.reason && RETRYABLE.test(result.reason)) return { outcome: 'retryable', reason: result.reason };
  return { outcome: result.outcome === 'sent' || result.outcome === 'retryable' ? 'permanent' : result.outcome, reason: result.reason ?? 'NOT_SENT' };
};

/** Moves the appointment row out of 'queued' once the lane has decided. A retry (pending) leaves it queued. */
export const appointmentReminderSettler: SystemJobSettler = async (job, settlement) => {
  const revision = (job.payload as AppointmentReminderLanePayload).revision;
  const settle = async (outcome: 'sent' | 'blocked' | 'cancelled' | 'expired', reason: string | null) =>
    (await loadStore()).settleQueued(job.ledgerId, revision, outcome, reason);
  switch (settlement.classification) {
    case 'completed': return settle('sent', null);
    case 'superseded': return settle('cancelled', settlement.reason);
    case 'expired': return settle('expired', 'WINDOW_EXPIRED');
    // The row already left 'queued' (or the cron's expiry will close it): nothing of this job's to record.
    case 'failed_final': return settlement.reason === NO_LONGER_QUEUED ? undefined : settle('blocked', settlement.reason);
    default: return;
  }
};

systemJobHandlers.appointment_reminder = appointmentReminderHandler;
systemJobSettlers.appointment_reminder = appointmentReminderSettler;
