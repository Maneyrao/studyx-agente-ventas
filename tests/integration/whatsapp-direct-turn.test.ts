import * as jobOwnership from '@/features/messaging/adapters/whatsapp-direct-job-ownership';
import { claimWhatsAppInboxFixture } from '../helpers/claimed-whatsapp-inbox-job';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { spawnSync } from 'node:child_process';
import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { leadProjectionKey } from '@/lib/services/projection.service';
import * as projectionService from '@/lib/services/projection.service';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { dispatchAcknowledgedDirectCall, resumeAcknowledgedDirectCalls } from '@/features/messaging/application/whatsapp-direct-call-dispatch';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sendAuthorizedWhatsAppParts, reconcileDirectWhatsAppReceipt } from '@/features/messaging/adapters/whatsapp-direct-delivery';
import type { WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
import type { VoiceProvider } from '@/features/calls/ports/voice-provider';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { processCapture } from '@/features/messaging/application/run-whatsapp-direct-job';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';

// Canonical ingress, configured context, real engine/repairs/commit and persisted delivery.
// Transport replay checks wiring and effects, not the naturalness of a live model.
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('portable direct Agent A turn', () => {
  const slug = `direct-turn-${randomUUID()}`;
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  const draft = 'Qué te gustaría lograr con lo que aprendas?';
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  beforeAll(async () => {
    db = openLocalTestDatabase();
    for (const [key, value] of Object.entries({ BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true',
      AGENT_A_ADVISOR_NAME: 'Emma', ORCHESTRATOR_API_KEY: 'fixture', ORCHESTRATOR_KEY_ID: 'fixture',
      STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture', DEEPSEEK_API_KEY: 'fixture',
      PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6', PAYMENT_LINK_CONTADO: 'https://example.test/1',
      WHATSAPP_CLOUD_ACCESS_TOKEN: 'fixture', WHATSAPP_CLOUD_PHONE_NUMBER_ID: account.phoneNumberId,
      WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0', GOOGLE_SHEETS_SPREADSHEET_ID: 'fixture-sheet', GOOGLE_SHEETS_TAB_NAME: 'Leads' })) vi.stubEnv(key, value);
    vi.stubEnv('GEMINI_API_KEY', undefined);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT'); }));
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Portable turn','staging',${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspaceId}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas', aliases: ['ingles'] })})`;
    await new PostgresWhatsAppRouteStore(db).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
  });
  afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });
  it('groups signed captures, generates through the real engine, commits once and resumes without another generation/send', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection']);
    const captureIds: string[] = [];
    for (const text of ['Me interesa inglés', 'Quiero aprender para mi trabajo']) {
      const messageId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
        occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: text } } } }], db);
      const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
      captureIds.push(capture.id);
    }
    const job: WhatsAppInboxJob = { captureId: captureIds[0], scope: { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId },
      expectedRevision: 1, kind: 'message', token: randomUUID(), attempts: 1, decisionId: null, deadlineAt: Date.now() + 45000 };
    Object.assign(job, await claimWhatsAppInboxFixture(db, job));
    expect(await processCapture(job)).toMatchObject({ outcome: 'waiting' });
    const [batch] = await db`SELECT direct_batch_id AS id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${job.captureId}::uuid`;
    const members = await db`SELECT id FROM messages WHERE batch_id=${batch.id}::uuid AND direction='inbound'`;
    expect(members).toHaveLength(2);
    const [member] = await db`SELECT contact_id FROM messages WHERE batch_id=${batch.id}::uuid LIMIT 1`;
    const projectionKey = leadProjectionKey(workspaceId, member.contact_id);
    expect(await db`SELECT state FROM sheet_projection_rows WHERE projection_key=${projectionKey}`).toEqual([expect.objectContaining({ state: 'pending' })]);
    await db`UPDATE inbound_batches SET due_at=now() WHERE id=${batch.id}::uuid`;
    let requests = 0, sends = 0;
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(request instanceof Request ? request.url : String(request));
      if (target.href === 'https://api.deepseek.com/responses') {
        requests++;
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe('deepseek-v4-flash');
        expect(body.instructions).toContain('Quiero aprender para mi trabajo');
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
          schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
          response: { messages: [draft], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
          profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
        }) }] }] });
      }
      if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
        const body = JSON.parse(String(init?.body));
        if (body.typing_indicator) return Response.json({ success: true });
        sends++; return Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] });
      }
      throw new Error(`UNEXPECTED_EXTERNAL_TRANSPORT:${target.hostname}`);
    }));
    const result = await processCapture(job);
    expect(result).toMatchObject({ outcome: 'done' });
    expect(requests).toBe(1); expect(sends).toBe(1);
    const replay = await processCapture({ ...job, token: job.token, attempts: 2 });
    expect(replay).toEqual(result); expect(requests).toBe(1); expect(sends).toBe(1);
    expect(await db`SELECT id FROM sheet_projection_rows WHERE projection_key=${projectionKey}`).toHaveLength(1);
    if (!result.decisionId) throw new Error('PERSISTED_DECISION_MISSING');
    const decisions = await db`SELECT id FROM agent_decisions WHERE id=${result.decisionId}::uuid`;
    expect(decisions).toHaveLength(1);
    const [persisted] = await db`SELECT m.content,od.provider,od.state FROM agent_decision_outbound_parts p
      JOIN messages m ON m.id=p.message_id JOIN outbound_deliveries od ON od.message_id=m.id WHERE p.decision_id=${result.decisionId}::uuid`;
    expect(persisted).toMatchObject({ content: draft, provider: 'whatsapp_cloud', state: 'submitted' });
  });
  it('recovers a durable decision after lease expiry before delivery with one generation and one send', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`, messageId = `wamid.${randomUUID()}`;
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    stubWhatsAppPilotFixture(scope, '+' + sender, ['turn', 'message', 'projection']);
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Quiero aprender para mi trabajo' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const jobs = new PostgresWhatsAppInboxJobs(db, scope);
    const job = { ...await claimWhatsAppInboxFixture(db, { captureId: capture.id, scope }), deadlineAt: Date.now() + 45000 };
    expect(await processCapture(job)).toMatchObject({ outcome: 'waiting' });
    const [batch] = await db`SELECT direct_batch_id AS id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${capture.id}::uuid`;
    await db`UPDATE inbound_batches SET due_at=now() WHERE id=${batch.id}::uuid`;
    let generations = 0, sends = 0;
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(request instanceof Request ? request.url : String(request));
      if (target.href === 'https://api.deepseek.com/responses') {
        generations++;
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
          schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
          response: { messages: [draft], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
          profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
        }) }] }] });
      }
      if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
        const body = JSON.parse(String(init?.body));
        if (body.typing_indicator) return Response.json({ success: true });
        sends++;
        return Response.json({ messages: [{ id: 'wamid.recovered.' + randomUUID() }] });
      }
      throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
    }));
    // Expire only after the real engine has durably committed, at its existing
    // ownership boundary immediately before delivery. No commit/send ports are stubbed.
    const originalOwnership = jobOwnership.readDirectWhatsAppJobOwnership;
    let expired = false;
    const ownership = vi.spyOn(jobOwnership, 'readDirectWhatsAppJobOwnership').mockImplementation(async (client, current) => {
      const [decision] = await db`SELECT d.id FROM agent_decisions d JOIN messages m ON m.id=d.turn_id WHERE m.batch_id=${batch.id}::uuid`;
      if (decision && !expired) {
        expired = true;
        await db`UPDATE studyx_private.whatsapp_inbox_jobs SET lease_until=now()-interval '1 second' WHERE capture_id=${capture.id}::uuid`;
      }
      return originalOwnership(client, current);
    });
    try {
      expect(await processCapture(job)).toMatchObject({ outcome: 'held', reason: 'WHATSAPP_JOB_LEASE_LOST' });
    } finally { ownership.mockRestore(); }
    expect(expired).toBe(true); expect(generations).toBe(1); expect(sends).toBe(0);
    const decisions = await db`SELECT d.id FROM agent_decisions d JOIN messages m ON m.id=d.turn_id WHERE m.batch_id=${batch.id}::uuid`;
    expect(decisions).toHaveLength(1);
    expect(await jobs.retry(job, 0, true)).toBe(false);
    const recovered = (await new PostgresWhatsAppInboxJobs(db, scope).claim('restarted-after-commit', 120000))!;
    expect(recovered.captureId).toBe(job.captureId); expect(recovered.token).not.toBe(job.token);
    expect(recovered.decisionId).toBe(decisions[0].id);
    expect(await processCapture(job)).toMatchObject({ outcome: 'held', reason: 'WHATSAPP_JOB_LEASE_LOST' });
    const delivered = await processCapture({ ...recovered, deadlineAt: Date.now() + 45000 });
    expect(delivered).toMatchObject({ outcome: 'done', decisionId: decisions[0].id });
    expect(await processCapture(recovered)).toEqual(delivered);
    expect(generations).toBe(1); expect(sends).toBe(1);
    expect(await jobs.finish(recovered)).toBe(true);
    expect(await jobs.claim('after-recovery', 120000)).toBeNull();
    expect(await db`SELECT d.id FROM agent_decisions d JOIN messages m ON m.id=d.turn_id WHERE m.batch_id=${batch.id}::uuid`).toHaveLength(1);
    const attempts = await db`SELECT a.outbound_id FROM studyx_private.whatsapp_direct_attempts a JOIN agent_decision_outbound_parts p
      ON p.message_id=a.outbound_id WHERE p.decision_id=${decisions[0].id}::uuid`;
    expect(attempts).toHaveLength(1);
  });
  it('passes verified unsupported media through the existing safe input-capability route', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`, messageId = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','media','projection']);
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'video', video: { id: 'unread' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const job: WhatsAppInboxJob = { captureId: capture.id, scope: { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId },
      expectedRevision: 1, kind: 'message', token: randomUUID(), attempts: 1, decisionId: null, deadlineAt: Date.now() + 45000 };
    Object.assign(job, await claimWhatsAppInboxFixture(db, job));
    expect(await processCapture(job)).toMatchObject({ outcome: 'waiting' });
    const [incoming] = await db`SELECT m.batch_id,m.metadata->>'message_type' AS message_type,m.content FROM messages m
      JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=m.batch_id WHERE i.id=${capture.id}::uuid`;
    expect(incoming).toMatchObject({ message_type: 'unsupported', content: '[whatsapp_media_no_soportado]' });
    await db`UPDATE inbound_batches SET due_at=now() WHERE id=${incoming.batch_id}::uuid`;
    let requests = 0;
    let observedInstructions = '';
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(request instanceof Request ? request.url : String(request));
      if (target.href === 'https://api.deepseek.com/responses') {
        requests++; const body = JSON.parse(String(init?.body)); observedInstructions = body.instructions;
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
          schema_version: 1, move: { schema_version: 1, move: 'unknown', secondary_moves: [], vetoes: [], confidence: 1 },
          response: { messages: ['Puedes contarme por escrito lo que necesitas?'], call_offer: null }, proposed_action: { type: 'none' },
          course_mentions: [], profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
        }) }] }] });
      }
      if (target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] });
      throw new Error('UNEXPECTED_MEDIA_DOWNLOAD');
    }));
    const result = await processCapture(job); expect(result.outcome).toBe('done');
    expect(requests).toBe(1);
    expect(observedInstructions).toContain('unreadable');
    expect(result.decisionId).toBeTruthy();
  });

  it('preserves opt-out without enqueuing a new lead projection', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`, messageId = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection']);
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'No me escribas más' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const job: WhatsAppInboxJob = { captureId: capture.id, scope: { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId },
      expectedRevision: 1, kind: 'message', token: randomUUID(), attempts: 1, decisionId: null, deadlineAt: Date.now() + 45000 };
    Object.assign(job, await claimWhatsAppInboxFixture(db, job));
    await processCapture(job);
    const [member] = await db`SELECT m.contact_id FROM messages m JOIN studyx_private.whatsapp_webhook_inbox i
      ON i.direct_batch_id=m.batch_id WHERE i.id=${capture.id}::uuid LIMIT 1`;
    const key = leadProjectionKey(workspaceId, member.contact_id);
    expect(await db`SELECT id FROM sheet_projection_rows WHERE projection_key=${key}`).toHaveLength(0);
  });

  it('recovers a crash after signed capture linking and strict lead projection failure before any generation', async () => {
    const sender = `1512${randomInt(10000000, 99999999)}`, messageId = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection']);
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const job: WhatsAppInboxJob = { captureId: capture.id, scope: { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId },
      expectedRevision: 1, kind: 'message', token: randomUUID(), attempts: 1, decisionId: null, deadlineAt: Date.now() + 45000 };
    const failure = vi.spyOn(projectionService, 'upsertInboundLeadProjection').mockRejectedValueOnce(new Error('INBOUND_LEAD_PROJECTION_UNAVAILABLE'));
    try {
      Object.assign(job, await claimWhatsAppInboxFixture(db, job));
      await expect(processCapture(job)).rejects.toThrow('INBOUND_LEAD_PROJECTION_UNAVAILABLE');
    } finally { failure.mockRestore(); }
    const [linked] = await db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${capture.id}::uuid`;
    expect(linked.direct_batch_id).toBeTruthy();
    const [origin] = await db`SELECT id,contact_id FROM messages WHERE batch_id=${linked.direct_batch_id}::uuid LIMIT 1`;
    const key = leadProjectionKey(workspaceId, origin.contact_id);
    expect(await db`SELECT id FROM sheet_projection_rows WHERE projection_key=${key}`).toHaveLength(0);
    expect(await processCapture({ ...job, token: job.token, attempts: 2 })).toMatchObject({ outcome: 'waiting' });
    expect(await db`SELECT id FROM sheet_projection_rows WHERE projection_key=${key}`).toHaveLength(1);
    await processCapture({ ...job, token: job.token, attempts: 3 });
    expect(await db`SELECT id FROM sheet_projection_rows WHERE projection_key=${key}`).toHaveLength(1);
    expect(await db`SELECT id FROM agent_decisions WHERE turn_id=${origin.id}::uuid`).toHaveLength(0);
  });

  it.each(['profile_write', 'commit'] as const)('stops a stale model draft at %s when a signed newer STOP arrives without effects or repair writes', async boundary => {
    const sender = `1512${randomInt(10000000, 99999999)}`, messageId = `wamid.${randomUUID()}`;
    const initialText = 'Mi correo es ana@example.test';
    stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn','message','projection']);
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: initialText } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const job: WhatsAppInboxJob = { captureId: capture.id, scope: { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId },
      expectedRevision: 1, kind: 'message', token: randomUUID(), attempts: 1, decisionId: null, deadlineAt: Date.now() + 45000 };
    Object.assign(job, await claimWhatsAppInboxFixture(db, job));
    await processCapture(job);
    const [origin] = await db`SELECT m.id,m.contact_id,m.batch_id FROM messages m JOIN studyx_private.whatsapp_webhook_inbox i
      ON i.direct_batch_id=m.batch_id WHERE i.id=${capture.id}::uuid LIMIT 1`;
    await db`UPDATE inbound_batches SET due_at=now() WHERE id=${origin.batch_id}::uuid`;
    let generations = 0; let nextCaptureId: string | null = null;
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL) => {
      const target = new URL(request instanceof Request ? request.url : String(request));
      if (target.hostname === 'graph.facebook.com') return Response.json({ success: true });
      if (target.href !== 'https://api.deepseek.com/responses') throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
      generations++;
      const newerId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: newerId, status: '',
        occurred_at: new Date().toISOString(), payload: { message: { id: newerId, from: sender, type: 'text', text: { body: 'STOP' } } } }], db);
      const [newer] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${newerId}`;
      nextCaptureId = newer.id;
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'provide_contact_details', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [boundary === 'profile_write' ? 'Ya tengo tu correo.' : 'Qué necesitas para continuar?'], call_offer: null }, proposed_action: { type: 'none' },
        course_mentions: [], profile_updates: boundary === 'profile_write' ? [{ field: 'correo', operation: 'set', value: 'ana@example.test', source_message_id: origin.id, source_quote: initialText }] : [],
        profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      }) }] }] });
    }));
    const stale = await processCapture(job); expect(generations).toBe(1);
    if (boundary === 'commit') {
      // By design (batch lifecycle fix): a newer signed capture that is ingestible and still has a live job
      // owns the next answer, so the stale proposal is persisted as a suppressed decision (no effects) and the
      // job completes instead of being held with the batch left claimed.
      expect(stale).toMatchObject({ outcome: 'done' });
      expect(await db`SELECT decision_kind,reason_code FROM agent_decisions WHERE turn_id=${origin.id}::uuid`)
        .toEqual([expect.objectContaining({ decision_kind: 'suppress', reason_code: 'SUPERSEDED_BY_NEWER_INBOUND' })]);
    } else {
      expect(stale).toMatchObject({ outcome: 'held' });
      expect(await db`SELECT id FROM agent_decisions WHERE turn_id=${origin.id}::uuid`).toHaveLength(0);
    }
    expect(await db`SELECT id FROM call_sessions WHERE source_turn_id=${origin.id}::uuid`).toHaveLength(0);
    const [profile] = await db`SELECT email FROM contacts WHERE id=${origin.contact_id}::uuid`;
    expect(profile.email).toBeNull();
    expect(nextCaptureId).toBeTruthy();
    const jobs = new PostgresWhatsAppInboxJobs(db, job.scope);
    expect(boundary === 'commit' ? await jobs.finish({ ...job, decisionId: stale.decisionId ?? null })
      : await jobs.retry(job, 0, true)).toBe(true);
    const nextJob = (await jobs.claim('new-inbound', 120000))!;
    expect(nextJob.captureId).toBe(nextCaptureId);
    const next = await processCapture(nextJob);
    expect(next.outcome).toBe('waiting');
    const [linked] = await db`SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${nextCaptureId}::uuid`;
    expect(linked.direct_batch_id).toBeTruthy(); expect(linked.direct_batch_id).not.toBe(origin.batch_id);
  });

  it.each(['revoked_consent', 'changed_route', 'allowed', 'public_alternate', 'mismatched_alternate', 'number_busy', 'crash_after_accept', 'crash_before_accept'] as const)('rechecks %s atomically when a delivered acknowledgement resumes call dispatch', async mode => {
    const sender = `1512${randomInt(10000000, 99999999)}`, incomingId = `wamid.${randomUUID()}`;
    const scope = { workspaceId, wabaId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+'+sender,
      enabledAt:new Date(Date.now()-1000).toISOString(),blocks:['calls']}));
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    const alternate = mode === 'public_alternate' || mode === 'mismatched_alternate';
    const line = '+15125550199';
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED', String(alternate));
    if (alternate) {
      vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ ...scope, mode: 'public', allowedEffects: ['turn','message','call'] }));
    } else stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','call']);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message',
      message_id: incomingId, status: '', occurred_at: new Date().toISOString(), payload: { message: { id: incomingId, from: sender, type: 'text', text: { body: alternate ? 'Llámame ahora al ' + line : 'Llámame ahora' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${incomingId}`;
    const origin = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [contact] = await db`SELECT contact_id FROM messages WHERE id=${origin.turnId}::uuid`;
    const callId = randomUUID();
    const context = { call_id: callId, nombre_lead: '', curso_interes: 'Inglés', pais: '', email_lead: '', resumen_whatsapp: 'Llamada autorizada.', prompt_version: 'agent-b-v1' };
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,workspace_id,destination_phone_e164,destination_source_message_id)
      VALUES(${callId}::uuid,${origin.turnId}::uuid,${contact.contact_id}::uuid,${origin.conversationId}::uuid,
        'telegram_sandbox',${'voice-call:' + callId},'requested',${origin.turnId}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'agent-b-v1',
        ${alternate ? workspaceId : null}::uuid,${alternate ? (mode === 'public_alternate' ? line : '+15125550198') : null},
        ${alternate ? origin.turnId : null}::uuid)`;
    const traceId = randomUUID();
    const committed = await commitAgentDecision({ turn_id: origin.turnId, trace_id: traceId, supports_multi_outbound: true,
      supports_send_fencing: true, transport_ownership: { scope, revision: 1 },
      agent_turn_v2: { schema_version: 2, proposal: { schema_version: 1,
        move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Continuamos por aquí.'], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
        used_fact_ids: [], used_memory_ids: [], memory_candidates: [], confirmed_phone: null, profile_updates: [], profile_requests: [], repair_of: null } },
      decision: { schema_version: 3, intent: 'commercial', kind: 'reply', response: 'Continuamos por aquí.', response_type: 'commercial_reply',
        business_action: null, memory_candidates: [], missing_information: [], next_state: 'waiting_user', reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
      model: { provider: 'deepseek-direct', model: 'fixture', prompt_version: 'fixture' } });
    const outboundProviderId = `wamid.ack.${randomUUID()}`;
    const channel: WhatsAppMediaChannel = { provider: 'whatsapp_cloud', channel: 'whatsapp', integrationId: `${scope.wabaId}:${scope.phoneNumberId}`,
      maxTextLength: 4096, sendText: vi.fn().mockResolvedValue({ providerMessageId: outboundProviderId, acceptedAt: new Date().toISOString() }),
      sendImage: vi.fn(), sendDocument: vi.fn(), signalTyping: vi.fn() };
    await sendAuthorizedWhatsAppParts({ scope, revision: 1, traceId,
      parts: (committed.outbounds ?? []).map(part => ({ id: part.id, attempt: part.delivery_attempt })) }, { db, channel });
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'status',
      message_id: outboundProviderId, status: 'delivered', occurred_at: new Date().toISOString(), payload: { id: outboundProviderId, status: 'delivered', recipient_id: sender } }], db);
    const [receipt] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${outboundProviderId} AND status='delivered'`;
    await reconcileDirectWhatsAppReceipt(scope, receipt.id, { db });
    expect(await db`SELECT state FROM outbound_deliveries WHERE message_id=${committed.outbound!.id}::uuid`).toEqual([expect.objectContaining({ state: 'delivered' })]);
    if (mode === 'revoked_consent') await db`UPDATE contact_channel_permissions SET consent_status='revoked' WHERE contact_id=${contact.contact_id}::uuid`;
    else if (mode === 'changed_route') await new PostgresWhatsAppRouteStore(db).changeOwner(scope, 1, 'botpress');
    const provider: VoiceProvider = { placeCall: vi.fn(async () => {
      expect(await new PostgresWhatsAppRouteStore(db).changeOwner(scope, 1, 'botpress')).toBeNull();
      return { providerCallId: `fixture-voice:${callId}`, acceptedAt: new Date().toISOString() };
    }), findCallByInternalId: vi.fn(), cancelCall: vi.fn() };
    const resumeReceipt = () => resumeAcknowledgedDirectCalls({ scope, revision: 1 }, { db, captureId: receipt.id,
      dispatch: (id, trace, owner) => dispatchAcknowledgedDirectCall(id, trace, owner, { db, provider }) });
    if (mode === 'number_busy') {
      const otherSender = `1513${randomInt(10000000, 99999999)}`, otherMessage = `wamid.${randomUUID()}`;
      stubWhatsAppPilotFixture(scope, '+'+otherSender, ['turn']);
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message',
        message_id: otherMessage, status: '', occurred_at: new Date().toISOString(), payload: { message: { id: otherMessage, from: otherSender, type: 'text', text: { body: 'Hola' } } } }], db);
      const [otherCapture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${otherMessage}`;
      const other = await ingestDirectWhatsAppCapture(otherCapture.id, scope, 1);
      const [otherContact] = await db`SELECT contact_id FROM messages WHERE id=${other.turnId}::uuid`;
      const routes = new PostgresWhatsAppRouteStore(db);
      const held = await routes.reserveIntent(scope, 'meta', 1, { logicalKey: `other:${randomUUID()}`, contactId: otherContact.contact_id });
      expect(held).toBeTruthy(); await routes.markSending(scope, held!.token);
      stubWhatsAppPilotFixture(scope, '+'+sender, ['turn','message','call']);
      expect(await resumeReceipt()).toMatchObject({ outcome: 'waiting', retryAfterMs: 1000 });
      expect(provider.placeCall).not.toHaveBeenCalled();
      await routes.release(scope, held!.token, 'confirmed');
      expect(await resumeReceipt()).toMatchObject({ outcome: 'done' });
      expect(await resumeReceipt()).toMatchObject({ outcome: 'done' });
      expect(provider.placeCall).toHaveBeenCalledTimes(1);
      return;
    }
    if (mode === 'crash_after_accept' || mode === 'crash_before_accept') {
      const child = `const { sql } = await import('./src/lib/db/orchestrator.ts');
        const { PostgresWhatsAppRouteStore } = await import('./src/features/messaging/adapters/postgres-whatsapp-route-store.ts');
        const { dispatchAcknowledgedDirectCall } = await import('./src/features/messaging/application/whatsapp-direct-call-dispatch.ts');
        ${mode === 'crash_after_accept' ? 'PostgresWhatsAppRouteStore.prototype.release=async()=>process.exit(77);' : ''}
        await dispatchAcknowledgedDirectCall(${JSON.stringify(callId)},${JSON.stringify(traceId)},${JSON.stringify({ scope, revision: 1 })},{db:sql,provider:{
          placeCall:async()=>{${mode === 'crash_before_accept' ? 'process.exit(78);' : ''}return {providerCallId:${JSON.stringify('fixture-voice:' + callId)},acceptedAt:new Date().toISOString()};},
          findCallByInternalId:async()=>null,cancelCall:async()=>{}}});`;
      const childResult = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', '-e', `(async()=>{${child}})()`], {
        cwd: process.cwd(), timeout: 15_000, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME,
          STUDYX_WHATSAPP_PILOT_SCOPE_JSON: process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON, NODE_OPTIONS: process.env.NODE_OPTIONS,
          NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL, BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_DIRECT_ENABLED: 'true' } });
      expect(childResult.stderr).toBe('');
      expect(childResult.status).toBe(mode === 'crash_after_accept' ? 77 : 78);
      expect((await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'call:' + callId}`)[0].phase).toBe('sending');
      if (mode === 'crash_before_accept') {
        await db`UPDATE call_sessions SET dispatch_lease_until=now()-interval '1 second' WHERE id=${callId}::uuid`;
        vi.mocked(provider.findCallByInternalId).mockResolvedValue({ providerCallId: 'fixture-voice:' + callId });
      }
      expect(await resumeReceipt()).toMatchObject({ outcome: 'done' });
      expect(await resumeReceipt()).toMatchObject({ outcome: 'done' });
      expect(provider.placeCall).not.toHaveBeenCalled();
      expect(provider.findCallByInternalId).toHaveBeenCalledTimes(mode === 'crash_before_accept' ? 1 : 0);
      expect((await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'call:' + callId}`)[0].phase).toBe('settled');
      expect(await new PostgresWhatsAppRouteStore(db).changeOwner(scope, 1, 'botpress')).toMatchObject({ revision: 2 });
      return;
    }
    const dispatched = await dispatchAcknowledgedDirectCall(callId, traceId, { scope, revision: 1 }, { db, provider });
    const allowed = mode === 'allowed' || mode === 'public_alternate';
    if (mode === 'public_alternate') expect(provider.placeCall).toHaveBeenCalledWith(expect.objectContaining({ phoneE164: line }));
    expect(dispatched.status).toBe(allowed ? 'provider_accepted' : 'busy');
    expect(provider.placeCall).toHaveBeenCalledTimes(allowed ? 1 : 0);
    const [call] = await db`SELECT status FROM call_sessions WHERE id=${callId}::uuid`;
    expect(call.status).toBe(allowed ? 'provider_accepted' : mode==='revoked_consent' ? 'cancelled' : 'requested');
    if (allowed) {
      const [intent] = await db`SELECT phase FROM studyx_private.whatsapp_send_intents WHERE logical_key=${'call:' + callId}`;
      expect(intent.phase).toBe('settled');
      expect(await new PostgresWhatsAppRouteStore(db).changeOwner(scope, 1, 'botpress')).toMatchObject({ revision: 2 });
    }
  });

});
