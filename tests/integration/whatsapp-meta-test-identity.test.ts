import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { ingestCapturedWhatsAppPreview, ingestMetaTestCapture } from '@/lib/services/ingestion.service';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { openLocalTestDatabase } from '../helpers/db';
import type { WhatsAppWebhookAccount } from '@/features/messaging/adapters/whatsapp-webhook';

const enabled = process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview') === true;
describe.skipIf(!enabled)('Meta test number identity on the dedicated local database', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `meta-ingress-${randomUUID()}`;
  const otherSlug = `other-${randomUUID()}`;
  const prodSlug = `prod-${randomUUID()}`;
  const account = { businessAccountId: '5191001', phoneNumberId: '5191002' };
  const integration = `${account.businessAccountId}:${account.phoneNumberId}`;
  let workspaceId: string;

  beforeAll(async () => {
    db = openLocalTestDatabase();
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', account.businessAccountId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', account.phoneNumberId);
    const [workspace] = await db`INSERT INTO workspaces (slug, display_name, environment) VALUES
      (${slug}, 'Local sender proof', 'sandbox') RETURNING id`;
    workspaceId = workspace.id;
    await db`INSERT INTO workspaces (slug, display_name, environment) VALUES
      (${otherSlug}, 'Other tenant', 'staging'), (${prodSlug}, 'Local live-environment fixture', 'production')`;
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  const sender = () => `1519${randomInt(1e8, 1e9)}`;
  const capture = async (from: string, options: { account?: WhatsAppWebhookAccount; slug?: string;
    body?: string; type?: string; payloadId?: string; status?: boolean } = {}) => {
    const wamid = `wamid.${randomUUID()}`;
    const base = { message_id: wamid, occurred_at: new Date().toISOString() };
    await captureWhatsAppWebhookBatch(options.slug ?? slug, options.account ?? account, [options.status
      ? { ...base, kind: 'status', status: 'read', payload: { id: wamid, status: 'read' } }
      : { ...base, kind: 'message', status: '', payload: { message: { id: options.payloadId ?? wamid,
        type: options.type ?? 'text', from, text: { body: options.body ?? 'Hola' } } } }], db);
    const [receipt] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${wamid}`;
    return { id: String(receipt.id), wamid };
  };

  it('creates once under concurrent delivery, binds the verified sender and preserves the chat on subsequent texts', async () => {
    const from = sender();
    const phone = `+${from}`;
    const first = await capture(from);
    const [one, replay] = await Promise.all([ingestMetaTestCapture(first.id), ingestMetaTestCapture(first.id)]);
    expect(one.phone).toBe(phone);
    expect(replay).toEqual(one);
    const second = await capture(from, { body: '¿Puedo seguir por acá?' });
    const two = await ingestMetaTestCapture(second.id);
    expect(two).toMatchObject({ phone, batchId: one.batchId, conversationId: one.conversationId });
    expect(two.turnId).not.toBe(one.turnId);
    const rows = await db`SELECT t.provider,t.integration_id,t.external_conversation_id,t.metadata,
        c.phone, wm.workspace_id, co.status, m.id AS turn_id, i.preview_batch_id
      FROM studyx_private.whatsapp_webhook_inbox i
      JOIN public.channel_events e ON e.external_message_id = i.message_id
      JOIN public.channel_threads t ON t.id = e.channel_thread_id
      JOIN public.messages m ON m.source_event_id = e.id JOIN public.conversations co ON co.id = m.conversation_id
      JOIN public.contacts c ON c.id = co.contact_id JOIN public.workspace_contacts wm ON wm.contact_id = c.id
      WHERE i.id IN (${first.id}::uuid,${second.id}::uuid) AND co.channel_thread_id = t.id`;
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ provider: 'whatsapp_cloud', integration_id: integration,
      external_conversation_id: `${integration}:${phone}`, phone, workspace_id: workspaceId, status: 'open',
      preview_batch_id: one.batchId, metadata: { workspace_id: workspaceId, business_account_id: account.businessAccountId,
        external_user_id: phone, bot_phone_number_id: account.phoneNumberId } });
    await expect(ingestCapturedWhatsAppPreview(first.id)).rejects.toMatchObject({ code: 'CANONICAL_WHATSAPP_CHAT_UNRESOLVED' });
    expect(await db`SELECT id FROM outbound_deliveries WHERE conversation_id = ${one.conversationId}::uuid`).toHaveLength(0);
    await db`UPDATE conversations SET status = 'closed' WHERE id = ${one.conversationId}::uuid`;
    expect(await ingestMetaTestCapture(first.id)).toEqual(one);
    expect(await db`SELECT * FROM conversations co JOIN contacts c ON c.id = co.contact_id
      WHERE c.phone = ${phone} AND co.status = 'open'`).toHaveLength(0);
  });

  it('preserves leading and trailing whitespace from the signed receipt, including on replay', async () => {
    const from = sender();
    const body = ' \t\n\u00a0¿Cómo sigo?\nGracias.\u2003\r\n ';
    const receipt = await capture(from, { body });
    const turn = await ingestMetaTestCapture(receipt.id);
    const [saved] = await db`SELECT m.content, i.payload #>> '{message,text,body}' AS original
      FROM messages m JOIN studyx_private.whatsapp_webhook_inbox i ON i.preview_batch_id = m.batch_id
      WHERE m.id = ${turn.turnId}::uuid AND i.id = ${receipt.id}::uuid`;
    expect(saved).toEqual({ content: body, original: body });
    expect(await ingestMetaTestCapture(receipt.id)).toEqual(turn);
    const blank = await capture(from, { body: ' \t\r\n\u00a0' });
    await expect(ingestMetaTestCapture(blank.id)).rejects.toMatchObject({ code: 'INVALID_TEXT' });
  });

  it('rejects a pre-existing unbound or Botpress conversation without adopting or closing it', async () => {
    for (const legacy of [false, true]) {
      const from = sender();
      const [c] = await db`INSERT INTO contacts (phone, channel_origin) VALUES (${'+' + from}, 'whatsapp') RETURNING id`;
      await db`INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status, source_channel)
        VALUES (${workspaceId}::uuid, ${c.id}::uuid, 'active', 'whatsapp')`;
      const thread = legacy ? (await db`INSERT INTO channel_threads (contact_id, provider, integration_id, channel, external_conversation_id)
        VALUES (${c.id}::uuid, 'botpress', ${randomUUID()}, 'whatsapp', ${randomUUID()}) RETURNING id`)[0].id : null;
      const [conv] = await db`INSERT INTO conversations (contact_id, channel, channel_thread_id)
        VALUES (${c.id}::uuid,'whatsapp',${thread}::uuid) RETURNING id`;
      const receipt = await capture(from);
      await expect(ingestMetaTestCapture(receipt.id)).rejects.toMatchObject({ code: 'META_TEST_THREAD_SCOPE_CONFLICT' });
      expect(await db`SELECT id FROM channel_events WHERE external_message_id = ${receipt.wamid}`).toHaveLength(0);
      const [unchanged] = await db`SELECT status,channel_thread_id FROM conversations WHERE id = ${conv.id}::uuid`;
      expect(unchanged).toEqual({ status: 'open', channel_thread_id: thread });
    }
  });

  it('rolls back a new receipt if the existing window contains an unverified inbound', async () => {
    const from = sender();
    const first = await ingestMetaTestCapture((await capture(from)).id);
    await db`INSERT INTO messages (contact_id, conversation_id, batch_id, direction, content)
      SELECT contact_id, conversation_id, id, 'inbound', 'local unsigned fixture' FROM inbound_batches
      WHERE id = ${first.batchId}::uuid`;
    const next = await capture(from);
    await expect(ingestMetaTestCapture(next.id)).rejects.toMatchObject({ code: 'META_TEST_BATCH_SCOPE_CONFLICT' });
    expect(await db`SELECT id FROM channel_events WHERE external_message_id = ${next.wamid}`).toHaveLength(0);
    const [receipt] = await db`SELECT preview_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id = ${next.id}::uuid`;
    expect(receipt.preview_batch_id).toBeNull();
  });

  it('does not create memberships for phones in a different workspace', async () => {
    const from = sender();
    const [c] = await db`INSERT INTO contacts (phone, channel_origin) VALUES (${'+' + from}, 'whatsapp') RETURNING id`;
    await db`INSERT INTO workspace_contacts (workspace_id,contact_id,lifecycle_status,source_channel)
      SELECT id,${c.id}::uuid,'active','whatsapp' FROM workspaces WHERE slug = ${otherSlug}`;
    await expect(ingestMetaTestCapture((await capture(from)).id)).rejects.toMatchObject({ code: 'META_TEST_CONTACT_SCOPE_CONFLICT' });
    expect(await db`SELECT 1 FROM workspace_contacts WHERE contact_id = ${c.id} AND workspace_id = ${workspaceId}`).toHaveLength(0);
  });

  it('holds foreign, malformed or unsupported captures without creating an inbound event or a contact', async () => {
    const from = sender();
    await expect(ingestMetaTestCapture('invalid')).rejects.toMatchObject({ code: 'INVALID_CAPTURE_ID' });
    const cases = [
      [await capture(from, { slug: otherSlug }), 'CAPTURE_NOT_IN_PREVIEW_WORKSPACE'],
      [await capture(from, { account: { ...account, businessAccountId: '9001002' } }), 'CAPTURE_NOT_IN_PREVIEW_WORKSPACE'],
      [await capture(from, { account: { ...account, phoneNumberId: '9001001' } }), 'CAPTURE_NOT_IN_PREVIEW_WORKSPACE'],
      [await capture(from, { type: 'audio' }), 'MESSAGE_NOT_TEXT'],
      [await capture(from, { status: true }), 'NOT_AN_INBOUND_MESSAGE'],
      [await capture('not-a-sender'), 'SENDER_PHONE_NOT_VERIFIED'],
      [await capture(from, { payloadId: 'wamid.another' }), 'CAPTURE_MESSAGE_ID_MISMATCH'],
    ] as const;
    for (const [receipt, code] of cases) {
      await expect(ingestMetaTestCapture(receipt.id)).rejects.toMatchObject({ name: 'WhatsAppPreviewHold', code });
      expect(await db`SELECT id FROM channel_events WHERE external_message_id = ${receipt.wamid}`).toHaveLength(0);
    }
    try {
      vi.stubEnv('BUSINESS_WORKSPACE_SLUG', prodSlug);
      await expect(ingestMetaTestCapture((await capture(from, { slug: prodSlug })).id))
        .rejects.toMatchObject({ code: 'CAPTURE_NOT_IN_PREVIEW_WORKSPACE' });
    } finally { vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug); }
    expect(await db`SELECT id FROM contacts WHERE phone = ${'+' + from}`).toHaveLength(0);
  });
});
