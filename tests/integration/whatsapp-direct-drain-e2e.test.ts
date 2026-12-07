import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processCapture, processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';

// End to end through the bounded drain: durable capture -> drain -> real batch window (DB clock,
// never advanced by hand) -> real engine -> intercepted Meta transport. The recovery sweep is never run.
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const draft = 'Qué te gustaría lograr con lo que aprendas?';

type Transport = { requests: number; sends: number; instructions: string[]; failSends?: boolean };
function stubTransport(state: Transport) {
  vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(request instanceof Request ? request.url : String(request));
    if (target.href === 'https://api.deepseek.com/responses') {
      state.requests++;
      state.instructions.push(JSON.parse(String(init?.body)).instructions);
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [draft], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
        profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      }) }] }] });
    }
    if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
      const body = JSON.parse(String(init?.body));
      if (body.typing_indicator) return Response.json({ success: true });
      state.sends++;
      // Uncertain acknowledgement: the request may have reached Meta but no answer came back.
      if (state.failSends) throw new TypeError('fetch failed: socket hang up');
      return Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] });
    }
    throw new Error(`UNEXPECTED_EXTERNAL_TRANSPORT:${target.hostname}`);
  }));
}

run('direct WhatsApp end to end through the drain', () => {
  const slug = `direct-drain-${randomUUID()}`;
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  const jobs = () => new PostgresWhatsAppInboxJobs(db, { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
  const drain = (workerId: string) => drainWhatsAppInbox({ enabled: true, jobs: jobs(), workerId, deadlineMs: 45_000, processCapture, processStatus });

  async function capture(sender: string, text: string) {
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection']);
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: text } } } }], db);
    const [row] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    return row.id as string;
  }
  async function jobStates(captureIds: string[]) {
    const rows = await db`SELECT state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id = ANY(${captureIds}::uuid[])`;
    return rows.map(r => r.state as string);
  }

  beforeAll(async () => {
    db = openLocalTestDatabase();
    for (const [key, value] of Object.entries({ BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true',
      AGENT_A_ADVISOR_NAME: 'Emma', ORCHESTRATOR_API_KEY: 'fixture', ORCHESTRATOR_KEY_ID: 'fixture',
      STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture', DEEPSEEK_API_KEY: 'fixture',
      PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6', PAYMENT_LINK_CONTADO: 'https://example.test/1',
      WHATSAPP_CLOUD_ACCESS_TOKEN: 'fixture', WHATSAPP_CLOUD_PHONE_NUMBER_ID: account.phoneNumberId,
      WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: account.businessAccountId,
      WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0', GOOGLE_SHEETS_SPREADSHEET_ID: 'fixture-sheet', GOOGLE_SHEETS_TAB_NAME: 'Leads' })) vi.stubEnv(key, value);
    vi.stubEnv('GEMINI_API_KEY', undefined);
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Drain e2e','staging',${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas', aliases: ['ingles'] })})`;
    await new PostgresWhatsAppRouteStore(db).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
  });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  it('answers a single message once, with no other event and no sweep', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    const counts = await drain('single');
    expect(counts.waits).toBeGreaterThanOrEqual(1);
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(await jobStates([id])).toEqual(['completed']);
  }, 60_000);

  it('turns three rapid messages into one turn and one reply', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const ids = [await capture(sender, 'Hola'), await capture(sender, 'Me interesa inglés'), await capture(sender, 'Quiero aprender para mi trabajo')];
    await drain('burst');
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(transport.instructions[0]).toContain('Quiero aprender para mi trabajo');
    const batches = await db`SELECT DISTINCT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id = ANY(${ids}::uuid[])`;
    expect(batches).toHaveLength(1);
    expect(await jobStates(ids)).toEqual(['completed', 'completed', 'completed']);
    await drain('burst-replay');
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
  }, 60_000);

  it('recovers work held by a consumer that died, without another event or sweep', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    // A consumer claims with a short lease and dies before settling.
    const dead = await jobs().claim('dead-worker', 1_000);
    expect(dead?.captureId).toBe(id);
    await drain('survivor');
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(await jobStates([id])).toEqual(['completed']);
  }, 60_000);

  it('never resends after an uncertain acknowledgement', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [], failSends: true };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    await drain('uncertain');
    expect(transport.sends).toBe(1);
    transport.failSends = false;
    await drain('uncertain-retry');
    expect(transport.sends).toBe(1);
    expect(transport.requests).toBe(1);
    expect(await jobStates([id])).not.toEqual(['completed']);
  }, 120_000);
});
