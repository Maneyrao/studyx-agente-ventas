import {
  AmbiguousChannelError,
  ConfirmedChannelError,
  type ChannelFailureKind,
  type SendTextInput,
  type SendTextResult,
  type SendMediaInput,
  type WhatsAppMediaChannel,
} from '../ports/message-channel';

const WHATSAPP_MAX_TEXT_LENGTH = 4096;

/** Meta rejects a free-form message once the 24h service window has shut. */
export const WHATSAPP_WINDOW_CLOSED_CODE = 131047;

/**
 * Classification by numeric `error.code`.
 *
 * `error_subcode` is deprecated and absent from v16.0+ responses, so the
 * numeric code is the whole contract. Anything unlisted is treated as transient
 * rather than permanent: wrongly retiring a working identity costs a reachable
 * contact, while a needless retry costs one request.
 */
const PERMANENT_CODES = new Set([131026, 131021, 131051]);
const CONFIG_CODES = new Set([133010, 131031, 131042, 190, 100]);
const TRANSIENT_CODES = new Set([130429, 80007, 4, 131056, 131048, 131000]);

export function classifyWhatsAppError(code: number): ChannelFailureKind {
  if (code === WHATSAPP_WINDOW_CLOSED_CODE) return 'window_closed';
  if (PERMANENT_CODES.has(code)) return 'permanent';
  if (CONFIG_CODES.has(code)) return 'config_error';
  if (TRANSIENT_CODES.has(code)) return 'transient';
  return 'transient';
}

type WhatsAppEnvelope = {
  messages?: Array<{ id?: string }>;
  error?: { code?: number; message?: string; error_data?: { details?: string } };
};

export class WhatsAppCloudChannel implements WhatsAppMediaChannel {
  readonly channel = 'whatsapp' as const;
  readonly provider = 'whatsapp_cloud';
  readonly maxTextLength = WHATSAPP_MAX_TEXT_LENGTH;

  constructor(private readonly options: {
    accessToken: string;
    phoneNumberId: string;
    /** Pinned in configuration; bumping it is a reviewed decision. */
    graphApiVersion: string;
    integrationId: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
    now?: () => Date;
  }) {}

  get integrationId(): string {
    return this.options.integrationId;
  }

  async sendText(input: SendTextInput): Promise<SendTextResult> {
    if (input.text.length > this.maxTextLength) {
      throw new ConfirmedChannelError('config_error', 'WHATSAPP_TEXT_TOO_LONG');
    }

    return this.sendPayload(input.destination, { type: 'text', text: { preview_url: false, body: input.text } }, input.correlationId);
  }

  sendDocument(input: SendMediaInput): Promise<SendTextResult> { return this.sendMedia('document', input); }
  sendImage(input: SendMediaInput): Promise<SendTextResult> { return this.sendMedia('image', input); }

  private sendMedia(kind: 'document' | 'image', input: SendMediaInput): Promise<SendTextResult> {
    if ((input.mediaId ? !/^[0-9]{1,128}$/u.test(input.mediaId) || !!input.mediaUrl : !input.mediaUrl?.startsWith('https://')) || (input.caption?.length ?? 0) > 1024)
      throw new ConfirmedChannelError('config_error', 'WHATSAPP_INVALID_MEDIA');
    return this.sendPayload(input.destination, { type: kind, [kind]: {
      ...(input.mediaId ? { id: input.mediaId } : { link: input.mediaUrl }), ...(input.caption ? { caption: input.caption } : {}),
      ...(kind === 'document' && input.filename ? { filename: input.filename } : {}),
    } }, input.correlationId);
  }

  /** Best effort; deliberately never changes delivery state. */
  async signalTyping(inboundMessageId: string, signal?: AbortSignal): Promise<void> {
    if (!/^wamid\.[!-~]{1,506}$/u.test(inboundMessageId)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(3000, this.options.timeoutMs));
    try {
      await (this.options.fetchImpl ?? fetch)(`https://graph.facebook.com/${this.options.graphApiVersion}/${this.options.phoneNumberId}/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${this.options.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: inboundMessageId, typing_indicator: { type: 'text' } }),
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      });
    } catch { /* decoration must not delay a reply */ } finally { clearTimeout(timer); }
  }

  private async sendPayload(destination: string, body: Record<string, unknown>, correlationId: string): Promise<SendTextResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        `https://graph.facebook.com/${this.options.graphApiVersion}/${this.options.phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${this.options.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: destination,
            ...body, biz_opaque_callback_data: correlationId }),
          signal: controller.signal,
        },
      );

      const payload = await response.json().catch(() => ({})) as WhatsAppEnvelope;

      if (!response.ok || payload.error) {
        const code = payload.error?.code ?? response.status;
        const kind = classifyWhatsAppError(code);
        throw new ConfirmedChannelError(kind, `WHATSAPP_${code}`);
      }

      const messageId = payload.messages?.[0]?.id;
      if (typeof messageId !== 'string' || messageId.length === 0) {
        // A 200 we cannot read is not proof of anything either way.
        throw new AmbiguousChannelError('WHATSAPP_UNREADABLE_RESPONSE');
      }

      // `wamid.` is already globally unique, so unlike Telegram it needs no
      // composition to satisfy the ledger's uniqueness constraint.
      return {
        providerMessageId: messageId,
        acceptedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      };
    } catch (error) {
      if (error instanceof ConfirmedChannelError || error instanceof AmbiguousChannelError) throw error;
      // Timeout or transport failure: the message may already be on its way.
      throw new AmbiguousChannelError('WHATSAPP_SEND_AMBIGUOUS');
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Only while generating. Abort any in-flight refresh before the first outbound. */
export function startWhatsAppTyping(channel: WhatsAppMediaChannel,inboundMessageId:string,remainingMs=0,
  options:{isCurrent?:()=>Promise<boolean>;onRequest?:()=>void;onSignal?:(outcome:'ok'|'failed'|'cancelled',durationMs:number)=>void;pollEveryMs?:number}={}):()=>void {
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined,watch:ReturnType<typeof setInterval>|undefined,checking=false;
  const stop=()=>{clearTimeout(timer);clearInterval(watch);controller.abort();};
  const current=async()=>{
    if(controller.signal.aborted)return false;
    try {if(options.isCurrent&&!await options.isCurrent()){options.onSignal?.('cancelled',0);stop();return false;}}
    catch {options.onSignal?.('failed',0);stop();return false;}
    return !controller.signal.aborted;
  };
  const signal=async()=>{
    const at=performance.now();
    if(options.isCurrent&&!await current())return;
    if(controller.signal.aborted)return;
    try {options.onRequest?.();await channel.signalTyping(inboundMessageId,controller.signal);options.onSignal?.('ok',performance.now()-at);}
    catch {options.onSignal?.('failed',performance.now()-at);stop();return;}
    if(controller.signal.aborted)return;
    timer=setTimeout(()=>{void signal();},20_000);timer.unref?.();
  };
  if(options.isCurrent){
    watch=setInterval(()=>{if(checking||controller.signal.aborted)return;checking=true;void current().finally(()=>{checking=false;});},Math.max(250,options.pollEveryMs??1000));
    watch.unref?.();
  }
  if(remainingMs>0){timer=setTimeout(()=>{void signal();},remainingMs);timer.unref?.();}else void signal();
  return stop;
}
