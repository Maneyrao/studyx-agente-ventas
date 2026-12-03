import { APPOINTMENT_TEMPLATE_TEXT } from '@/features/calls/domain/call-appointments';
import { AmbiguousChannelError, ConfirmedChannelError, type MessageChannel, type SendTextInput } from '../ports/message-channel';
import type { BotpressManagedChannelConfig } from './botpress-managed.channel';

export interface AppointmentTemplateTarget {
  readonly destination: string;
  readonly userPhone: string;
  readonly botPhoneNumberId: string;
  readonly name: string;
  readonly language: string;
}

/** Only this appointment template, on the same registered bot and existing WhatsApp conversation. */
export class BotpressAppointmentTemplateChannel implements MessageChannel {
  readonly channel = 'whatsapp' as const;
  readonly provider = 'botpress';
  readonly maxTextLength = 4096;
  readonly approvedOutsideWindowTemplate = true as const;
  readonly integrationId: string;

  constructor(private readonly config: BotpressManagedChannelConfig, private readonly target: AppointmentTemplateTarget,
    private readonly transport: typeof fetch = fetch) {
    this.integrationId = `botpress:${config.botId}`;
  }

  async sendText(input: SendTextInput) {
    if (input.destination !== this.target.destination || input.text !== APPOINTMENT_TEMPLATE_TEXT
      || !/^\+[1-9]\d{7,14}$/u.test(this.target.userPhone)) {
      throw new ConfirmedChannelError('config_error', 'APPOINTMENT_TEMPLATE_SCOPE_MISMATCH');
    }
    const apiUrl = this.config.apiUrl.replace(/\/$/u, '');
    const headers = { authorization: `Bearer ${this.config.token}`, 'content-type': 'application/json',
      'x-bot-id': this.config.botId };
    // The integration's action can create a chat if its phone does not match.
    // Verify both tags on the actual chat before making the irreversible request.
    const conversation = await this.transport(`${apiUrl}/v1/chat/conversations/${encodeURIComponent(input.destination)}`, {
      headers, signal: AbortSignal.timeout(this.config.timeoutMs),
    }).then(async response => response.ok ? response.json() : null).catch(() => null) as
      { conversation?: { tags?: Record<string, string> } } | null;
    const tags = conversation?.conversation?.tags;
    if (tags?.['whatsapp:botPhoneNumberId'] !== this.target.botPhoneNumberId
      || tags?.['whatsapp:userPhone']?.replace(/\D/gu, '') !== this.target.userPhone.slice(1)) {
      throw new ConfirmedChannelError('config_error', 'APPOINTMENT_TEMPLATE_CONVERSATION_UNVERIFIED');
    }
    let response: Response;
    try {
      response = await this.transport(`${apiUrl}/v1/chat/actions`, {
        method: 'POST',
        headers: { ...headers, 'x-integration-alias': 'whatsapp' },
        body: JSON.stringify({ type: 'sendTemplateMessage', input: { conversation: {
          userPhone: this.target.userPhone, botPhoneNumberId: this.target.botPhoneNumberId,
          templateName: this.target.name, templateLanguage: this.target.language,
        } } }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      throw new AmbiguousChannelError('APPOINTMENT_TEMPLATE_TRANSPORT_AMBIGUOUS');
    }
    if (response.status === 401 || response.status === 403) {
      throw new ConfirmedChannelError('config_error', 'APPOINTMENT_TEMPLATE_NOT_AUTHORIZED');
    }
    if (!response.ok) throw new AmbiguousChannelError('APPOINTMENT_TEMPLATE_SEND_UNCONFIRMED');
    const body = await response.json().catch(() => null) as
      { output?: { conversationId?: unknown; messageId?: unknown } } | null;
    if (body?.output?.conversationId !== this.target.destination
      || typeof body.output.messageId !== 'string' || !body.output.messageId) {
      throw new AmbiguousChannelError('APPOINTMENT_TEMPLATE_RECEIPT_UNCONFIRMED');
    }
    // The integration returns its mirror message only after Meta accepts the template.
    return { providerMessageId: body.output.messageId, acceptedAt: new Date().toISOString() };
  }
}
