import { after } from 'next/server';
import { metric } from '@vercel/functions';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { NextRequest, NextResponse } from 'next/server';
import {
  matchesWhatsAppSignature,
  matchesWhatsAppVerifyToken,
  readWhatsAppWebhookEvents,
  WHATSAPP_WEBHOOK_BODY_LIMIT,
} from '@/features/messaging/adapters/whatsapp-webhook';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { logger } from '@/lib/observability/structured-log';

// This switch enables capture only. Routing, replies, model work and business
// effects are deliberately independent of this endpoint.
function loadCaptureConfig() {
  if (process.env.STUDYX_WHATSAPP_CAPTURE_ENABLED !== 'true') return { kind: 'disabled' } as const;
  const appSecret = process.env.WHATSAPP_CLOUD_APP_SECRET?.trim();
  const verifyToken = process.env.WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN?.trim();
  const businessAccountId = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() ?? '';
  const phoneNumberId = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() ?? '';
  if (!appSecret || !verifyToken || !/^[0-9]{1,32}$/u.test(businessAccountId) || !/^[0-9]{1,32}$/u.test(phoneNumberId)) {
    return { kind: 'misconfigured' } as const;
  }
  try {
    const { workspaceSlug } = loadBusinessWorkspaceConfig();
    return { kind: 'ready', appSecret, verifyToken, workspaceSlug, account: { businessAccountId, phoneNumberId } } as const;
  } catch {
    return { kind: 'misconfigured' } as const;
  }
}

function reject(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
}

async function readBody(request: NextRequest): Promise<Buffer | null> {
  const size = Number(request.headers.get('content-length'));
  if (size > WHATSAPP_WEBHOOK_BODY_LIMIT) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > WHATSAPP_WEBHOOK_BODY_LIMIT) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function GET(request: NextRequest) {
  const config = loadCaptureConfig();
  if (config.kind === 'disabled') return reject('NOT_FOUND', 404);
  if (config.kind === 'misconfigured') return reject('WHATSAPP_CAPTURE_UNCONFIGURED', 503);
  const params = request.nextUrl.searchParams;
  const challenge = params.get('hub.challenge');
  const token = params.get('hub.verify_token');
  if (params.get('hub.mode') !== 'subscribe' || !challenge || challenge.length > 256
    || !token || !matchesWhatsAppVerifyToken(token, config.verifyToken)) return reject('FORBIDDEN', 403);
  return new NextResponse(challenge, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const started = Date.now();
  try {
  const config = loadCaptureConfig();
  if (config.kind === 'disabled') return reject('NOT_FOUND', 404);
  if (config.kind === 'misconfigured') return reject('WHATSAPP_CAPTURE_UNCONFIGURED', 503);
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature) return reject('INVALID_SIGNATURE', 401);
  let raw: Buffer | null;
  try { raw = await readBody(request); } catch { return reject('INVALID_BODY', 400); }
  if (!raw) return reject('BODY_TOO_LARGE', 413);
  if (!matchesWhatsAppSignature(raw, signature, config.appSecret)) return reject('INVALID_SIGNATURE', 401);

  let events: ReturnType<typeof readWhatsAppWebhookEvents>;
  try {
    const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    const invalid = { message: 0, status: 0 };
    events = readWhatsAppWebhookEvents(payload, config.account, kind => { invalid[kind]++; });
    // Only counts: nothing from the discarded item (provider ids, recipients, text) reaches the log.
    if (invalid.message + invalid.status > 0) logger.warn({ event: 'whatsapp.webhook.invalid_item_discarded',
      invalid_messages: invalid.message, invalid_statuses: invalid.status, captured_events: events.length });
  } catch {
    logger.warn({ event: 'whatsapp.webhook.invalid_payload' });
    return reject('INVALID_WHATSAPP_PAYLOAD', 400);
  }
  try {
    if (events.length > 0) {
      await captureWhatsAppWebhookBatch(config.workspaceSlug, config.account, events);
      // A message gets the full drain. Receipts get a short one: a call, a course bonus or material can be waiting on
      // delivery, so they must not wait for the minute cron, but they do not each launch a 45 s drain either.
      if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true') {
        const hasMessage = events.some(event => event.kind === 'message');
        after(async () => {
          try { await drainWhatsAppInbox(hasMessage ? { deadlineMs: 45_000, limit: 8 } : { deadlineMs: 10_000, limit: 4 }); }
          catch { logger.error({ event: 'whatsapp.inbox.wakeup_failed' }); }
        });
      }
    }
    return NextResponse.json({ received: true });
  } catch {
    // No provider payload, recipient or database error detail in logs.
    logger.error({ event: 'whatsapp.webhook.capture_failed', event_count: events.length });
    return reject('WHATSAPP_CAPTURE_UNAVAILABLE', 503);
  }
  } finally {
    metric('whatsapp.webhook.handler_ms', Date.now() - started, { operation: 'capture' });
    metric('whatsapp.webhook.invocations', 1, { operation: 'capture' });
  }
}
