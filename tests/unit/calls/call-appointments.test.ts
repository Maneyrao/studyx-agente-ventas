import { describe, expect, it, vi } from 'vitest';
import { APPOINTMENT_TEMPLATE_TEXT, isLiveAppointmentAcceptance } from '@/features/calls/domain/call-appointments';
import { sendCallAppointmentReminders, type DueCallAppointment } from '@/features/calls/application/send-call-appointment-reminders';
import { BotpressAppointmentTemplateChannel } from '@/features/messaging/adapters/botpress-appointment-template.channel';
import { selectChannels } from '@/features/messaging/domain/channel-selection';

const appointment: DueCallAppointment = {
  id: 'appointment-1', revision: 1, call_id: 'call-1', workspace_id: 'workspace-1',
  contact_id: 'contact-1', conversation_id: 'conversation-1', destination: 'conv_botpress',
  academy_name: 'StudyX', contact_name: 'Gabriel', reminder_text: null,
  use_template: false, user_phone: '+5491100000000', bot_phone_number_id: '1234',
};
const copy = 'Hola, Gabi! Habíamos quedado en hablar ahora. Podés atender? Si preferís chat, seguimos por acá.';
const template = { name: 'confirmar_cita_studyx', language: 'es_AR', botPhoneNumberId: '1234' };

function harness(job: DueCallAppointment = appointment) {
  const store = {
    expire: vi.fn(async () => {}),
    claimDue: vi.fn(async () => [job]),
    prepare: vi.fn(async () => true),
    finish: vi.fn(async () => {}),
  };
  const compose = vi.fn(async () => copy);
  const send = vi.fn(async () => ({ outcome: 'sent' as const, channel: 'whatsapp' as const,
    deliveryId: 'delivery-1', providerMessageId: 'message-1', reason: null }));
  return { store, compose, send, sender: vi.fn(() => send) };
}

describe('scheduled call confirmation', () => {
  it.each([[], ['gracias'], ['prefiero por chat'], ['sí', 'mejor mañana'],
    ['llamame mañana'], ['llamame en una hora'], ['sí', 'ahora no'], ['no me contacten']].map(texts => ({ texts })))(
    'does not treat $texts as authority to dial', ({ texts }) => {
      expect(isLiveAppointmentAcceptance(texts)).toBe(false);
    },
  );

  it.each(['sí', 'dale', 'puedo atender ahora', 'sí, llamame', 'llámame ahora', 'por llamada'])(
    'recognizes fresh confirmation %j', (text) => expect(isLiveAppointmentAcceptance([text])).toBe(true),
  );

  it('generates the reminder using Emma and sends it only to the appointment conversation', async () => {
    const h = harness();
    expect(await sendCallAppointmentReminders(h)).toEqual({ sent: 1, blocked: 0, retryable: 0 });
    expect(h.compose).toHaveBeenCalledWith(expect.objectContaining({
      brief: expect.objectContaining({ scenario: 'appointment_availability' }),
    }));
    expect(h.sender).toHaveBeenCalledWith(appointment.destination, undefined);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      text: copy, idempotencyKey: 'call-appointment:appointment-1:1', preferredChannel: 'whatsapp',
    }));
    expect(h.store.finish).toHaveBeenCalledWith(appointment, { deliveryId: 'delivery-1', reason: null });
  });

  it('reuses the first copy on a retry and never sends if the revision lost its lease', async () => {
    const h = harness({ ...appointment, reminder_text: copy, revision: 2 });
    h.store.prepare.mockResolvedValueOnce(false);
    await sendCallAppointmentReminders(h);
    expect(h.compose).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('keeps a confirmed throttling failure retriable and does not repeat a possibly sent reminder', async () => {
    const h = harness();
    const sender = vi.fn(() => async () => ({
      outcome: 'retryable' as const, channel: 'whatsapp' as const, deliveryId: 'delivery-1',
      providerMessageId: null, reason: 'BOTPRESS_HTTP_429',
    }));
    expect(await sendCallAppointmentReminders({ ...h, sender }))
      .toEqual({ sent: 0, blocked: 0, retryable: 1 });
    expect(h.store.finish).not.toHaveBeenCalled();
    const ambiguous = vi.fn(() => async () => ({
      outcome: 'retryable' as const, channel: 'whatsapp' as const, deliveryId: 'delivery-1',
      providerMessageId: null, reason: 'APPOINTMENT_TEMPLATE_TRANSPORT_AMBIGUOUS',
    }));
    expect(await sendCallAppointmentReminders({ ...h, sender: ambiguous }))
      .toEqual({ sent: 0, blocked: 1, retryable: 0 });
    expect(h.store.finish).toHaveBeenCalledWith(appointment, {
      deliveryId: null, reason: 'APPOINTMENT_TEMPLATE_TRANSPORT_AMBIGUOUS',
    });
  });

  it('requires the approved template on this exact number when the window is closed', async () => {
    const job = { ...appointment, use_template: true };
    const h = harness(job);
    expect(await sendCallAppointmentReminders({ ...h, template: { ...template, botPhoneNumberId: '9999' } }))
      .toEqual({ sent: 0, blocked: 1, retryable: 0 });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.store.finish).toHaveBeenCalledWith(job, { deliveryId: null, reason: 'APPROVED_WHATSAPP_TEMPLATE_REQUIRED' });
    const ready = harness(job);
    await sendCallAppointmentReminders({ ...ready, template });
    expect(ready.compose).not.toHaveBeenCalled();
    expect(ready.send).toHaveBeenCalledWith(expect.objectContaining({ text: APPOINTMENT_TEMPLATE_TEXT }));
  });

  it('keeps the reply-window rule for all ordinary WhatsApp sends', () => {
    const identity = { channel: 'whatsapp' as const, lastSeenAt: '2026-12-03T10:00:00Z',
      provider: 'botpress', integrationId: 'integration-1', destination: 'conv_botpress' };
    const facts = { identities: [identity], replyWindowExpiresAt: {},
      configuredChannels: ['whatsapp' as const], preferenceOrder: ['whatsapp' as const], now: new Date('2026-12-04T10:00:00Z') };
    expect(selectChannels(facts)).toEqual([]);
    expect(selectChannels({ ...facts, approvedWhatsAppTemplate: true })).toEqual([identity]);
  });

  it('accepts an approved template only after the action returns the same conversation and message ID', async () => {
    const chat = () => Response.json({ conversation: { tags: {
      'whatsapp:botPhoneNumberId': '1234', 'whatsapp:userPhone': appointment.user_phone,
    } } });
    const transport = vi.fn(async () => chat());
    const channel = new BotpressAppointmentTemplateChannel({ apiUrl: 'https://botpress.example.test',
      botId: 'bot-test', token: 'test-token', timeoutMs: 5000 },
    { ...template, userPhone: appointment.user_phone, destination: appointment.destination }, transport);
    await expect(channel.sendText({ correlationId: 'trace', destination: appointment.destination, text: copy }))
      .rejects.toThrow('APPOINTMENT_TEMPLATE_SCOPE_MISMATCH');
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(Response.json({ conversation: { tags: {
      'whatsapp:botPhoneNumberId': '9999', 'whatsapp:userPhone': appointment.user_phone,
    } } }));
    await expect(channel.sendText({ correlationId: 'trace', destination: appointment.destination, text: APPOINTMENT_TEMPLATE_TEXT }))
      .rejects.toThrow('APPOINTMENT_TEMPLATE_CONVERSATION_UNVERIFIED');
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockResolvedValueOnce(chat()).mockResolvedValueOnce(Response.json({
      output: { conversationId: 'conv_botpress', messageId: 'botpress-1' },
    }));
    await expect(channel.sendText({ correlationId: 'trace', destination: appointment.destination, text: APPOINTMENT_TEMPLATE_TEXT }))
      .resolves.toMatchObject({ providerMessageId: 'botpress-1' });
    transport.mockResolvedValueOnce(chat())
      .mockResolvedValueOnce(Response.json({ output: { conversationId: 'unrelated', messageId: 'wrong' } }));
    await expect(channel.sendText({ correlationId: 'trace', destination: appointment.destination, text: APPOINTMENT_TEMPLATE_TEXT }))
      .rejects.toThrow('APPOINTMENT_TEMPLATE_RECEIPT_UNCONFIRMED');
  });
});
