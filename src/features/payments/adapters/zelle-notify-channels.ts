import { zelleEmailChannelConfigured, zelleTelegramChannelConfigured } from '../domain/zelle';

type Env = Readonly<Record<string, string | undefined>>;

export interface ZelleNotificationMessage {
  readonly from?: string;
  readonly to?: string;
  readonly subject: string;
  readonly text: string;
  /** Stable per payment: lets Resend drop a repeated send after a crash. */
  readonly idempotency_key: string;
}

export interface ZelleChannelResult {
  readonly email: 'sent' | 'skipped' | 'failed';
  readonly telegram: 'sent' | 'skipped' | 'failed';
  readonly error?: string;
}

export async function sendZelleEmail(message: ZelleNotificationMessage, env: Env, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
      'content-type': 'application/json',
      'idempotency-key': message.idempotency_key,
    },
    body: JSON.stringify({
      from: message.from ?? env.ZELLE_NOTIFY_FROM!.trim(),
      to: [message.to ?? env.ZELLE_NOTIFY_EMAIL!.trim()],
      subject: message.subject,
      text: message.text,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`RESEND_HTTP_${response.status}`);
  const result = await response.json() as { id?: unknown };
  if (typeof result.id !== 'string' || !result.id) throw new Error('RESEND_ACCEPTANCE_UNKNOWN');
  return result.id;
}

export async function sendZelleTelegram(text: string, env: Env, fetchImpl: typeof fetch): Promise<void> {
  const response = await fetchImpl(`https://api.telegram.org/bot${env.OPS_ALERT_TELEGRAM_BOT_TOKEN!.trim()}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.OPS_ALERT_TELEGRAM_CHAT_ID!.trim(), text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`TELEGRAM_HTTP_${response.status}`);
}

export { zelleEmailChannelConfigured, zelleTelegramChannelConfigured };
