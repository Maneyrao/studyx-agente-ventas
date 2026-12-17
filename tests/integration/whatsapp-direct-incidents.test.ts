import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { sql } from '@/lib/db/orchestrator';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processCapture, processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { sweepStaleWhatsAppBatches } from '@/features/messaging/application/sweep-stale-whatsapp-batches';
import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';

// Production incidents of the direct Meta path, reproduced end to end through the real drain, engine and
// batch lifecycle. Only the two provider transports are intercepted.
const hooks = vi.hoisted(() => ({ beforeSend: undefined as undefined | ((input: { parts: { id: string }[] }) => Promise<void>) }));
vi.mock('@/features/messaging/adapters/whatsapp-direct-delivery', async importOriginal => {
  const real = await importOriginal<typeof import('@/features/messaging/adapters/whatsapp-direct-delivery')>();
  return { ...real, sendAuthorizedWhatsAppParts: async (...args: Parameters<typeof real.sendAuthorizedWhatsAppParts>) => {
    const hook = hooks.beforeSend; hooks.beforeSend = undefined;
    await hook?.(args[0]);
    return real.sendAuthorizedWhatsAppParts(...args);
  } };
});

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const draft = 'Qué te gustaría lograr con lo que aprendas?';

type Transport = { requests: number; sends: number; sendTimes: number[]; instructions: string[];
  /** Draft the stubbed DeepSeek always returns (defaults to a neutral question) and the texts WhatsApp received. */
  draft?: string; texts?: string[];
  gate?: Promise<void>; onFirstGeneration?: () => void };
function stubTransport(state: Transport) {
  vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(request instanceof Request ? request.url : String(request));
    if (target.href === 'https://api.deepseek.com/responses') {
      state.requests++;
      state.instructions.push(JSON.parse(String(init?.body)).instructions);
      if (state.requests === 1) { state.onFirstGeneration?.(); await state.gate; }
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [state.draft ?? draft], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
        profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      }) }] }] });
    }
    if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
      const body = JSON.parse(String(init?.body));
      if (body.typing_indicator) return Response.json({ success: true });
      state.sends++; state.sendTimes.push(Date.now()); state.texts?.push(String(body.text?.body ?? ''));
      return Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] });
    }
    throw new Error(`UNEXPECTED_EXTERNAL_TRANSPORT:${target.hostname}`);
  }));
}
const newTransport = (): Transport => ({ requests: 0, sends: 0, sendTimes: [], instructions: [] });

run('direct WhatsApp production incidents', () => {
  const slug = `direct-incidents-${randomUUID()}`;
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  const jobs = () => new PostgresWhatsAppInboxJobs(db, { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
  const drain = (workerId: string, deadlineMs = 45_000) =>
    drainWhatsAppInbox({ enabled: true, jobs: jobs(), workerId, deadlineMs, processCapture, processStatus });

  async function capture(sender: string, text: string) {
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+' + sender, ['turn', 'message', 'projection', 'media']);
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: text } } } }], db);
    const [row] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    return row.id as string;
  }
  async function batchOf(captureId: string) {
    const [row] = await db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${captureId}::uuid`;
    return row.direct_batch_id as string;
  }
  async function jobStates(captureIds: string[]) {
    const rows = await db`SELECT state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id = ANY(${captureIds}::uuid[])`;
    return rows.map(r => r.state as string);
  }
  const batchState = async (batchId: string) => (await db`SELECT state,last_error_code FROM inbound_batches WHERE id=${batchId}::uuid`)[0];
  const decisionsOf = (batchId: string) => db`SELECT d.reason_code,d.decision_kind FROM agent_decisions d
    JOIN messages m ON m.id=d.turn_id WHERE m.batch_id=${batchId}::uuid`;
  /** Claimed batches of this workspace that no pending/leased capture job can still finish. `captureIds`
   * narrows it to the scenario under test (E1-negative deliberately leaves its own batch behind). */
  const stuckClaimedBatches = async (captureIds?: string[]) => (await db`SELECT b.id FROM inbound_batches b
    JOIN conversations c ON c.id=b.conversation_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
    WHERE si.workspace_id=${workspaceId}::uuid AND b.state='claimed'
      AND (${captureIds ?? null}::uuid[] IS NULL OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox own
        WHERE own.id = ANY(${captureIds ?? null}::uuid[]) AND own.direct_batch_id=b.id))
      AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
        JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=e.id
        WHERE e.direct_batch_id=b.id AND j.state IN ('pending','leased'))`).map(r => r.id as string);
  const liveJobs = async (captureIds: string[]) => (await db`SELECT j.capture_id FROM studyx_private.whatsapp_inbox_jobs j
    WHERE j.capture_id = ANY(${captureIds}::uuid[]) AND j.state IN ('pending','leased')`).length;
  const senderOf = async (captureId: string) =>
    (await db`SELECT payload#>>'{message,from}' AS sender FROM studyx_private.whatsapp_webhook_inbox WHERE id=${captureId}::uuid`)[0].sender as string;
  const senderNumber = () => `1512${randomInt(10000000, 99999999)}`;

  /** Two captures, a blocked first generation, and a third capture that arrives meanwhile. */
  async function interruptedBurst(thirdCapture: (id: string) => Promise<void> = async () => {}) {
    const transport = newTransport();
    let release!: () => void;
    transport.gate = new Promise<void>(resolve => { release = resolve; });
    const generating = new Promise<void>(resolve => { transport.onFirstGeneration = resolve; });
    stubTransport(transport);
    const sender = senderNumber();
    const ids = [await capture(sender, 'Hola, buenas'), await capture(sender, 'Me interesa inglés')];
    const running = drain('burst', 45_000);
    await Promise.race([generating, new Promise((_, reject) => setTimeout(() => reject(new Error('FIRST_GENERATION_NEVER_STARTED')), 30_000))]);
    const interruptedAt = Date.now();
    ids.push(await capture(sender, 'Quiero aprender para mi trabajo'));
    await thirdCapture(ids[2]);
    release();
    await running;
    return { transport, ids, interruptedAt };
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
      VALUES(${slug},'Incidents','staging',${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas', aliases: ['ingles'] })})`;
    await new PostgresWhatsAppRouteStore(db).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
  });
  beforeEach(() => { hooks.beforeSend = undefined; });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  it('E1: a message that arrives while Emma generates supersedes the stale turn and is answered once, quickly', async () => {
    const { transport, ids, interruptedAt } = await interruptedBurst();
    const firstBatch = await batchOf(ids[0]);
    expect(await batchState(firstBatch)).toMatchObject({ state: 'completed' });
    expect((await decisionsOf(firstBatch)).map(d => d.reason_code)).toContain('SUPERSEDED_BY_NEWER_INBOUND');
    expect(transport.sends).toBe(1);
    expect(transport.requests).toBe(2);
    expect(transport.sendTimes[0] - interruptedAt).toBeLessThan(20_000);
    expect(transport.instructions[1]).toContain('Hola, buenas');
    expect(await liveJobs(ids)).toBe(0);
    expect(await jobStates(ids)).toEqual(['completed', 'completed', 'completed']);
    expect(await stuckClaimedBatches(ids)).toEqual([]);
  }, 60_000);

  it('E1-negative: a quarantined newer capture never silences the customer', async () => {
    const { ids } = await interruptedBurst(async id => {
      await db`UPDATE studyx_private.whatsapp_webhook_inbox SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_TEST'
        WHERE id=${id}::uuid`;
    });
    const firstBatch = await batchOf(ids[0]);
    expect((await decisionsOf(firstBatch)).map(d => d.reason_code)).not.toContain('SUPERSEDED_BY_NEWER_INBOUND');

    // Sweep: with no live job, no decision and no newer decided batch the claim is only counted, never touched.
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET state='held',lease_until=NULL,token=NULL WHERE capture_id = ANY(${ids}::uuid[])`;
    await db`UPDATE inbound_batches SET lease_until=now()-interval '1 second' WHERE id=${firstBatch}::uuid AND state='claimed'`;
    expect(await sweepStaleWhatsAppBatches({ workspaceId })).toEqual({ completed: 0, abandoned: 0, stuck: 1 });
    expect(await batchState(firstBatch)).toMatchObject({ state: 'claimed' });
    // Once a newer batch of the conversation has its decision, the stale claim is abandoned with a reason.
    stubTransport(newTransport());
    await capture(await senderOf(ids[0]), 'Sigo acá');
    await drain('negative-follow-up');
    expect(await sweepStaleWhatsAppBatches({ workspaceId })).toEqual({ completed: 0, abandoned: 1, stuck: 0 });
    expect(await batchState(firstBatch)).toEqual({ state: 'abandoned', last_error_code: 'SUPERSEDED_STALE_CLAIM' });
  }, 90_000);

  it('E2: a failed batch close after the commit still delivers once and the batch ends completed', async () => {
    const transport = newTransport();
    stubTransport(transport);
    vi.spyOn(orchestrationStore, 'completeBatchByDecision').mockRejectedValueOnce(new Error('CLOSE_FAILED_ONCE'));
    try {
      const sender = senderNumber();
      const ids = [await capture(sender, 'Hola'), await capture(sender, 'Me interesa inglés')];
      await drain('close-fails');
      expect(transport).toMatchObject({ requests: 1, sends: 1 });
      expect(await batchState(await batchOf(ids[0]))).toMatchObject({ state: 'completed' });
      expect(await liveJobs(ids)).toBe(0);
      expect(await stuckClaimedBatches(ids)).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  }, 60_000);

  it('a close that failed on the only job of a batch is completed by the sweep from the decision', async () => {
    const transport = newTransport();
    stubTransport(transport);
    vi.spyOn(orchestrationStore, 'completeBatchByDecision').mockRejectedValueOnce(new Error('CLOSE_FAILED_ONCE'));
    try {
      const id = await capture(senderNumber(), 'Me interesa inglés');
      await drain('close-fails-alone');
      expect(transport).toMatchObject({ requests: 1, sends: 1 });
      const batch = await batchOf(id);
      expect(await batchState(batch)).toMatchObject({ state: 'claimed' });
      await db`UPDATE inbound_batches SET lease_until=now()-interval '1 second' WHERE id=${batch}::uuid`;
      expect(await sweepStaleWhatsAppBatches({ workspaceId })).toMatchObject({ completed: 1 });
      expect(await batchState(batch)).toMatchObject({ state: 'completed' });
      expect(transport.sends).toBe(1);
    } finally { vi.restoreAllMocks(); }
  }, 60_000);

  it('the sweep completes an actionable batch even when 51 older stuck claims exist, leaving them untouched', async () => {
    const transport = newTransport();
    stubTransport(transport);
    const stuckSender = senderNumber();
    const stuckCapture = await capture(stuckSender, 'Hola, queda sin decisión');
    await drain('stuck-base');
    const [base] = await db`SELECT b.conversation_id, b.contact_id, b.representative_turn_id FROM inbound_batches b
      JOIN studyx_private.whatsapp_webhook_inbox e ON e.direct_batch_id=b.id WHERE e.id=${stuckCapture}::uuid`;
    // 51 claims with no decision and no newer decided batch (created in the future), leases older than the completable one.
    const stuckIds = (await db`INSERT INTO inbound_batches(conversation_id,contact_id,state,due_at,hard_deadline_at,claim_token,claimed_by,
        claimed_at,lease_until,representative_turn_id,created_at)
      SELECT ${base.conversation_id}::uuid,${base.contact_id}::uuid,'claimed',now(),now(),gen_random_uuid(),'stuck-fixture',now(),
        now()-interval '2 hours'-(g||' seconds')::interval,${base.representative_turn_id}::uuid,now()+interval '1 day'+(g||' seconds')::interval
      FROM generate_series(1,51) g RETURNING id`).map(r => r.id as string);
    vi.spyOn(orchestrationStore, 'completeBatchByDecision').mockRejectedValueOnce(new Error('CLOSE_FAILED_ONCE'));
    try {
      const id = await capture(senderNumber(), 'Me interesa inglés');
      await drain('close-fails-with-stuck');
      const batch = await batchOf(id);
      await db`UPDATE inbound_batches SET lease_until=now()-interval '1 second' WHERE id=${batch}::uuid`;
      const counts = await sweepStaleWhatsAppBatches({ workspaceId });
      expect(counts).toMatchObject({ completed: 1, abandoned: 0 });
      expect(counts.stuck).toBeGreaterThanOrEqual(51);
      expect(await batchState(batch)).toMatchObject({ state: 'completed' });
      const untouched = await db`SELECT 1 FROM inbound_batches WHERE id = ANY(${stuckIds}::uuid[]) AND state='claimed'`;
      expect(untouched).toHaveLength(51);
    } finally {
      vi.restoreAllMocks();
      await db`DELETE FROM inbound_batches WHERE id = ANY(${stuckIds}::uuid[])`;
    }
  }, 90_000);

  it('E5: a part held before sending because of a newer inbound is cancelled and never counted as sent', async () => {
    const transport = newTransport();
    stubTransport(transport);
    const sender = senderNumber();
    let held: { id: string; conversationId: string; contactId: string; decisionId: string } | undefined;
    hooks.beforeSend = async input => {
      const id = input.parts[0].id;
      const [row] = await db`SELECT od.conversation_id,od.contact_id,p.decision_id FROM outbound_deliveries od
        JOIN agent_decision_outbound_parts p ON p.message_id=od.message_id WHERE od.message_id=${id}::uuid`;
      held = { id, conversationId: row.conversation_id, contactId: row.contact_id, decisionId: row.decision_id };
      await db`INSERT INTO course_program_deliveries(workspace_id,conversation_id,contact_id,offering_code,asset_version,sha256,status,decision_id,outbound_message_id)
        VALUES(${workspaceId}::uuid,${held.conversationId}::uuid,${held.contactId}::uuid,'ingles_1',${'a'.repeat(12)},${'b'.repeat(64)},'pending',${held.decisionId}::uuid,${id}::uuid)`;
      await capture(sender, 'Una cosa más');
    };
    const first = await capture(sender, 'Me interesa inglés');
    await drain('held-before-send');
    expect(held).toBeDefined();
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_direct_attempts WHERE outbound_id=${held!.id}::uuid`).toHaveLength(0);
    const [delivery] = await db`SELECT state,last_error_code FROM outbound_deliveries WHERE message_id=${held!.id}::uuid`;
    expect(delivery).toMatchObject({ state: 'cancelled', last_error_code: 'NEWER_INBOUND' });
    const [intent] = await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE outbound_id=${held!.id}::uuid`;
    expect(intent.phase).toBe('settled');
    const [route] = await db`SELECT reservation_token FROM studyx_private.whatsapp_routes
      WHERE workspace_id=${workspaceId}::uuid AND phone_number_id=${account.phoneNumberId}`;
    expect(route.reservation_token).toBeNull();
    const [material] = await db`SELECT status FROM course_program_deliveries WHERE decision_id=${held!.decisionId}::uuid`;
    expect(material.status).toBe('failed');
    expect(first).toBeTruthy();
  }, 60_000);
  it('E3: a reserved checkout whose link was delivered is visible the next day, informationally and without its URL', async () => {
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT', 'test');
    vi.stubEnv('PAYMENT_LINK_SANDBOX_12M', 'https://buy.stripe.com/test_fixture12m');
    vi.stubEnv('PAYMENT_LINK_SANDBOX_6M', 'https://buy.stripe.com/test_fixture6m');
    vi.stubEnv('PAYMENT_LINK_SANDBOX_CONTADO', 'https://buy.stripe.com/test_fixturecontado');
    try {
      const [excel] = await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
        VALUES(${workspaceId}::uuid,'excel_integral','Excel Integral','course','active','Excel completo','fixed',360,'USD','custom',
          ${db.json({ classes: 20, modality: 'online' })},${db.json({ academy: 'Oficina' })}) RETURNING id`;
      const sender = senderNumber();
      stubTransport(newTransport());
      const first = await capture(sender, 'Hola, me interesa Excel Integral');
      await drain('e3-first');
      const [batch] = await db`SELECT conversation_id,contact_id FROM inbound_batches WHERE id=${await batchOf(first)}::uuid`;
      const [turn] = await db`SELECT id FROM messages WHERE batch_id=${await batchOf(first)}::uuid AND direction='inbound' ORDER BY conversation_seq LIMIT 1`;
      const checkoutUrl = `https://buy.stripe.com/test_${randomUUID()}`;
      // The link was delivered in the reply to that first turn: the payment key names the turn, as the real reservation does.
      await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
          idempotency_key,plan_code,source_conversation_id,checkout_url)
        VALUES(${workspaceId}::uuid,${batch.contact_id}::uuid,${excel.id}::uuid,'360.00','USD','reserved','stripe','test','payment',
          ${`agent-a-payment-link:${turn.id}`},'one_time',${batch.conversation_id}::uuid,${checkoutUrl})`;
      // Same sale, other environment, and a purchase of an unrelated contact conversation: neither may appear.
      await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
          idempotency_key,plan_code,source_conversation_id,checkout_url)
        VALUES(${workspaceId}::uuid,${batch.contact_id}::uuid,(SELECT id FROM offerings WHERE workspace_id=${workspaceId}::uuid AND code='ingles_1'),
          '360.00','USD','reserved','stripe','live','payment',${`live-${randomUUID()}`},'monthly_12',${batch.conversation_id}::uuid,${checkoutUrl + 'live'})`;
      const otherSender = senderNumber();
      stubTransport(newTransport());
      const other = await capture(otherSender, 'Hola');
      await drain('e3-other');
      const [otherBatch] = await db`SELECT conversation_id FROM inbound_batches WHERE id=${await batchOf(other)}::uuid`;
      await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
          idempotency_key,plan_code,source_conversation_id,checkout_url)
        VALUES(${workspaceId}::uuid,${batch.contact_id}::uuid,(SELECT id FROM offerings WHERE workspace_id=${workspaceId}::uuid AND code='ingles_1'),
          '360.00','USD','reserved','stripe','test','payment',${`unrelated-${randomUUID()}`},'monthly_6',${otherBatch.conversation_id}::uuid,${checkoutUrl + 'other'})`;
      // The conversation went idle: the planner resets its state to exploring after 24h.
      await db`UPDATE conversation_sales_context_states_v1 SET updated_at=now()-interval '25 hours' WHERE conversation_id=${batch.conversation_id}::uuid`;

      const transport = newTransport();
      stubTransport(transport);
      await capture(sender, 'Hola, me pasás el acceso?');
      await drain('e3-next-day');
      // The stub always returns the same draft, so a repeat-of-previous-reply repair may add a second call.
      expect(transport.requests).toBeGreaterThanOrEqual(1);
      const instructions = transport.instructions[0]!;
      const projected = JSON.parse(/"open_purchases":(\[[^\]]*\])/u.exec(instructions)![1]!);
      expect(projected).toEqual([{ offering_code: 'excel_integral', offering_name: 'Excel Integral', plan_code: 'one_time',
        status: 'reserved', environment: 'test', link_delivered_at: expect.any(String), paid_at: null }]);
      expect(instructions).not.toContain('buy.stripe.com');
      expect(instructions).not.toContain(checkoutUrl);
      // The idle state went back to exploring; the durable purchase is read independently of it.
      expect(instructions).toMatch(/"stage":"exploring"/u);
    } finally { for (const key of ['PAYMENT_LINK_ENVIRONMENT', 'PAYMENT_LINK_SANDBOX_12M', 'PAYMENT_LINK_SANDBOX_6M', 'PAYMENT_LINK_SANDBOX_CONTADO']) vi.stubEnv(key, undefined); }
  }, 90_000);
  /** The workspace only exposes prices when its three canonical plans are configured; this file's base fixture has one. */
  async function withCanonicalPaymentPlans(body: () => Promise<void>) {
    const [before] = await db`SELECT metadata FROM workspaces WHERE id=${workspaceId}::uuid`;
    const link = (code: string) => `https://buy.stripe.com/test_${code}`;
    await db`UPDATE workspaces SET metadata=${db.json({ payment_options: [
      { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: link('m12') },
      { code: 'monthly_6', currency: 'USD', total_amount: '360.00', installments: 6, installment_amount: '60.00', payment_link: link('m6') },
      { code: 'one_time', currency: 'USD', total_amount: '360.00', installments: 1, installment_amount: '360.00', payment_link: link('one') },
    ] })} WHERE id=${workspaceId}::uuid`;
    try { await body(); } finally {
      await db`UPDATE workspaces SET metadata=${db.json(before.metadata)} WHERE id=${workspaceId}::uuid`;
    }
  }
  it('E4: a draft asserting an amount the customer wrote, with no authorized price to cite, never ends as «no te entendí» nor MODEL_UNAVAILABLE', async () => {
    const transport = { ...newTransport(), texts: [] as string[],
      draft: 'El plan de USD 25 incluye acceso completo al curso de Inglés 1.' };
    stubTransport(transport);
    const id = await capture(senderNumber(), 'Me dan detalles sobre el plan de USD 25?');
    await drain('e4-wrong-amount');
    const reasons = (await decisionsOf(await batchOf(id))).map(d => d.reason_code as string);
    expect(transport.sends).toBeGreaterThan(0);
    const delivered = transport.texts.join('\n');
    expect(delivered).not.toMatch(/no te entend/iu);
    expect(delivered).not.toMatch(/USD 25\b/u);
    expect(reasons).not.toContain('MODEL_UNAVAILABLE');
    expect(reasons).toContain('AGENT_A_VALIDATION_EXHAUSTED');
  }, 90_000);

  it('E4a: with the canonical plans configured the same draft is answered with the authorized price', async () => {
    await withCanonicalPaymentPlans(async () => {
      const transport = { ...newTransport(), texts: [] as string[],
        draft: 'El plan de USD 25 incluye acceso completo al curso de Inglés 1.' };
      stubTransport(transport);
      const id = await capture(senderNumber(), 'Me dan detalles sobre el plan de USD 25?');
      await drain('e4-plans');
      const delivered = transport.texts.join('\n');
      expect(delivered).not.toMatch(/no te entend/iu);
      expect(delivered).toMatch(/USD 360/u);
      expect(delivered).not.toMatch(/USD 25\b/u);
      expect((await decisionsOf(await batchOf(id))).map(d => d.reason_code)).not.toContain('MODEL_UNAVAILABLE');
    });
  }, 90_000);

  it('E4b: denying the amount the customer wrote and stating the authorized prices is accepted on the first generation', async () => {
    await withCanonicalPaymentPlans(async () => {
    const transport = { ...newTransport(), texts: [] as string[],
      draft: 'No tenemos un plan de USD 25; las opciones son 12 cuotas de USD 30 o un pago de USD 360.' };
    stubTransport(transport);
    const id = await capture(senderNumber(), 'Me dan detalles sobre el plan de USD 25?');
    await drain('e4-denial');
    expect(transport.requests).toBe(1);
    expect(transport.texts.join('\n')).toContain('No tenemos un plan de USD 25');
    expect((await decisionsOf(await batchOf(id))).map(d => d.reason_code)).not.toContain('MODEL_UNAVAILABLE');
    });
  }, 90_000);
});
