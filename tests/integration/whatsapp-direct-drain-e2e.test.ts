import { NextRequest } from 'next/server';
import { GET as appointmentCron } from '@/app/api/cron/call-appointments/route';
import { sendSilenceOffers, claimSilenceOffers, queueSilenceOffer } from '@/features/conversation/application/silence-call-offers';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processSystem, systemJobHandlers } from '@/features/messaging/application/run-whatsapp-system-job';
import '@/features/messaging/application/system-jobs';
import * as turnPorts from '@/features/messaging/application/whatsapp-direct-turn-ports';
import { processCapture, processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';

// End to end through the bounded drain: durable capture -> drain -> real batch window (DB clock,
// never advanced by hand) -> real engine -> intercepted Meta transport. The recovery sweep is never run.
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const draft = 'Qué te gustaría lograr con lo que aprendas?';

type Transport = { typing?: { id: string; at: number; sends: number }[]; requests: number; sends: number; instructions: string[]; failSends?: boolean; failModel?: boolean; modelAt?: number[] };
function stubTransport(state: Transport) {
  vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(request instanceof Request ? request.url : String(request));
    if (target.href === 'https://api.deepseek.com/responses') {
      state.requests++;
      (state.modelAt ??= []).push(Date.now());
      if (state.failModel) throw new TypeError('fetch failed: model provider unreachable');
      state.instructions.push(JSON.parse(String(init?.body)).instructions);
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [draft], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
        profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      }) }] }] });
    }
    if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
      const body = JSON.parse(String(init?.body));
      if (body.typing_indicator) {
        (state.typing ??= []).push({ id: body.message_id, at: Date.now(), sends: state.sends });
        return Response.json({ success: true });
      }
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

  async function capture(sender: string, text: string, occurredAt = new Date().toISOString()) {
    if (process.env.STUDYX_WHATSAPP_PUBLIC_ENABLED !== 'true')
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection','media']);
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: occurredAt, payload: { message: { id: messageId, from: sender, type: 'text', text: { body: text } } } }], db);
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

  it('answers a burst with appointments enabled and leaves the shared connection usable', async () => {
    const previous = process.env.STUDYX_CALL_APPOINTMENTS_ENABLED;
    vi.stubEnv('STUDYX_CALL_APPOINTMENTS_ENABLED', 'true');
    try {
      const transport: Transport = { requests: 0, sends: 0, instructions: [] };
      stubTransport(transport);
      const sender = `1512${randomInt(10000000, 99999999)}`;
      const ids = [await capture(sender, 'buenas'), await capture(sender, 'quiero info')];
      expect(await drain('appointments-on')).toMatchObject({ failed: 0 });
      expect(transport).toMatchObject({ requests: 1, sends: 1 });
      expect(await jobStates(ids)).toEqual(['completed', 'completed']);
      expect((await sql`SELECT 1 AS alive`)[0].alive).toBe(1);
    } finally {
      vi.stubEnv('STUDYX_CALL_APPOINTMENTS_ENABLED', previous);
    }
  }, 20_000);

  it('answers a single message once, with no other event and no sweep', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    const counts = await drain('single');
    expect(counts.waits).toBeGreaterThanOrEqual(1);
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(await jobStates([id])).toEqual(['completed']);
  }, 60_000);

  it.each([false, true])('turns three rapid messages into one turn and one reply (out of order: %s)', async (reversed) => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const ids = [await capture(sender, 'Hola')];
    const running = drain('burst');
    await new Promise(resolve => setTimeout(resolve, 1700));
    ids.push(await capture(sender, 'Me interesa inglés'));
    await new Promise(resolve => setTimeout(resolve, 600));
    ids.push(await capture(sender, 'Quiero aprender para mi trabajo', new Date(Date.now() - (reversed ? 1000 : 0)).toISOString()));
    await running;
    const [latest] = await db`SELECT message_id,received_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${ids[2]}::uuid`;
    expect(transport.typing).toEqual([{ id: latest.message_id, at: expect.any(Number), sends: 0 }]);
    const delay = transport.typing![0].at - latest.received_at.getTime();
    expect(delay).toBeGreaterThanOrEqual(5000);
    expect(delay).toBeLessThan(7500);
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(transport.instructions[0]).toContain('Quiero aprender para mi trabajo');
    const batches = await db`SELECT DISTINCT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id = ANY(${ids}::uuid[])`;
    expect(batches).toHaveLength(1);
    expect(await jobStates(ids)).toEqual(['completed', 'completed', 'completed']);
    await drain('burst-replay');
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
  }, 60_000);

  it('a four message burst re-delivered by Meta with the same wamids is captured once and answered once', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const sender = `1512${randomInt(10000000, 99999999)}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+' + sender, ['turn', 'message', 'projection', 'media']);
    const events = ['Hola', 'Me interesa inglés', 'para mi trabajo', 'cuánto sale?'].map(text => {
      const id = `wamid.${randomUUID()}`;
      return { kind: 'message' as const, message_id: id, status: '' as const, occurred_at: new Date().toISOString(),
        payload: { message: { id, from: sender, type: 'text', text: { body: text } } } };
    });
    await captureWhatsAppWebhookBatch(slug, account, events, db);
    await captureWhatsAppWebhookBatch(slug, account, events, db);
    const rows = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ANY(${events.map(e => e.message_id)}::text[])`;
    expect(rows).toHaveLength(4);
    await drain('dup-burst');
    await captureWhatsAppWebhookBatch(slug, account, events, db);
    await drain('dup-burst-after');
    expect(transport).toMatchObject({ requests: 1, sends: 1 });
    expect(await jobStates(rows.map(r => r.id as string))).toEqual(['completed', 'completed', 'completed', 'completed']);
  }, 90_000);

  it('a sender other than the authorized one is quarantined before any turn, model call, send or contact', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const allowed = `1512${randomInt(10000000, 99999999)}`;
    const stranger = `1513${randomInt(10000000, 99999999)}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+' + allowed, ['turn', 'message', 'projection', 'media']);
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '' as const, occurred_at: new Date().toISOString(),
      payload: { message: { id: messageId, from: stranger, type: 'text', text: { body: 'Hola' } } } }], db);
    // Capture-time barrier: stored as evidence, never eligible, never a job.
    const [row] = await db`SELECT id,pilot_eligible_at,pilot_quarantined_at FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    if (row) {
      expect(row.pilot_eligible_at).toBeNull();
      expect(row.pilot_quarantined_at).not.toBeNull();
    }
    await drain('stranger');
    expect(transport).toMatchObject({ requests: 0, sends: 0 });
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox i ON i.id=j.capture_id
      WHERE i.message_id=${messageId} AND j.state='completed'`).toHaveLength(0);
    expect(await db`SELECT 1 FROM contacts WHERE phone=${'+' + stranger}`).toHaveLength(0);
    expect(await db`SELECT 1 FROM studyx_private.whatsapp_scoped_identities WHERE sender_id=${stranger}`).toHaveLength(0);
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

  it('re-claims its own batch right after a failed turn instead of waiting out the 120 s lease', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    let failedAt = 0;
    const turn = vi.spyOn(turnPorts, 'createConfiguredDirectTurnPorts')
      .mockImplementationOnce(async () => { failedAt = Date.now(); throw new Error('SYNTHETIC_TURN_FAILURE'); });
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    const counts = await drain('fails-once');
    turn.mockRestore();
    expect(counts.failed).toBe(1);
    expect(failedAt).toBeGreaterThan(0);
    expect(transport.modelAt![0] - failedAt).toBeLessThan(5000);
    expect(transport.requests).toBe(1);
    expect(transport.sends).toBe(1);
    expect(await jobStates([id])).toEqual(['completed']);
  }, 60_000);

  it('a message received while the model provider is unreachable is never lost or duplicated, even after it recovers', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [], failModel: true };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    await drain('model-down');
    // Today the brain's own degraded path answers (botpress-agent decision-policy.ts) and the job settles:
    // the contract here is exactly one outbound and a settled job, not silence and not a retry storm.
    expect(transport.sends).toBe(1);
    expect(await jobStates([id])).toEqual(['completed']);
    transport.failModel = false;
    await drain('model-back');
    await drain('model-back-again');
    expect(transport.sends).toBe(1);
  }, 120_000);

  it('does not release a batch whose decision was committed', async () => {
    const transport: Transport = { requests: 0, sends: 0, instructions: [], failSends: true };
    stubTransport(transport);
    const id = await capture(`1512${randomInt(10000000, 99999999)}`, 'Me interesa inglés');
    await drain('committed');
    const [batch] = await db`SELECT b.id,b.state,b.claimed_by FROM inbound_batches b JOIN studyx_private.whatsapp_webhook_inbox cap ON cap.direct_batch_id=b.id WHERE cap.id=${id}::uuid`;
    const claimedBy = batch.claimed_by ?? 'whatsapp-direct:none';
    await db`UPDATE inbound_batches SET state='claimed',claimed_by=${claimedBy},claim_token=coalesce(claim_token,gen_random_uuid()),claimed_at=coalesce(claimed_at,now()),
      lease_until=now()+interval '2 minutes',completed_at=NULL WHERE id=${batch.id}::uuid`;
    expect((await db`SELECT release_inbound_batch_claim(${batch.id}::uuid,${claimedBy}) AS released`)[0].released).toBe(false);
    expect((await db`SELECT lease_until>now() AS live FROM inbound_batches WHERE id=${batch.id}::uuid`)[0].live).toBe(true);
  }, 120_000);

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

  async function silentTurn(publicMode = false) {
    // Each scenario owns its route, participants and pilot settings.
    account.phoneNumberId = String(randomInt(10000000, 99999999));
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',account.phoneNumberId);
    await new PostgresWhatsAppRouteStore(db).create({
      workspaceId, wabaId:account.businessAccountId, phoneNumberId:account.phoneNumberId,
    },'meta');
    const transport: Transport = { requests: 0, sends: 0, instructions: [] };
    stubTransport(transport);
    const sender = `1512${randomInt(10000000,99999999)}`;
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', String(publicMode));
    if (publicMode) {
      vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ workspaceId, mode:'public',
        wabaId:account.businessAccountId, phoneNumberId:account.phoneNumberId, allowedEffects:['turn','message','followup'] }));
    }
    const id = await capture(sender, 'Me interesa inglés');
    await drain('silence');
    expect(transport.sends).toBe(1);
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const enable = () => stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','followup']);
    const [row] = await db`SELECT d.id,d.contact_id,d.conversation_id FROM outbound_deliveries d
      JOIN messages m ON m.id=d.message_id JOIN messages origin ON origin.id=m.in_reply_to
      JOIN studyx_private.whatsapp_webhook_inbox cap ON cap.direct_batch_id=origin.batch_id
      WHERE cap.id=${id} AND d.state='submitted'`;
    const age = async (minutes:number) => {
      await db`UPDATE outbound_deliveries SET submitted_at=now()-make_interval(mins=>${minutes}) WHERE id=${row.id}`;
    };
    const compose = vi.fn(async () => 'Te gustaría que sigamos por llamada para resolver tus dudas?');
    const execute = (before?:()=>Promise<void>) => sendSilenceOffers(db,
      {workspaceSlug:slug,phoneId:scope.phoneNumberId}, {compose,now:()=>new Date('2026-12-13T20:00:00Z'),
        sender:(dest, check)=>createManagedOutboundSender(db,dest,undefined,true,async()=>{
          await before?.();
          return check();
        })});
    const state = async () => (await db`SELECT call_offer_count,silence_offer_reservation,awaiting_reply
      FROM conversation_sales_context_states_v1 WHERE conversation_id=${row.conversation_id}`)[0];
    return { sender,transport,scope,enable,row,age,compose,execute,state };
  }

  it('public silence offers once to the live sender without dialing', async () => {
    const f = await silentTurn(true);
    await f.age(16);
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).to).toBe(f.sender);
      return Response.json({messages:[{id:'wamid.'+randomUUID()}]});
    });
    vi.stubGlobal('fetch',send);
    expect((await f.execute()).sent).toBe(1);
    expect((await f.execute()).sent).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await db`SELECT 1 FROM call_sessions WHERE contact_id=${f.row.contact_id}`).toHaveLength(0);
  },60000);

  it('silence: a real direct turn enters the minute cron only with permission, once and without dialing',async()=>{
    const f = await silentTurn();
    await f.age(16);
    expect((await f.execute()).sent).toBe(0); // message permission alone is insufficient
    stubWhatsAppPilotFixture(f.scope,'+1415'+f.sender.slice(4),['turn','message','followup']);
    expect((await f.execute()).sent).toBe(0);
    f.enable();
    for (const minutes of [14,30]) {
      await f.age(minutes);
      expect((await f.execute()).sent).toBe(0);
    }
    expect(f.compose).not.toHaveBeenCalled();
    await f.age(15);
    expect(await db`SELECT 1 FROM agent_a_silence_offers WHERE contact_id=${f.row.contact_id}`).toHaveLength(0);
    for (const key of ['BOTPRESS_MANAGED_EGRESS_TOKEN','BOTPRESS_MANAGED_EGRESS_BOT_ID']) vi.stubEnv(key,undefined);
    vi.stubEnv('STUDYX_SILENCE_CALL_PHONE_NUMBER_ID',f.scope.phoneNumberId);
    vi.stubEnv('STUDYX_SILENCE_CALL_OFFERS_ENABLED','false');
    // The route reads the wall clock for quiet hours: pin it to 17:00 in Buenos Aires (Date only).
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(new Date('2026-12-13T20:00:00Z'));
    const cron = async()=> (await appointmentCron(new NextRequest('https://example.test/api/cron/call-appointments',
      {headers:{authorization:'Bearer fixture'}}))).json();
    expect((await cron()).silence_offers).toBeUndefined();
    vi.stubEnv('STUDYX_SILENCE_CALL_OFFERS_ENABLED','true');
    const sent = vi.fn(async (url: RequestInfo | URL, init?:RequestInit)=>{
      if(String(url).startsWith('https://api.deepseek.com/')) return Response.json({output_text:JSON.stringify({
        schema_version:1,text:'Te gustaría que sigamos por llamada para resolver tus dudas?'})});
      expect(String(url)).toContain('graph.facebook.com/');
      expect(JSON.parse(String(init?.body)).to).toBe(f.sender);
      return Response.json({messages:[{id:'wamid.'+randomUUID()}]});
    });
    vi.stubGlobal('fetch',sent);
    expect((await cron()).silence_offers).toMatchObject({sent:1});
    expect((await cron()).silence_offers.sent).toBe(0);
    vi.useRealTimers();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(await f.state()).toMatchObject({call_offer_count:1,awaiting_reply:'call_or_chat',silence_offer_reservation:null});
    expect(await db`SELECT 1 FROM agent_a_silence_offers f JOIN agent_a_voice_offers v ON v.id=f.decision_id AND f.offered_at=v.created_at
      WHERE f.contact_id=${f.row.contact_id}`).toHaveLength(1);
    expect(await db`SELECT 1 FROM call_sessions WHERE contact_id=${f.row.contact_id}`).toHaveLength(0);
  },60000);

  it('silence: a new signed capture stops the reserved send before ingestion',async()=>{
    const f=await silentTurn(); f.enable(); await f.age(16);
    const result=await f.execute(async()=>{
      await capture(f.sender,'Prefiero chat');
      f.enable();
    });
    expect(result.stopped).toBe(1);
    expect(f.transport.sends).toBe(1);
    expect(await f.state()).toMatchObject({call_offer_count:0,silence_offer_reservation:null});
  },60000);

  it('silence: an ambiguous Meta acknowledgement never redials or opens consent',async()=>{
    const f=await silentTurn(); f.enable(); await f.age(16);
    f.transport.failSends=true;
    expect((await f.execute()).stopped).toBe(1);
    await f.execute();
    expect(f.transport.sends).toBe(2);
    expect((await f.state()).call_offer_count).toBe(0);
    expect((await f.state()).silence_offer_reservation).toBeTruthy();
    expect(await db`SELECT 1 FROM agent_a_silence_offers WHERE contact_id=${f.row.contact_id} AND offered_at IS NOT NULL`).toHaveLength(0);
  },60000);

  it('silence: a different owner revision invalidates the earlier reply',async()=>{
    const f=await silentTurn(); f.enable(); await f.age(16);
    const routes=new PostgresWhatsAppRouteStore(db);
    await routes.changeOwner(f.scope,1,'paused');
    await routes.changeOwner(f.scope,2,'meta');
    expect((await f.execute()).sent).toBe(0);
    expect(f.compose).not.toHaveBeenCalled();
    expect(f.transport.sends).toBe(1);
  },60000);

  describe('silence offers on the system lane (STUDYX_LANE_SILENCE_OFFER)', () => {
    const at = (iso: string) => ({ processSystem: async (job: Parameters<typeof processSystem>[0]) => { try { return await processSystem(job, { now: () => new Date(iso) }); } catch (error) { console.error(error); throw error; } } });
    const laneDrain = (worker: string, iso = '2026-12-13T20:00:00Z') =>
      drainWhatsAppInbox({ enabled: true, jobs: jobs(), workerId: worker, deadlineMs: 45_000, processCapture, processStatus, ...at(iso) });
    const laneJob = async (contactId: string) => (await db`SELECT * FROM studyx_private.whatsapp_system_jobs
      WHERE contact_id=${contactId}::uuid AND kind='silence_offer'`)[0];
    const ledger = async (contactId: string) => (await db`SELECT * FROM agent_a_silence_offers WHERE contact_id=${contactId}::uuid`)[0];
    /** The fixed clock stands in for a day-time execution: lift the 30 minute window so only the gate under test decides. */
    const openWindow = (contactId: string) => db`UPDATE studyx_private.whatsapp_system_jobs SET not_after='2099-01-01' WHERE contact_id=${contactId}::uuid`;

    it('flag off: the cron sends directly and enqueues nothing', async () => {
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).sent).toBe(1);
      expect(f.transport.sends).toBe(2);
      expect(await laneJob(f.row.contact_id)).toBeUndefined();
    }, 60000);

    it('queues instead of sending, keeps the offer out of the cron, and the drain sends it once', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      const queued = await f.execute();
      expect(queued).toMatchObject({ sent: 0, queued: 1 });
      expect(f.transport.sends).toBe(1);
      const job = await laneJob(f.row.contact_id);
      expect(job).toMatchObject({ state: 'pending', idempotency_key: `silence-call:${job.ledger_id}`, quiet_policy: 'contact_hours' });
      const [{ ok }] = await db`SELECT abs(extract(epoch FROM j.not_after - (d.submitted_at + interval '30 minutes'))) < 1 AS ok FROM studyx_private.whatsapp_system_jobs j,
        outbound_deliveries d WHERE j.id=${job.id}::uuid AND d.id=${f.row.id}`;
      expect(ok).toBe(true);
      expect(await f.state()).toMatchObject({ silence_offer_reservation: null, call_offer_count: 0 });
      // The cron neither re-claims nor re-queues it, however long it waits in the lane.
      expect((await f.execute()).queued).toBeUndefined();
      expect(f.compose).toHaveBeenCalledTimes(1);
      await openWindow(f.row.contact_id);
      expect(await laneDrain('lane-send')).toMatchObject({ failed: 0 });
      expect(f.transport.sends).toBe(2);
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'completed', settlement_kind: 'completed' });
      expect(await f.state()).toMatchObject({ call_offer_count: 1, awaiting_reply: 'call_or_chat', silence_offer_reservation: null });
      expect((await ledger(f.row.contact_id)).offered_at).not.toBeNull();
      await laneDrain('lane-again');
      expect((await f.execute()).sent).toBe(0);
      expect(f.transport.sends).toBe(2);
    }, 60000);

    it('a contact write after the compose supersedes the job: no send, ledger handled', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await capture(f.sender, 'Prefiero chat'); f.enable();
      await openWindow(f.row.contact_id);
      // The new inbound's batch window closes on the DB clock: drain until its turn and then the job have run.
      for (let i = 0; i < 20 && (await laneJob(f.row.contact_id)).state !== 'completed'; i++) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        await laneDrain(`lane-superseded-${i}`);
      }
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
      expect(await ledger(f.row.contact_id)).toMatchObject({ delivery_id: null });
      expect((await ledger(f.row.contact_id)).stopped_at).not.toBeNull();
      expect(await f.state()).toMatchObject({ call_offer_count: 0, silence_offer_reservation: null });
    }, 60000);

    it('quiet hours at execution reschedule the job and release nothing it never reserved', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await openWindow(f.row.contact_id);
      await laneDrain('lane-quiet', '2026-12-13T06:23:00Z');
      const job = await laneJob(f.row.contact_id);
      expect(job).toMatchObject({ state: 'pending', last_reason_code: 'QUIET_HOURS_DEFERRED' });
      expect(f.transport.sends).toBe(1);
      expect((await ledger(f.row.contact_id)).stopped_at).toBeNull();
      expect(await f.state()).toMatchObject({ silence_offer_reservation: null });
    }, 60000);

    it('a job that waits past its 30 minute window expires without sending', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await laneDrain('lane-expired', new Date(Date.now() + 20 * 60_000).toISOString());
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'completed', settlement_kind: 'expired' });
      expect(f.transport.sends).toBe(1);
      expect((await ledger(f.row.contact_id)).stopped_at).not.toBeNull();
    }, 60000);

    it('a crash-rerun runs the handler and settler twice and sends once', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await openWindow(f.row.contact_id);
      await laneDrain('lane-crash');
      const row = await laneJob(f.row.contact_id);
      const job = { ...row, systemJobId: row.id, idempotencyKey: row.idempotency_key, payload: row.payload } as never;
      expect(await systemJobHandlers.silence_offer!(job)).toEqual({ outcome: 'sent', reason: null });
      expect(f.transport.sends).toBe(2);
      expect(await f.state()).toMatchObject({ call_offer_count: 1 });
    }, 60000);

    it('an uncertain acknowledgement freezes the job and keeps the slot held', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await openWindow(f.row.contact_id);
      f.transport.failSends = true;
      await laneDrain('lane-uncertain');
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'held', last_reason_code: 'LOGICAL_SEND_UNCERTAIN' });
      expect(f.transport.sends).toBe(2);
      await laneDrain('lane-uncertain-2');
      expect(f.transport.sends).toBe(2);
      expect((await f.state()).silence_offer_reservation).toBeTruthy();
      expect((await f.state()).call_offer_count).toBe(0);
      expect((await ledger(f.row.contact_id)).stopped_at).not.toBeNull();
    }, 60000);
    it('cancel-while-queued: a stopped ledger row is never sent and its job ends terminally', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await openWindow(f.row.contact_id);
      await db`UPDATE agent_a_silence_offers SET stopped_at=now() WHERE contact_id=${f.row.contact_id}::uuid`;
      await laneDrain('lane-cancel');
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'dead', last_reason_code: 'SILENCE_OFFER_NOT_QUEUED' });
      expect(f.transport.sends).toBe(1);
      expect(await f.state()).toMatchObject({ call_offer_count: 0, silence_offer_reservation: null });
    }, 60000);

    it('quarantine-while-queued: a quarantined source capture is never sent and its job ends terminally', async () => {
      vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
      const f = await silentTurn(); f.enable(); await f.age(16);
      expect((await f.execute()).queued).toBe(1);
      await openWindow(f.row.contact_id);
      await db`UPDATE studyx_private.whatsapp_webhook_inbox SET pilot_quarantined_at=now()
        WHERE workspace_id=${workspaceId}::uuid AND payload#>>'{message,from}'=${f.sender}`;
      await laneDrain('lane-quarantine');
      expect(await laneJob(f.row.contact_id)).toMatchObject({ state: 'dead' });
      expect(f.transport.sends).toBe(1);
      expect((await ledger(f.row.contact_id)).stopped_at).not.toBeNull();
      expect(await f.state()).toMatchObject({ call_offer_count: 0, silence_offer_reservation: null });
    }, 60000);

    it('a failed CAS (offer stopped before queuing) enqueues no job', async () => {
      const f = await silentTurn(); f.enable(); await f.age(16);
      const [claimed] = await claimSilenceOffers(db, { workspaceSlug: slug, phoneId: f.scope.phoneNumberId });
      await db`UPDATE agent_a_silence_offers SET body='Te llamo?', stopped_at=now() WHERE decision_id=${claimed.decision_id}`;
      expect(await queueSilenceOffer(db, { workspaceSlug: slug, phoneId: f.scope.phoneNumberId }, claimed, 'Te llamo?', {})).toBe(false);
      expect(await laneJob(f.row.contact_id)).toBeUndefined();
    }, 60000);
  });
});
