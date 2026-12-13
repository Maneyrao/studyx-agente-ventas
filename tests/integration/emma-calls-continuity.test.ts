import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { applyContactProfileUpdatesV1, loadContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processCapture, processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';

const voice = vi.hoisted(() => ({ placeCall: vi.fn(), findCallByInternalId: vi.fn(), cancelCall: vi.fn() }));
vi.mock('@/app/api/agent/calls/[call_id]/dispatch/route-dependencies', () => ({ buildDispatchVoiceProvider: () => voice }));
vi.mock('@/lib/config', async original => ({ ...await original<object>(), loadVoiceDispatchConfig: () => ({}) }));
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

// Synthetic conversations across A's actual engine, C's actual durable drain,
// and B's PostgreSQL follow-up. All model, voice and WhatsApp transports are
// intercepted. These tests assert execution contracts, not real-model voice.
run('Emma: call interpretation, inbox recovery and post-call continuity together', () => {
  const slug = `emma-combined-${randomUUID()}`;
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  const scope = () => ({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
  const jobs = () => new PostgresWhatsAppInboxJobs(db, scope());
  const drain = (workerId: string) => drainWhatsAppInbox({ enabled: true, jobs: jobs(), workerId,
    deadlineMs: 45000, processCapture, processStatus });

  beforeAll(async () => {
    db = openLocalTestDatabase();
    for (const [key, value] of Object.entries({ BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true',
      AGENT_A_ADVISOR_NAME: 'Emma', ORCHESTRATOR_API_KEY: 'fixture', ORCHESTRATOR_KEY_ID: 'fixture',
      STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture', DEEPSEEK_API_KEY: 'fixture',
      PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6', PAYMENT_LINK_CONTADO: 'https://example.test/1',
      WHATSAPP_CLOUD_ACCESS_TOKEN: 'fixture', WHATSAPP_CLOUD_PHONE_NUMBER_ID: account.phoneNumberId,
      WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: account.businessAccountId, WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0',
      GOOGLE_SHEETS_SPREADSHEET_ID: 'fixture', GOOGLE_SHEETS_TAB_NAME: 'Leads', VOICE_PROVIDER: 'telegram_sandbox',
    })) vi.stubEnv(key, value);
    vi.stubEnv('GEMINI_API_KEY', undefined);
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Emma combined synthetic','staging',${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas' })})`;
    await new PostgresWhatsAppRouteStore(db).create(scope(), 'meta');
    voice.placeCall.mockImplementation(async () => ({ providerCallId: `synthetic-${randomUUID()}`, acceptedAt: new Date().toISOString() }));
  });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  async function capture(sender: string, text: string) {
    stubWhatsAppPilotFixture(scope(), '+' + sender, ['turn', 'message', 'call', 'followup', 'projection']);
    const id = 'wamid.' + randomUUID();
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: id, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id, from: sender, type: 'text', text: { body: text } } } }], db);
    return (await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`)[0].id as string;
  }

  async function writtenProfile(sender: string) {
    const captureId = await capture(sender, 'Soy Ana Pérez, ana@example.test');
    const ingested = await ingestDirectWhatsAppCapture(captureId, scope(), 1);
    const [turn] = await db`SELECT id,contact_id,conversation_id,batch_id FROM messages WHERE id=${ingested.turnId}::uuid`;
    await db`UPDATE inbound_batches SET due_at=now()-interval '1 second' WHERE id=${turn.batch_id}::uuid`;
    const [claim] = await db`SELECT * FROM claim_inbound_batch(${turn.batch_id}::uuid,'combined-intake',120000)`;
    const profile = await loadContactProfileV1(turn.contact_id, db);
    await db.begin(tx => applyContactProfileUpdatesV1(tx, { turn_id: turn.id, batch_id: turn.batch_id,
      claim_token: claim.claim_token, expected_version: profile!.version, updates: [
        { field: 'nombre', value: 'Ana', operation: 'set', source_message_id: turn.id, source_quote: 'Ana' },
        { field: 'apellido', value: 'Pérez', operation: 'set', source_message_id: turn.id, source_quote: 'Pérez' },
        { field: 'correo', value: 'ana@example.test', operation: 'set', source_message_id: turn.id, source_quote: 'ana@example.test' },
      ] }));
    await db`SELECT * FROM complete_inbound_batch(${turn.batch_id}::uuid,${claim.claim_token}::uuid)`;
    const job = await jobs().claim('combined-intake', 30000);
    expect(job?.captureId).toBe(captureId);
    expect(await jobs().finish(job!)).toBe(true);
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON', JSON.stringify({ ...scope(),
      participantPhoneE164: '+' + sender, enabledAt: new Date(Date.now() - 60000).toISOString(), blocks: ['calls'] }));
    return turn as { id: string; contact_id: string; conversation_id: string; batch_id: string };
  }

  function transport(proposal: () => Promise<unknown>) {
    const sent: { id: string; text: string }[] = [];
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (url.href === 'https://api.deepseek.com/responses') {
        requests++;
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(await proposal()) }] }] });
      }
      if (url.hostname === 'graph.facebook.com' && url.pathname.endsWith('/messages')) {
        const body = JSON.parse(String(init?.body));
        if (body.typing_indicator) return Response.json({ success: true });
        const id = 'wamid.synthetic.' + randomUUID();
        sent.push({ id, text: body.text?.body ?? '' });
        return Response.json({ messages: [{ id }] });
      }
      throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT:' + url.hostname);
    }));
    return { sent, requests: () => requests };
  }
  function draft(move: string, text: string, action: unknown = { type: 'none' }) {
    return { schema_version: 1, move: { schema_version: 1, move, secondary_moves: [], vetoes: [], confidence: 1 },
      response: { messages: [text], call_offer: null }, proposed_action: action, course_mentions: [],
      profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null };
  }
  async function acknowledge(sender: string, id: string) {
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'status', message_id: id, status: 'delivered',
      occurred_at: new Date().toISOString(), payload: { id, status: 'delivered', recipient_id: sender } }], db);
    await Promise.all([drain('receipt-one'), drain('receipt-two')]);
  }

  it('reserves the first immediate request from verified WhatsApp ownership before any sales state', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const profile = await writtenProfile(sender);
    const before = voice.placeCall.mock.calls.length;
    expect(await db`SELECT 1 FROM conversation_sales_context_states_v1 WHERE conversation_id=${profile.conversation_id}::uuid
      UNION SELECT 1 FROM sales_context_states WHERE conversation_id=${profile.conversation_id}::uuid`).toHaveLength(0);
    const f = transport(async () => {
      const [turn] = await db`SELECT id FROM messages WHERE contact_id=${profile.contact_id}::uuid
        AND direction='inbound' AND content='llámame ahora'`;
      return draft('request_call', 'Te llamo ahora.', { type: 'request_call_now', reason: 'direct_request',
        availability: { kind: 'immediate_request', source_message_id: turn.id, source_quote: 'llámame ahora' } });
    });
    await capture(sender, 'llámame ahora');
    await drain('first-immediate');
    expect(await db`SELECT workspace_id FROM call_sessions WHERE contact_id=${profile.contact_id}::uuid`)
      .toEqual([{ workspace_id: workspaceId }]);
    expect(voice.placeCall.mock.calls.length).toBe(before);
    for (const part of f.sent) await acknowledge(sender, part.id);
    await drain('first-immediate-replay');
    expect(voice.placeCall.mock.calls.length - before).toBe(1);
  }, 90000);

  it('recovers a recognized request, asks availability without an invitation, then dispatches once after a delivered yes', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const profile = await writtenProfile(sender);
    const callsBefore = voice.placeCall.mock.calls.length;
    const first = transport(async () => draft('request_call', 'Con gusto te llamamos.'));
    const captureId = await capture(sender, 'hay alguien que me peuda llamar?');
    await Promise.all([drain('request-one'), drain('request-two')]);
    expect(first.requests()).toBeGreaterThan(0);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0].text).toMatch(/puedes atender/i);
    expect(first.sent[0].text).not.toMatch(/no te entend/i);
    expect(await db`SELECT id FROM call_sessions WHERE contact_id=${profile.contact_id}::uuid`).toHaveLength(0);
    expect((await db`SELECT call_offer_count FROM conversation_sales_context_states_v1
      WHERE conversation_id=${profile.conversation_id}::uuid`)[0].call_offer_count).toBe(0);
    await acknowledge(sender, first.sent[0].id);
    const second = transport(async () => {
      const [turn] = await db`SELECT id FROM messages WHERE contact_id=${profile.contact_id}::uuid AND direction='inbound'
        ORDER BY conversation_seq DESC NULLS LAST,created_at DESC LIMIT 1`;
      return draft('request_call', 'Te llamamos ahora.', { type: 'request_call_now', reason: 'direct_request',
        availability: { kind: 'availability_reply', source_message_id: turn.id, source_quote: 'si obvio' } });
    });
    await capture(sender, 'si obvio');
    await Promise.all([drain('yes-one'), drain('yes-two')]);
    expect(second.sent).toHaveLength(1);
    await acknowledge(sender, second.sent[0].id);
    expect(voice.placeCall.mock.calls.length - callsBefore).toBe(1);
    expect(await db`SELECT id FROM call_sessions WHERE contact_id=${profile.contact_id}::uuid`).toHaveLength(1);
    await drain('restart');
    expect(voice.placeCall.mock.calls.length - callsBefore).toBe(1);
    expect((await db`SELECT j.state FROM studyx_private.whatsapp_inbox_jobs j
      WHERE j.capture_id=${captureId}::uuid`)[0].state).toBe('completed');
  }, 90000);

  it('supersedes a request during generation and answers the newer chat preference without a stale call or reply', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const profile = await writtenProfile(sender);
    let overlapped = false;
    const captures: string[] = [];
    const f = transport(async () => {
      if (!overlapped) {
        overlapped = true;
        captures.push(await capture(sender, 'Mejor seguimos por chat'));
        return draft('request_call', 'Con gusto te llamamos.');
      }
      return draft('continue_by_chat', 'Seguimos por aquí.');
    });
    captures.push(await capture(sender, 'hay alguien que me pueda llamar?'));
    await Promise.all([drain('overlap-one'), drain('overlap-two')]);
    await drain('restart-overlap');
    expect(f.sent.map(x => x.text)).toEqual(['Seguimos por aquí.']);
    expect(await db`SELECT id FROM call_sessions WHERE contact_id=${profile.contact_id}::uuid`).toHaveLength(0);
    const states = await db`SELECT state,settlement_kind,last_reason_code FROM studyx_private.whatsapp_inbox_jobs
      WHERE capture_id=ANY(${captures}::uuid[])`;
    // By design (batch lifecycle fix): the superseded generation is persisted as a suppressed decision and its
    // job completes, so the batch terminates and never fences the newer capture behind a held job.
    expect(states).toEqual([expect.objectContaining({ state: 'completed' }), expect.objectContaining({ state: 'completed' })]);
    expect(await db`SELECT d.decision_kind,d.reason_code FROM agent_decisions d JOIN messages m ON m.id=d.turn_id
      WHERE m.contact_id=${profile.contact_id}::uuid AND d.decision_kind='suppress'`)
      .toEqual([expect.objectContaining({ reason_code: 'SUPERSEDED_BY_NEWER_INBOUND' })]);
  }, 90000);

  it('suppresses a post-call draft when the same chat resumes through the inbox during composition', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    const profile = await writtenProfile(sender);
    const callId = randomUUID();
    const context = { call_id: callId, nombre_lead: 'Ana', curso_interes: 'Inglés 1', pais: '',
      email_lead: 'ana@example.test', resumen_whatsapp: 'Synthetic completed call', prompt_version: 'agent-b-v1' };
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,workspace_id,provider,
      request_idempotency_key,status,result,analysis_status,consent_source_message_id,context_snapshot,context_hash,
      prompt_version,requested_at,completed_at)
      VALUES(${callId}::uuid,${profile.id}::uuid,${profile.contact_id}::uuid,${profile.conversation_id}::uuid,${workspaceId}::uuid,
      'telegram_sandbox',${'voice-call:' + callId},'completed','buzon_de_voz','completed',${profile.id}::uuid,
      ${db.json(context)},decode(${hashCallContext(context)},'hex'),'agent-b-v1',now()-interval '2 minutes',now())`;
    const f = transport(async () => draft('continue_by_chat', 'Seguimos por aquí.'));
    const send = vi.fn(async () => ({ outcome: 'sent' as const, channel: 'whatsapp' as const,
      providerMessageId: 'synthetic', deliveryId: randomUUID(), reason: null }));
    const result = await runPostCallFollowup({ trace_id: randomUUID(), call_id: callId, grace_seconds: 0 }, {
      store: new PostgresPostCallFollowupStore(db), composeFollowup: async () => {
        const captureId = await capture(sender, 'Seguimos por chat');
        // Persist the inbound through C, but pause before A can answer. A
        // visible outbound is not a prerequisite for making this draft stale.
        await ingestDirectWhatsAppCapture(captureId, scope(), 1);
        return 'Podemos seguir por aquí.';
      }, sendOutbound: send,
    });
    expect(send).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sent: 0, failed: 0, skipped: 1 });
    expect(result.findings[0].reason).toBe('CONVERSATION_ALREADY_RESUMED');
    await drain('chat-during-followup');
    expect(f.sent.map(x => x.text)).toEqual(['Seguimos por aquí.']);
    const replay = await runPostCallFollowup({ trace_id: randomUUID(), call_id: callId, grace_seconds: 0 }, {
      store: new PostgresPostCallFollowupStore(db), composeFollowup: vi.fn(), sendOutbound: send,
    });
    expect(replay.sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
  }, 90000);
});
