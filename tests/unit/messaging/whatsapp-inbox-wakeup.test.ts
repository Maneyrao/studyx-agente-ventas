import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
const { capture, after, drain } = vi.hoisted(() => ({ capture: vi.fn(), after: vi.fn(), drain: vi.fn() }));
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), after }));
vi.mock('@/features/messaging/adapters/postgres-whatsapp-webhook-inbox', () => ({ captureWhatsAppWebhookBatch: capture }));
vi.mock('@/features/messaging/application/drain-whatsapp-inbox', () => ({ drainWhatsAppInbox: drain }));
import { POST } from '@/app/api/webhooks/whatsapp/route';
const textMessage = { id: 'wamid.wakeup', timestamp: '1796472000', type: 'text', from: '5491100012345', text: { body: 'Hola' } };
const deliveredStatus = { id: 'wamid.sent', timestamp: '1796472000', status: 'delivered', recipient_id: '5491100012345' };
function request(items: { messages?: unknown[]; statuses?: unknown[] } = { messages: [textMessage] }) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1000', changes: [{ field: 'messages',
    value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '2000' }, ...items } }] }] });
  vi.stubEnv('STUDYX_WHATSAPP_CAPTURE_ENABLED','true'); vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  vi.stubEnv('WHATSAPP_CLOUD_APP_SECRET','test-secret'); vi.stubEnv('WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN','verify');
  vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID','1000'); vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID','2000');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG','studyx');
  return new NextRequest('https://example.com/api/webhooks/whatsapp', { method:'POST', body:raw,
    headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256','test-secret').update(raw).digest('hex')}` } });
}
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe('post-commit inbox wakeup', () => {
  it('schedules after only once durable capture resolves', async () => {
    let commit!: () => void;
    capture.mockReturnValueOnce(new Promise<void>(resolve => { commit=resolve; }));
    const response = POST(request());
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    expect(after).not.toHaveBeenCalled(); commit();
    expect((await response).status).toBe(200); expect(after).toHaveBeenCalledOnce();
    await after.mock.calls[0][0](); expect(drain).toHaveBeenCalledOnce();
  });
  it('does not schedule or acknowledge a failed capture', async () => {
    capture.mockRejectedValueOnce(new Error('db unavailable'));
    expect((await POST(request())).status).toBe(503); expect(after).not.toHaveBeenCalled();
  });
  it('wakes only a short drain for a statuses-only webhook (a call or bonus may wait on the receipt)', async () => {
    capture.mockResolvedValueOnce(undefined);
    expect((await POST(request({ statuses: [deliveredStatus] }))).status).toBe(200);
    expect(capture).toHaveBeenCalledOnce(); expect(after).toHaveBeenCalledOnce();
    await after.mock.calls[0][0]();
    expect(drain).toHaveBeenCalledWith({ deadlineMs: 10_000, limit: 4 });
  });
  it('still wakes a drain when a webhook mixes statuses with a message', async () => {
    capture.mockResolvedValueOnce(undefined);
    expect((await POST(request({ statuses: [deliveredStatus], messages: [textMessage] }))).status).toBe(200);
    expect(after).toHaveBeenCalledOnce();
  });
  it('capture-only mode never wakes a pilot job', async () => {
    const req = request(); vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false'); capture.mockResolvedValueOnce(undefined);
    expect((await POST(req)).status).toBe(200); expect(after).not.toHaveBeenCalled();
  });
});
