import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/webhooks/whatsapp/route';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { inspectLocalTestDatabaseUrl, openLocalTestDatabase } from '../helpers/db';

const localDatabase = inspectLocalTestDatabaseUrl(process.env.TEST_DATABASE_URL);

describe.skipIf(!localDatabase.allowed)('direct WhatsApp inbox in Postgres', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `whatsapp-inbox-${randomUUID()}`;
  const account = { businessAccountId: '1000', phoneNumberId: '2000' };
  const message = {
    kind: 'message', message_id: `wamid.${randomUUID()}`, status: '', occurred_at: '2026-12-05T12:00:00.000Z',
    payload: { message: { text: { body: 'Original' } } },
  } as const;
  const delivered = {
    kind: 'status', message_id: message.message_id, status: 'delivered', occurred_at: message.occurred_at,
    payload: { status: 'delivered' },
  } as const;

  beforeAll(async () => {
    db = openLocalTestDatabase();
    await db`INSERT INTO public.workspaces (slug, display_name, status) VALUES (${slug}, 'Inbox test', 'active')`;
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db`DELETE FROM public.workspaces WHERE slug = ${slug}`;
    } finally {
      await db.end({ timeout: 5 });
    }
  });

  it('persists every distinct event once across concurrent webhook retries', async () => {
    const second = openLocalTestDatabase();
    try {
      const batch = [message, delivered, { ...delivered, status: 'read', payload: { status: 'read' } }];
      await Promise.all([
        captureWhatsAppWebhookBatch(slug, account, [...batch, message], db),
        captureWhatsAppWebhookBatch(slug, account, batch, second),
      ]);
      await captureWhatsAppWebhookBatch(slug, account, [{
        ...message, occurred_at: '2026-12-05T12:00:05.000Z', payload: { message: { text: { body: 'Replay' } } },
      }], db);

      const records = await db`
        SELECT kind, status, payload FROM studyx_private.whatsapp_webhook_inbox
        WHERE business_account_id = '1000' AND phone_number_id = '2000' AND message_id = ${message.message_id}
        ORDER BY kind, status
      `;
      expect([...records]).toEqual([
        { kind: 'message', status: '', payload: { message: { text: { body: 'Original' } } } },
        { kind: 'status', status: 'delivered', payload: { status: 'delivered' } },
        { kind: 'status', status: 'read', payload: { status: 'read' } },
      ]);
    } finally {
      await second.end({ timeout: 5 });
    }
  });

  it('commits no partial batch when one insert violates the database contract', async () => {
    const messageId = `wamid.${randomUUID()}`;
    const first = { ...message, message_id: messageId };
    const invalid = { ...first, message_id: '' };
    await expect(captureWhatsAppWebhookBatch(slug, account, [first, invalid], db)).rejects.toThrow();
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${messageId}`).toHaveLength(0);
  });

  it('does not commit events for an unknown workspace', async () => {
    await expect(captureWhatsAppWebhookBatch('unknown-workspace-whatsapp-inbox', account, [message], db))
      .rejects.toThrow('WHATSAPP_CAPTURE_WORKSPACE_UNAVAILABLE');
  });

  it('acknowledges a signed HTTP callback only after its event is in the inbox', async () => {
    const appSecret = 'synthetic-meta-app-secret';
    const id = `wamid.${randomUUID()}`;
    vi.stubEnv('STUDYX_WHATSAPP_CAPTURE_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CLOUD_APP_SECRET', appSecret);
    vi.stubEnv('WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN', 'synthetic-verify-token');
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', account.businessAccountId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', account.phoneNumberId);
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    const raw = JSON.stringify({
      object: 'whatsapp_business_account', entry: [{ id: account.businessAccountId, changes: [{
        field: 'messages', value: {
          messaging_product: 'whatsapp', metadata: { phone_number_id: account.phoneNumberId },
          messages: [{ id, timestamp: '1796472000', type: 'audio', from_user_id: 'US.synthetic', audio: { id: '1234' } }],
        },
      }] }],
    });
    const signature = `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;
    const request = () => new NextRequest('https://studyx.example/api/webhooks/whatsapp', {
      method: 'POST', headers: { 'x-hub-signature-256': signature }, body: raw,
    });
    try {
      expect((await POST(request())).status).toBe(200);
      expect((await POST(request())).status).toBe(200);
      const stored = await db`SELECT payload->'message'->'audio' AS audio FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${id}`;
      expect([...stored]).toEqual([{ audio: { id: '1234' } }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lets the orchestrator write but gives public client roles no access', async () => {
    const [grants] = await db`SELECT
      has_table_privilege('orchestrator_role', 'studyx_private.whatsapp_webhook_inbox', 'INSERT') AS allowed,
      has_table_privilege('orchestrator_role', 'studyx_private.whatsapp_webhook_inbox', 'DELETE') AS delete_allowed,
      has_table_privilege('anon', 'studyx_private.whatsapp_webhook_inbox', 'SELECT') AS anon_allowed,
      has_table_privilege('authenticated', 'studyx_private.whatsapp_webhook_inbox', 'SELECT') AS authenticated_allowed`;
    expect(grants).toEqual({ allowed: true, delete_allowed: false, anon_allowed: false, authenticated_allowed: false });
    const privateId = `wamid.${randomUUID()}`;
    await db.begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      await captureWhatsAppWebhookBatch(slug, account, [{ ...message, message_id: privateId }], tx);
    });
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${privateId}`).toHaveLength(1);
  });
});
