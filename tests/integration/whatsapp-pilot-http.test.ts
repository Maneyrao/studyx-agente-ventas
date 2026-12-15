import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/webhooks/whatsapp/route';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';

const deferred = vi.hoisted(() => ({ work: [] as (() => Promise<void>)[] }));
vi.mock('next/server', async importOriginal => ({ ...await importOriginal<typeof import('next/server')>(),
  after: (work: () => Promise<void>) => { deferred.work.push(work); } }));
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const endpoint = 'http://127.0.0.1/api/webhooks/whatsapp';
const secret = 'synthetic-http-signature-key';
const verification = 'synthetic-http-verification-token';
const reply = 'Qué te gustaría lograr con lo que aprendas?';

run('signed pilot HTTP handler through deferred real drain', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string, slug: string, waba: string, number: string, sender: string;
  let models: number, messages: number, typing: number, firstCaptureMs: number, firstReplyMs: number;
  const providerIds: string[] = [];
  const payload = (id: string, status?: 'read' | 'delivered', timestamp = Math.floor(Date.now() / 1000)) => ({
    object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: number },
      ...(status ? { statuses: [{ id, status, recipient_id: sender, timestamp: String(timestamp) }] }
        : { messages: [{ id, from: sender, timestamp: String(timestamp), type: 'text', text: { body: 'Hola' } }] }),
    } }] }],
  });
  const post = (body: unknown, signatureBody?: string) => {
    const raw = JSON.stringify(body, null, 2);
    const signature = createHmac('sha256', secret).update(signatureBody ?? raw).digest('hex');
    return POST(new NextRequest(endpoint, { method: 'POST', body: raw,
      headers: { 'x-hub-signature-256': `sha256=${signature}` } }));
  };
  const flush = async () => { while (deferred.work.length) await deferred.work.shift()!(); };
  // A statuses-only webhook wakes nothing (C-18); the recovery sweep settles receipts, so the test runs the same drain it runs.
  const sweep = async () => { expect(deferred.work).toHaveLength(0); await drainWhatsAppInbox({ deadlineMs: 45_000, limit: 8 }); };
  beforeAll(() => { db = openLocalTestDatabase(); });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db.end(); await sql.end(); });
  beforeEach(async () => {
    deferred.work.length = 0; models = 0; messages = 0; typing = 0; providerIds.length = 0;
    slug = `http-pilot-${randomUUID()}`; waba = String(randomInt(100000, 999999)); number = String(randomInt(100000, 999999));
    sender = `1514${randomInt(10000000, 99999999)}`;
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Synthetic HTTP pilot','staging',${db.json({ payment_options: [{ code: 'monthly_12', currency: 'USD',
        total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' }] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas' })})`;
    await new PostgresWhatsAppRouteStore(db).create({ workspaceId, wabaId: waba, phoneNumberId: number }, 'meta');
    const settings = { BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true', STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      WHATSAPP_CLOUD_APP_SECRET: secret, WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN: verification,
      WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: waba, WHATSAPP_CLOUD_PHONE_NUMBER_ID: number,
      WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v26.0', WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic-cloud-token',
      AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true', AGENT_A_ADVISOR_NAME: 'Emma',
      ORCHESTRATOR_API_KEY: 'synthetic', ORCHESTRATOR_KEY_ID: 'synthetic', STUDYX_SIGNING_SECRET: 'synthetic', CRON_SECRET: 'synthetic',
      DEEPSEEK_API_KEY: 'synthetic-model-key', PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6',
      PAYMENT_LINK_CONTADO: 'https://example.test/1', STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify({ workspaceId, wabaId: waba,
        phoneNumberId: number, participantPhoneE164: `+${sender}`, allowedEffects: ['turn', 'message', 'media'] }) };
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    vi.stubEnv('GEMINI_API_KEY', undefined);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (target.href === 'https://api.deepseek.com/responses') {
        models++;
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ schema_version: 1,
          move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
          response: { messages: [reply], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
          profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null }) }] }] });
      }
      if (target.href === `https://graph.facebook.com/v26.0/${number}/messages`) {
        const body = JSON.parse(String(init?.body));
        if (body.typing_indicator) { typing++; return Response.json({ success: true }); }
        expect(body.to).toBe(sender); expect(body.type).toBe('text'); messages++;
        const id = `wamid.http.${randomUUID()}`; providerIds.push(id);
        return Response.json({ messages: [{ id }] });
      }
      throw new Error('UNEXPECTED_HTTP_PILOT_TRANSPORT');
    }));
  });
  it('returns 404 while capture is off', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_CAPTURE_ENABLED', 'false');
    expect((await GET(new NextRequest(endpoint))).status).toBe(404); expect((await post(payload(randomUUID()))).status).toBe(404);
  });
  it('returns 503 for incomplete configuration', async () => {
    vi.stubEnv('WHATSAPP_CLOUD_APP_SECRET', ''); expect((await GET(new NextRequest(endpoint))).status).toBe(503);
    expect((await post(payload(randomUUID()))).status).toBe(503);
  });
  it('echoes the exact authorized challenge and rejects a wrong token', async () => {
    const query = `?hub.mode=subscribe&hub.challenge=000123&hub.verify_token=${verification}`;
    const response = await GET(new NextRequest(endpoint + query)); expect(response.status).toBe(200); expect(await response.text()).toBe('000123');
    expect((await GET(new NextRequest(endpoint + query.replace(verification, 'wrong')))).status).toBe(403);
  });
  it('rejects a signature over reserialized bytes without persistence', async () => {
    const body = payload(`wamid.${randomUUID()}`); expect((await post(body, JSON.stringify(body))).status).toBe(401);
    expect(await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`).toHaveLength(0);
    expect(deferred.work).toHaveLength(0);
  });
  it('ignores foreign accounts and business numbers without sales jobs', async () => {
    const foreign = payload(`wamid.${randomUUID()}`); foreign.entry[0].id = waba + '9';
    expect((await post(foreign)).status).toBe(200);
    const other = payload(`wamid.${randomUUID()}`); other.entry[0].changes[0].value.metadata.phone_number_id = number + '9';
    expect((await post(other)).status).toBe(200); expect(deferred.work).toHaveLength(0);
    expect(await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`).toHaveLength(0);
  });
  it('captures without consuming while direct reply is off', async () => {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'false'); const id = `wamid.${randomUUID()}`;
    expect((await post(payload(id))).status).toBe(200);
    expect(await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`).toHaveLength(1);
    expect(deferred.work).toHaveLength(0); expect(models).toBe(0); expect(messages).toBe(0);
  });
  it.each(['pilot', 'public'])('%s signed Hello persists before 200, replies once and keeps monotonic receipts', async mode => {
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', String(mode === 'public'));
    if (mode === 'public') {
      vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ workspaceId, wabaId: waba,
        phoneNumberId: number, mode, allowedEffects: ['turn', 'message', 'media'] }));
    }
    const started = performance.now(), id = `wamid.${randomUUID()}`; const body = payload(id);
    const response = await post(body); firstCaptureMs = performance.now() - started;
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ received: true });
    expect(await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`).toHaveLength(1);
    expect(models).toBe(0); expect(messages).toBe(0); expect(deferred.work).toHaveLength(1);
    await flush(); firstReplyMs = performance.now() - started;
    expect(models).toBe(1); expect(messages).toBe(1); expect(typing).toBeGreaterThan(0);
    const [attempt] = await db`SELECT outbound_id FROM studyx_private.whatsapp_direct_attempts WHERE provider_message_id=${providerIds[0]}`;
    expect(attempt).toBeTruthy();
    await post(body); await flush(); expect(models).toBe(1); expect(messages).toBe(1);
    const stamp = Math.floor(Date.now() / 1000); const read = payload(providerIds[0], 'read', stamp);
    await post(read); await sweep(); await post(read); await sweep();
    await post(payload(providerIds[0], 'delivered', stamp - 1)); await sweep();
    expect((await db`SELECT state FROM outbound_deliveries WHERE message_id=${attempt.outbound_id}::uuid`)[0].state).toBe('delivered');
    expect((await db`SELECT read_at IS NOT NULL AS was_read FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${attempt.outbound_id}::uuid`)[0].was_read).toBe(true);
    expect(models).toBe(1); expect(messages).toBe(1);
    console.info(JSON.stringify({ event: 'pilot.http.local_milestone', capture_ms: Math.round(firstCaptureMs), reply_ms: Math.round(firstReplyMs),
      logical_replies: messages, model_requests_intercepted: models, typing_requests: typing, receipts_monotonic: true }));
  }, 60_000);
});
