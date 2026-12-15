import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const WHATSAPP_WEBHOOK_BODY_LIMIT = 4 * 1024 * 1024;

export type WhatsAppWebhookAccount = {
  businessAccountId: string;
  phoneNumberId: string;
};

export type WhatsAppWebhookEvent = {
  message_id: string;
  occurred_at: string;
} & (
  | { kind: 'message'; status: ''; payload: { message: Record<string, unknown>; contact?: Record<string, unknown> } }
  | { kind: 'status'; status: string; payload: Record<string, unknown> }
);

const identifier = z.string().min(1).max(512).regex(/^[!-~]+$/u);
const seconds = z.string().regex(/^[0-9]{1,10}$/u);
const eventBase = { id: identifier, timestamp: seconds };
const message = z.looseObject({ ...eventBase, type: identifier });
const status = z.looseObject({ ...eventBase, status: z.string().regex(/^[a-z_]{1,64}$/u) });
const record = z.record(z.string(), z.unknown());
const changeScope = z.object({ metadata: z.object({ phone_number_id: z.string().regex(/^[0-9]{1,32}$/u) }) });
const scopedChange = z.object({
  messaging_product: z.literal('whatsapp'),
  // Items are validated one by one so a malformed one cannot take its valid siblings down with it.
  messages: z.array(z.unknown()).default([]),
  statuses: z.array(z.unknown()).default([]),
  contacts: z.array(record).default([]),
});
const envelope = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.object({
    id: z.string().regex(/^[0-9]{1,32}$/u),
    changes: z.array(z.object({ field: z.string(), value: z.unknown() })),
  })),
});

export function matchesWhatsAppSignature(body: Buffer, signature: string | null, appSecret: string): boolean {
  if (!signature || !/^sha256=[0-9a-f]{64}$/iu.test(signature)) return false;
  const expected = createHmac('sha256', appSecret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function matchesWhatsAppVerifyToken(value: string, expected: string): boolean {
  const token = Buffer.from(value);
  const secret = Buffer.from(expected);
  return token.length === secret.length && timingSafeEqual(token, secret);
}

/** Preserve provider fields needed by later consumers, without storing unrelated contacts. */
export function readWhatsAppWebhookEvents(payload: unknown, account: WhatsAppWebhookAccount,
  onInvalidItem?: (kind: 'message' | 'status') => void): WhatsAppWebhookEvent[] {
  const events: WhatsAppWebhookEvent[] = [];
  for (const entry of envelope.parse(payload).entry) {
    if (entry.id !== account.businessAccountId) continue;
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      if (changeScope.parse(change.value).metadata.phone_number_id !== account.phoneNumberId) continue;
      const items = scopedChange.parse(change.value);
      const contactsByUser = new Map(items.contacts.filter(c => typeof c.user_id === 'string').map(c => [c.user_id, c]));
      const contactsByPhone = new Map(items.contacts.filter(c => typeof c.wa_id === 'string').map(c => [c.wa_id, c]));

      for (const raw of items.messages) {
        const parsed = message.safeParse(raw);
        if (!parsed.success) { onInvalidItem?.('message'); continue; }
        const item = parsed.data;
        const byUser = contactsByUser.get(item.from_user_id);
        const byPhone = contactsByPhone.get(item.from);
        const candidate = byUser ?? byPhone;
        const contact = candidate
          && !(typeof item.from_user_id === 'string' && typeof candidate.user_id === 'string' && candidate.user_id !== item.from_user_id)
          && !(typeof item.from === 'string' && typeof candidate.wa_id === 'string' && candidate.wa_id !== item.from)
          && !(byUser && byPhone && byUser !== byPhone)
          ? candidate : undefined;
        events.push({
          kind: 'message', message_id: item.id, status: '', occurred_at: new Date(Number(item.timestamp) * 1000).toISOString(),
          payload: { message: item, ...(contact ? { contact } : {}) },
        });
      }
      for (const raw of items.statuses) {
        const parsed = status.safeParse(raw);
        if (!parsed.success) { onInvalidItem?.('status'); continue; }
        const item = parsed.data;
        events.push({
          kind: 'status', message_id: item.id, status: item.status, occurred_at: new Date(Number(item.timestamp) * 1000).toISOString(),
          payload: item,
        });
      }
    }
  }
  return events;
}
