import { APPOINTMENT_TEMPLATE_TEXT, appointmentTemplateConfig } from '@/features/calls/domain/call-appointments';
import { AmbiguousChannelError, ConfirmedChannelError, type MessageChannel, type SendTextInput } from '../ports/message-channel';
import { classifyWhatsAppError } from './whatsapp-cloud.channel';
import type { AppointmentTemplateTarget } from './botpress-appointment-template.channel';

/** Only the explicitly configured parameterless appointment template is authorized. */
export class MetaAppointmentTemplateChannel implements MessageChannel {
  readonly channel = 'whatsapp' as const;
  readonly provider = 'whatsapp_cloud';
  readonly maxTextLength = 4096;
  readonly approvedOutsideWindowTemplate = true as const;
  readonly integrationId: string;
  constructor(private readonly config: { accessToken: string; phoneNumberId: string; graphApiVersion: string;
    integrationId: string; timeoutMs: number }, private readonly target: AppointmentTemplateTarget,
    private readonly transport: typeof fetch = fetch) { this.integrationId = config.integrationId; }
  async sendText(input: SendTextInput) {
    const approved = appointmentTemplateConfig();
    if (!approved || approved.name !== this.target.name || approved.language !== this.target.language
      || approved.botPhoneNumberId !== this.config.phoneNumberId || this.target.botPhoneNumberId !== this.config.phoneNumberId
      || input.text !== APPOINTMENT_TEMPLATE_TEXT || input.destination !== this.target.destination
      || input.destination !== this.target.userPhone.replace(/^\+/u, '') || !/^[1-9]\d{7,14}$/u.test(input.destination)) {
      throw new ConfirmedChannelError('config_error', 'APPOINTMENT_TEMPLATE_SCOPE_MISMATCH');
    }
    let response: Response;
    try {
      response = await this.transport(`https://graph.facebook.com/${this.config.graphApiVersion}/${this.config.phoneNumberId}/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${this.config.accessToken}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(this.config.timeoutMs), body: JSON.stringify({ messaging_product: 'whatsapp',
          to: input.destination, type: 'template', template: { name: approved.name, language: { code: approved.language } },
          biz_opaque_callback_data: input.correlationId }),
      });
    } catch { throw new AmbiguousChannelError('APPOINTMENT_TEMPLATE_TRANSPORT_AMBIGUOUS'); }
    const body = await response.json().catch(() => null) as { error?: { code?: number }; messages?: { id?: string }[] } | null;
    if (!response.ok || body?.error) {
      const code = body?.error?.code ?? response.status;
      throw new ConfirmedChannelError(classifyWhatsAppError(code), `WHATSAPP_${code}`);
    }
    const id = body?.messages?.[0]?.id;
    if (!id?.startsWith('wamid.')) throw new AmbiguousChannelError('APPOINTMENT_TEMPLATE_RECEIPT_UNCONFIRMED');
    return { providerMessageId: id, acceptedAt: new Date().toISOString() };
  }
}
