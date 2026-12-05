import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCapturedWhatsAppPreview } from '../../scripts/lib/run-whatsapp-preview-turn';
import { openLocalTestDatabase } from '../helpers/db';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { processInboundMessage, ingestCapturedWhatsAppPreview } from '@/lib/services/ingestion.service';
import { registerMessage } from '@/lib/services/message.service';
import { sql } from '@/lib/db/orchestrator';

const enabled = process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview') === true;

describe.skipIf(!enabled)('local Meta to canonical chat to Emma draft', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  let workspaceId: string;
  const slug = `preview-${randomUUID()}`;
  const phone = `+1202555${Math.floor(1000 + Math.random() * 8999)}`;
  const account = { businessAccountId: '70001', phoneNumberId: '82001' };
  const priorReply = 'Ya elegiste Inglés Nivel 2 y buscas usarlo en tu trabajo.';
  const fixtureLink = 'https://example.test/preview-only';

  beforeAll(async () => {
    db = openLocalTestDatabase();
    for (const [name, value] of Object.entries({ BUSINESS_WORKSPACE_SLUG: slug, AGENT_A_BRAIN_V1_SHADOW: 'true',
      AGENT_A_BRAIN_V1_ENABLED: 'false', AGENT_A_ADVISOR_NAME: 'Emma', ORCHESTRATOR_API_KEY: 'fixture',
      ORCHESTRATOR_KEY_ID: 'fixture', STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture',
      WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: account.businessAccountId, WHATSAPP_CLOUD_PHONE_NUMBER_ID: account.phoneNumberId,
      PAYMENT_LINK_12M: fixtureLink, PAYMENT_LINK_6M: fixtureLink, PAYMENT_LINK_CONTADO: fixtureLink })) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv('GEMINI_API_KEY', undefined);
    const [workspace] = await db`INSERT INTO workspaces (slug, display_name, environment, metadata)
      VALUES (${slug}, 'Studyx', 'staging', ${db.json({ payment_options: [
        { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: fixtureLink },
      ] })}) RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO offerings (workspace_id, code, display_name, offering_type, status, description,
      price_type, price_amount, currency, billing_interval, delivery, metadata)
      VALUES (${workspaceId}::uuid, 'ingles_2', 'Inglés Nivel 2', 'course', 'active', 'Formación en inglés.',
        'fixed', 360, 'USD', 'custom', ${db.json({ classes: 16, modality: 'online' })},
        ${db.json({ academy: 'Idiomas', aliases: ['inglés nivel 2'] })})`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.end();
    await sql.end();
  });

  async function capture(text: string, location = account) {
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, location, [{ kind: 'message', status: '', message_id: messageId,
      occurred_at: new Date().toISOString(), payload: { message: { type: 'text', from: phone.slice(1), text: { body: text } } } }], db);
    const [event] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${messageId}`;
    return { id: event.id as string, messageId };
  }

  it('reuses the exact chat, sends its existing context to Emma and saves one draft with no customer-facing effects', async () => {
    const external = randomUUID();
    const old = await processInboundMessage({ schema_version: 1, source: 'botpress', channel: 'whatsapp',
      integration_id: `legacy-${external}`, external_message_id: external, external_conversation_id: external,
      external_user_id: `user-${external}`, botpress_conversation_id: external, phone_e164: phone, trace_id: randomUUID(),
      message: { type: 'text', text: 'Quiero usar inglés para el trabajo', occurred_at: new Date(Date.now() - 60_000).toISOString(),
        reply_to_external_message_id: null, metadata: { bot_phone_number_id: account.phoneNumberId } } });
    await db`INSERT INTO agent_decisions (turn_id, trace_id, schema_version,
      intent, decision_kind, response, response_type, next_state, reason_code, confidence,
      model_provider, model_name, prompt_version, payload_hash)
      VALUES (${old.turn_id}::uuid, ${randomUUID()}::uuid,
      4, 'commercial', 'reply', ${priorReply}, 'commercial_reply', 'waiting_user', 'FIXTURE_REPLIED', 1,
      'deepseek-direct', 'fixture', 'fixture', decode(repeat('00', 32), 'hex'))`;
    await db`UPDATE inbound_batches SET state = 'completed', completed_at = now() WHERE id = ${old.batch.id}::uuid`;
    await registerMessage({ conversation_id: old.conversation_id, direction: 'outbound', content: priorReply,
      in_reply_to: old.turn_id }, { db, embedding: 'skip' });
    await db`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id, stage, selected_offering_code)
      VALUES (${workspaceId}::uuid, ${old.conversation_id}::uuid, ${old.contact.id}::uuid, 'course_selected', 'ingles_2')`;
    const first = await capture('Sigamos con lo que elegí');
    const second = await capture('Quiero prepararme para el trabajo');
    const [one, replay] = await Promise.all([ingestCapturedWhatsAppPreview(first.id), ingestCapturedWhatsAppPreview(first.id)]);
    expect(one.conversationId).toBe(old.conversation_id);
    expect(replay).toEqual(one);
    expect((await ingestCapturedWhatsAppPreview(second.id)).batchId).toBe(one.batchId);
    await db`UPDATE inbound_batches SET due_at = now() WHERE id = ${one.batchId}::uuid`;

    const draft = 'Podemos enfocarnos en situaciones de trabajo. En qué tipo de tarea usas más el inglés?';
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [draft], call_offer: null }, proposed_action: { type: 'none' },
        used_fact_ids: [], used_memory_ids: [], memory_candidates: [],
      }) }] }] }));
    const respond = fetcher.getMockImplementation()!;
    let concurrent: Awaited<ReturnType<typeof runCapturedWhatsAppPreview>> | undefined;
    fetcher.mockImplementationOnce(async (...args) => {
      concurrent = await runCapturedWhatsAppPreview(first.id, 'synthetic-provider-key');
      return respond(...args);
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const result = await runCapturedWhatsAppPreview(first.id, 'synthetic-provider-key');
      expect(result).toMatchObject({ conversationId: old.conversation_id, outcome: 'draft', messages: [draft] });
      expect(concurrent).toMatchObject({ outcome: 'absorbed' });
      expect(await runCapturedWhatsAppPreview(first.id, 'synthetic-provider-key')).toMatchObject({ replayed: true, messages: [draft] });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, requestInit] = fetcher.mock.calls[0]!;
      expect(url).toBe('https://api.deepseek.com/responses');
      const body = JSON.parse(String(requestInit?.body));
      expect(body.instructions.includes(priorReply)).toBe(true);
      expect(body.instructions.includes('ingles_2')).toBe(true);
      expect(body.input).toContain('Sigamos con lo que elegí');
      expect(body.input).toContain('Quiero prepararme para el trabajo');
    } finally { vi.unstubAllGlobals(); }

    const proof = await db`SELECT e.provider, c.status, c.channel_thread_id = e.channel_thread_id AS same_thread,
      (SELECT selected_offering_code FROM conversation_sales_context_states_v1 WHERE conversation_id = c.id) AS course,
      (SELECT count(*)::int FROM outbound_deliveries WHERE conversation_id = c.id) AS sends,
      (SELECT count(*)::int FROM agent_decisions WHERE turn_id = m.id) AS decisions
      FROM channel_events e JOIN messages m ON m.source_event_id = e.id JOIN conversations c ON c.id = m.conversation_id
      WHERE e.external_message_id = ${first.messageId}`;
    expect([...proof]).toEqual([{ provider: 'whatsapp_cloud', status: 'open', same_thread: true, course: 'ingles_2', sends: 0, decisions: 0 }]);

    const inProgress = await capture('Me interesa saber el horario');
    const pending = await ingestCapturedWhatsAppPreview(inProgress.id);
    await db`UPDATE inbound_batches SET due_at = now() WHERE id = ${pending.batchId}::uuid`;
    const newest = await capture('En realidad, ya encontré el horario');
    const concurrentFetch = vi.fn<typeof fetch>(async (...args) => {
      await ingestCapturedWhatsAppPreview(newest.id);
      return fetcher(...args);
    });
    vi.stubGlobal('fetch', concurrentFetch);
    try {
      expect(await runCapturedWhatsAppPreview(inProgress.id, 'synthetic-provider-key'))
        .toMatchObject({ outcome: 'superseded', messages: [] });
      expect(concurrentFetch).toHaveBeenCalledTimes(1);
      expect((await ingestCapturedWhatsAppPreview(newest.id)).batchId).not.toBe(pending.batchId);
    } finally { vi.unstubAllGlobals(); }

    const foreign = await capture('Hola', { ...account, businessAccountId: '77777' });
    await expect(ingestCapturedWhatsAppPreview(foreign.id)).rejects.toMatchObject({ code: 'CAPTURE_NOT_IN_PREVIEW_WORKSPACE' });
    expect(await db`SELECT 1 FROM channel_events WHERE external_message_id = ${foreign.messageId}`).toHaveLength(0);

    const otherBusinessNumber = await capture('Hola', { ...account, phoneNumberId: '83002' });
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '83002');
    await expect(ingestCapturedWhatsAppPreview(otherBusinessNumber.id)).rejects.toMatchObject({ code: 'CANONICAL_WHATSAPP_CHAT_UNRESOLVED' });
    expect(await db`SELECT 1 FROM channel_events WHERE external_message_id = ${otherBusinessNumber.messageId}`).toHaveLength(0);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', account.phoneNumberId);

    // A capture must not change an already waiting Botpress batch. The previous
    // direct batch is still pending after the conversation was interrupted.
    const newestBatch = (await ingestCapturedWhatsAppPreview(newest.id)).batchId;
    await db`UPDATE inbound_batches SET state = 'completed', completed_at = now() WHERE id = ${newestBatch}::uuid`;
    const legacyPending = await processInboundMessage({ schema_version: 1, source: 'botpress', channel: 'whatsapp',
      integration_id: `legacy-${external}`, external_message_id: randomUUID(), external_conversation_id: external,
      external_user_id: `user-${external}`, botpress_conversation_id: external, phone_e164: phone, trace_id: randomUUID(),
      message: { type: 'text', text: 'Un turno de Botpress aún en espera', occurred_at: new Date().toISOString(),
        reply_to_external_message_id: null, metadata: { bot_phone_number_id: account.phoneNumberId } } });
    expect(legacyPending.conversation_id).toBe(old.conversation_id);
    const directPending = await capture('Un turno directo que debe quedar en la bandeja');
    await expect(ingestCapturedWhatsAppPreview(directPending.id)).rejects.toMatchObject({ code: 'BATCH_HAS_NON_PREVIEW_MESSAGES' });
    expect(await db`SELECT 1 FROM channel_events WHERE external_message_id = ${directPending.messageId}`).toHaveLength(0);
    const [legacyBatch] = await db`SELECT state, message_count FROM inbound_batches WHERE id = ${legacyPending.batch.id}::uuid`;
    expect(legacyBatch).toMatchObject({ state: 'waiting', message_count: 1 });

    await db`UPDATE inbound_batches SET state = 'completed', completed_at = now() WHERE id = ${legacyPending.batch.id}::uuid`;
    const optOut = await capture('STOP');
    const optOutBatch = (await ingestCapturedWhatsAppPreview(optOut.id)).batchId;
    await db`UPDATE inbound_batches SET due_at = now() WHERE id = ${optOutBatch}::uuid`;
    const forbiddenFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', forbiddenFetch);
    try {
      expect(await runCapturedWhatsAppPreview(optOut.id, 'synthetic-provider-key'))
        .toMatchObject({ outcome: 'suppressed', messages: [] });
      expect(forbiddenFetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
});
