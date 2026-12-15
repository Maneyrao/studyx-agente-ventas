import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/webhooks/whatsapp/route';

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('@/features/messaging/adapters/postgres-whatsapp-webhook-inbox', () => ({
  captureWhatsAppWebhookBatch: capture,
}));

const url = 'https://studyx.example/api/webhooks/whatsapp';
const appSecret = 'synthetic-meta-app-secret';
const verifyToken = 'synthetic-verification-token';
const message = {
  id: 'wamid.incoming', timestamp: '1796472000', type: 'text',
  from_user_id: 'US.synthetic', text: { body: 'Información, por favor' },
  context: { id: 'wamid.original' }, referral: { source_id: 'synthetic-ad', ctwa_clid: 'synthetic-click' },
};
const contact = { user_id: 'US.synthetic', profile: { name: 'Prueba' } };
const status = {
  id: 'wamid.outgoing', timestamp: '1796472001', status: 'delivered', recipient_user_id: 'US.synthetic',
  pricing: { category: 'service', type: 'free_customer_service' },
};

function entry(items: Record<string, unknown>, accountId = '1000', phoneId = '2000') {
  return { id: accountId, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId }, ...items,
  } }] };
}

function body(...entries: ReturnType<typeof entry>[]) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: entries }, null, 2);
}

function post(raw: string, signedBody = raw, secret = appSecret) {
  const signature = createHmac('sha256', secret).update(signedBody).digest('hex');
  return new NextRequest(url, { method: 'POST', headers: { 'x-hub-signature-256': `sha256=${signature}` }, body: raw });
}

beforeEach(() => {
  vi.stubEnv('STUDYX_WHATSAPP_CAPTURE_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CLOUD_APP_SECRET', appSecret);
  vi.stubEnv('WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN', verifyToken);
  vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', '1000');
  vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '2000');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG', 'studyx-test');
  capture.mockReset();
  capture.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('direct WhatsApp webhook', () => {
  it('stays off unless capture is explicitly enabled', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_CAPTURE_ENABLED', 'false');
    expect((await GET(new NextRequest(`${url}?hub.mode=subscribe&hub.challenge=123&hub.verify_token=${verifyToken}`))).status).toBe(404);
    expect((await POST(post(body(entry({ messages: [message] }))))).status).toBe(404);
    expect(capture).not.toHaveBeenCalled();
  });

  it('returns the exact Meta challenge only for the configured token and mode', async () => {
    const response = await GET(new NextRequest(`${url}?hub.mode=subscribe&hub.challenge=0123&hub.verify_token=${verifyToken}`));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('0123');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await GET(new NextRequest(`${url}?hub.mode=subscribe&hub.challenge=123&hub.verify_token=other`))).status).toBe(403);
    expect((await GET(new NextRequest(`${url}?hub.mode=other&hub.challenge=123&hub.verify_token=${verifyToken}`))).status).toBe(403);
    expect(capture).not.toHaveBeenCalled();
  });

  it('rejects a signature that only matches a reserialized body', async () => {
    const raw = body(entry({ messages: [message] }));
    expect((await POST(post(raw, JSON.stringify(JSON.parse(raw))))).status).toBe(401);
    expect((await POST(new NextRequest(url, { method: 'POST', body: raw }))).status).toBe(401);
    expect(capture).not.toHaveBeenCalled();
  });

  it('requires an explicit destination before allowing a signed capture', async () => {
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', undefined);
    expect((await POST(post(body(entry({ messages: [message] }))))).status).toBe(503);
    expect(capture).not.toHaveBeenCalled();
  });

  it('saves in-scope messages, replies, referrals and separate statuses from a mixed batch', async () => {
    const read = { ...status, status: 'read' };
    const raw = body(
      entry({ messages: [message], statuses: [status, read], contacts: [
        { user_id: 'US.unrelated', profile: { name: 'Other' } }, contact,
      ] }),
      entry({ messages: [{ ...message, id: 'wamid.foreign-number' }] }, '1000', '9999'),
      entry({ messages: [{ ...message, id: 'wamid.foreign-account' }] }, '9999'),
    );
    expect((await POST(post(raw))).status).toBe(200);
    expect(capture).toHaveBeenCalledExactlyOnceWith('studyx-test', {
      businessAccountId: '1000', phoneNumberId: '2000',
    }, [
      { kind: 'message', message_id: 'wamid.incoming', status: '', occurred_at: '2026-12-05T12:00:00.000Z', payload: { message, contact } },
      { kind: 'status', message_id: 'wamid.outgoing', status: 'delivered', occurred_at: '2026-12-05T12:00:01.000Z', payload: status },
      { kind: 'status', message_id: 'wamid.outgoing', status: 'read', occurred_at: '2026-12-05T12:00:01.000Z', payload: read },
    ]);
  });

  it('acknowledges signed events for another account or phone without storing them', async () => {
    expect((await POST(post(body(entry({ messages: [message] }, '9999'), entry({ statuses: [status] }, '1000', '9999'))))).status).toBe(200);
    expect(capture).not.toHaveBeenCalled();
  });

  it('rejects invalid signed JSON', async () => {
    expect((await POST(post('this is not JSON'))).status).toBe(400);
    expect((await POST(post(JSON.stringify({ object: 'other', entry: [] })))).status).toBe(400);
    expect(capture).not.toHaveBeenCalled();
  });

  it('captures the valid items of a batch that also holds a malformed one and acknowledges it (C-20)', async () => {
    const response = await POST(post(body(entry({ messages: [message, { id: 'wamid.incomplete' }], statuses: [status, { id: 'wamid.nostatus', timestamp: 'x' }] }))));
    expect(response.status).toBe(200);
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][2].map((e: { message_id: string }) => e.message_id)).toEqual(['wamid.incoming', 'wamid.outgoing']);
  });

  it('acknowledges a batch whose only item is malformed without capturing', async () => {
    expect((await POST(post(body(entry({ messages: [{ id: 'wamid.incomplete' }] }))))).status).toBe(200);
    expect(capture).not.toHaveBeenCalled();
  });

  it('rejects an oversized streamed body before capture', async () => {
    expect((await POST(post('x'.repeat(4 * 1024 * 1024 + 1)))).status).toBe(413);
    expect(capture).not.toHaveBeenCalled();
  });

  it('does not acknowledge a valid batch if durable capture fails', async () => {
    capture.mockRejectedValueOnce(new Error('simulated failure at commit'));
    const response = await POST(post(body(entry({ messages: [message] }))));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'WHATSAPP_CAPTURE_UNAVAILABLE' });
  });
});
