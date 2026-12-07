import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { reconcileMetaTestStatuses, sendMetaTestPart, signalMetaTestTyping } from '@/features/messaging/adapters/meta-test-delivery';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { AmbiguousChannelError, ConfirmedChannelError, type MessageChannel } from '@/features/messaging/ports/message-channel';
import { sql } from '@/lib/db/orchestrator';
import { WhatsAppCloudChannel } from '@/features/messaging/adapters/whatsapp-cloud.channel';
import { authorizeDeliveryContinuation } from '@/lib/services/delivery-continuation.service';
import { ingestMetaTestCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { openLocalTestDatabase } from '../helpers/db';

describe.skipIf(!process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview'))('fenced direct Meta test transport', () => {
  const slug = `meta-transport-${randomUUID()}`;
  const account = { businessAccountId: '670101', phoneNumberId: '670102' };
  const integrationId = `${account.businessAccountId}:${account.phoneNumberId}`;
  let db: ReturnType<typeof openLocalTestDatabase>, workspaceId: string;

  beforeAll(async () => {
    db = openLocalTestDatabase();
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', account.businessAccountId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', account.phoneNumberId);
    const [workspace] = await db`INSERT INTO workspaces (slug,display_name,environment)
      VALUES (${slug},'Local delivery fixture','sandbox') RETURNING id`;
    workspaceId = workspace.id;
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  async function capture(phone: string, text = 'Hola') {
    const id = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: id, status: '',
      occurred_at: new Date().toISOString(), payload: { message: { id, type: 'text', from: phone.slice(1), text: { body: text } } } }], db);
    const [row] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    return row.id as string;
  }
  async function prepare(optOut = false) {
    const phone = `+1512${randomInt(1e8, 1e9)}`;
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', phone);
    const { turnId } = await ingestMetaTestCapture(await capture(phone, optOut ? 'STOP' : 'Hola'));
    const traceId = randomUUID();
    const decision = await commitAgentDecision({ turn_id: turnId, trace_id: traceId,
      supports_send_fencing: true, supports_multi_outbound: true,
      ...(optOut ? {} : { agent_turn_v2: { schema_version: 2 as const, conversation_only: true, proposal: {
        schema_version: 1 as const,
        move: { schema_version: 1 as const, move: 'ask_course_information' as const, secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Podemos seguir por acá.'], call_offer: null }, proposed_action: { type: 'none' as const },
        course_mentions: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      } } }),
      decision: { schema_version: 3, intent: optOut ? 'opt_out' : 'commercial', kind: 'reply',
        response: optOut ? 'Listo, no te enviaremos más mensajes.' : 'Podemos seguir por acá.',
        response_type: optOut ? 'opt_out_ack' : 'commercial_reply', business_action: null, memory_candidates: [], missing_information: [],
        next_state: 'completed', reason_code: optOut ? 'EXPLICIT_OPT_OUT_ACK' : 'INFORMATION', confidence: 0.9, retrieval_used: null },
      model: { provider: 'deepseek-direct', model: 'fixture', prompt_version: 'transport-fixture' } });
    const { id, content: text, delivery_attempt: attempt } = decision.outbound!;
    const input = { workspaceId, ...account, phone, traceId, part: { id, text, attempt } };
    const wamid = `wamid.${randomUUID()}`;
    const sendText = vi.fn<MessageChannel['sendText']>().mockResolvedValue({ providerMessageId: wamid, acceptedAt: new Date().toISOString() });
    const channel: MessageChannel = { channel: 'whatsapp', provider: 'whatsapp_cloud', integrationId, maxTextLength: 4096, sendText };
    return { input, channel, sendText, wamid };
  }
  async function report(wamid: string, phone: string, status: string, scope = account) {
    await captureWhatsAppWebhookBatch(slug, scope, [{ kind: 'status', message_id: wamid, status,
      occurred_at: new Date().toISOString(), payload: { id: wamid, recipient_id: phone.slice(1), status } }], db);
    await reconcileMetaTestStatuses(workspaceId, account.businessAccountId, account.phoneNumberId);
  }
  async function state(id: string) {
    const [row] = await db`SELECT od.state,od.provider_message_id,od.delivered_at,oe.state AS outbox,
      od.reconciliation_state FROM outbound_deliveries od JOIN outbox_events oe ON oe.delivery_id=od.id WHERE od.message_id=${id}::uuid`;
    return row;
  }

  it('sends once across parallel workers, preserves acceptance, and advances only on scoped signed receipts', async () => {
    const { input, channel, sendText, wamid } = await prepare();
    await Promise.all([sendMetaTestPart(input, channel), sendMetaTestPart(input, channel)]);
    expect(await sendMetaTestPart(input, channel)).toEqual({ outcome: 'accepted' });
    expect(sendText).toHaveBeenCalledExactlyOnceWith({ destination: input.phone, text: input.part.text, correlationId: input.part.id });
    expect(await state(input.part.id)).toMatchObject({ state: 'submitted', provider_message_id: wamid, delivered_at: null, outbox: 'published' });
    await report(wamid, input.phone, 'read', { ...account, phoneNumberId: '90099' });
    await report(wamid, '+151222222222', 'read');
    await report(wamid, input.phone, 'sent');
    expect(await sendMetaTestPart(input, channel)).toEqual({ outcome: 'sent' });
    expect((await state(input.part.id)).state).toBe('submitted');
    await report(wamid, input.phone, 'failed');
    expect((await sendMetaTestPart(input, channel)).outcome).toBe('failed');
    await report(wamid, input.phone, 'read');
    await report(wamid, input.phone, 'delivered');
    await report(wamid, input.phone, 'sent');
    await report(wamid, input.phone, 'failed');
    expect(await sendMetaTestPart(input, channel)).toEqual({ outcome: 'read' });
    expect((await state(input.part.id)).state).toBe('delivered');
    expect(sendText).toHaveBeenCalledTimes(1);
  });
  it('projects a persisted acceptance after restart and handles a delivered receipt arriving before the HTTP response', async () => {
    const { input, wamid } = await prepare();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        messaging_product: 'whatsapp', type: 'text', text: { body: input.part.text }, to: input.phone,
      });
      await report(wamid, input.phone, 'delivered');
      expect((await state(input.part.id)).state).toBe('leased');
      return Response.json({ messages: [{ id: wamid }] });
    });
    const channel = new WhatsAppCloudChannel({ accessToken: 'fixture', graphApiVersion: 'v23.0',
      phoneNumberId: account.phoneNumberId, integrationId, timeoutMs: 1000, fetchImpl });
    expect(await sendMetaTestPart(input, channel)).toEqual({ outcome: 'delivered' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await state(input.part.id)).state).toBe('delivered');

    const restart = await prepare();
    await authorizeDeliveryContinuation({ outbound_id: restart.input.part.id, delivery_attempt: restart.input.part.attempt,
      trace_id: restart.input.traceId, workspaceSlug: slug });
    // Simulate exit after the provider's acceptance was saved, before projecting it to history.
    await db`INSERT INTO studyx_private.meta_test_deliveries
      (outbound_id,attempt,trace_id,workspace_id,business_account_id,phone_number_id,destination,provider_message_id,accepted_at)
      VALUES (${restart.input.part.id}::uuid,1,${restart.input.traceId}::uuid,${workspaceId}::uuid,
        ${account.businessAccountId},${account.phoneNumberId},${restart.input.phone},${restart.wamid},now())`;
    expect(await sendMetaTestPart(restart.input, restart.channel)).toEqual({ outcome: 'accepted' });
    expect(await state(restart.input.part.id)).toMatchObject({ state: 'submitted', outbox: 'published', delivered_at: null });
    expect(restart.sendText).not.toHaveBeenCalled();
    expect(await reconcileMetaTestStatuses(workspaceId, account.businessAccountId, account.phoneNumberId)).toBe(0);
  });
  it('keeps timeouts uncertain and explicit HTTP rejections failed across retries', async () => {
    for (const ambiguous of [true, false]) {
      const { input, channel, sendText } = await prepare();
      sendText.mockRejectedValueOnce(ambiguous ? new AmbiguousChannelError() : new ConfirmedChannelError('config_error', 'WHATSAPP_190'));
      for (let n = 0; n < 2; n++) expect((await sendMetaTestPart(input, channel)).outcome).toBe(ambiguous ? 'uncertain' : 'failed');
      expect(await state(input.part.id)).toMatchObject({ provider_message_id: null, delivered_at: null,
        reconciliation_state: ambiguous ? 'ambiguous_paused' : 'abandoned' });
      expect(sendText).toHaveBeenCalledTimes(1);
    }
  });
  async function retryDue(id: string) {
    await db`UPDATE studyx_private.meta_test_deliveries SET retry_available_at=now()-interval '1 second'
      WHERE outbound_id=${id}::uuid AND retry_available_at IS NOT NULL`;
  }
  it('retries an explicit Graph 429 after its deadline exactly once before acceptance, even under concurrency', async () => {
    const { input, wamid } = await prepare();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 130429 } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ messages: [{ id: wamid }] }));
    const channel = new WhatsAppCloudChannel({ accessToken: 'fixture', graphApiVersion: 'v23.0',
      phoneNumberId: account.phoneNumberId, integrationId, timeoutMs: 500, fetchImpl });
    expect(await sendMetaTestPart(input, channel)).toMatchObject({ outcome: 'retry_pending', retryAfterSeconds: 5 });
    expect((await sendMetaTestPart(input, channel)).outcome).toBe('retry_pending');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await retryDue(input.part.id);
    await Promise.all([sendMetaTestPart(input, channel),sendMetaTestPart(input, channel)]);
    expect((await sendMetaTestPart(input, channel)).outcome).toBe('accepted');
    expect((await state(input.part.id)).state).toBe('submitted');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('stops after three explicit refusals and rechecks freshness before a retry', async () => {
    const f = await prepare();
    f.sendText.mockRejectedValue(new ConfirmedChannelError('transient','WHATSAPP_429'));
    for (const outcome of ['retry_pending','retry_pending','failed','failed']) {
      expect((await sendMetaTestPart(f.input, f.channel)).outcome).toBe(outcome);
      await retryDue(f.input.part.id);
    }
    expect(f.sendText).toHaveBeenCalledTimes(3);
    const stale = await prepare();
    stale.sendText.mockRejectedValueOnce(new ConfirmedChannelError('transient','WHATSAPP_429'));
    expect((await sendMetaTestPart(stale.input, stale.channel)).outcome).toBe('retry_pending');
    await retryDue(stale.input.part.id);
    await capture(stale.input.phone,'STOP');
    expect((await sendMetaTestPart(stale.input, stale.channel)).outcome).toBe('held');
    expect(stale.sendText).toHaveBeenCalledTimes(1);
    const gateway = await prepare();
    gateway.sendText.mockRejectedValue(new ConfirmedChannelError('transient','WHATSAPP_502'));
    for (let n=0;n<2;n++) expect((await sendMetaTestPart(gateway.input, gateway.channel)).outcome).toBe('uncertain');
    expect(gateway.sendText).toHaveBeenCalledTimes(1);
  });
  it('sends a best-effort read/typing indication for a verified inbound only, without touching outgoing delivery', async () => {
    const phone = `+1512${randomInt(1e8, 1e9)}`;
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS',phone);
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fake-typing-token');
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const captureId = await capture(phone);
    const { batchId } = await ingestMetaTestCapture(captureId);
    const [inbound] = await db`SELECT message_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${captureId}::uuid`;
    const fetchImpl=vi.fn<typeof fetch>().mockRejectedValue(new Error('unavailable'));
    await signalMetaTestTyping(batchId,fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    await db`UPDATE inbound_batches SET state='claimed',claim_token=gen_random_uuid(),claimed_by='meta-test:fixture',
      claimed_at=now(),lease_until=now()+interval '1 minute' WHERE id=${batchId}::uuid`;
    await signalMetaTestTyping(batchId,fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ messaging_product:'whatsapp', status:'read',
      message_id:inbound.message_id, typing_indicator:{ type:'text' } });
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS','+151200000000');
    await signalMetaTestTyping(batchId,fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('refuses a mismatched recipient, changed content, wrong trace/attempt, workspace, channel, allowlist, closed window or revoked consent', async () => {
    const { input, channel, sendText } = await prepare();
    const wrongPhone = '+151233333333';
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', `${input.phone},${wrongPhone}`);
    for (const data of [{ ...input, workspaceId: randomUUID() }, { ...input, traceId: randomUUID() },
      { ...input, phone: wrongPhone }, { ...input, part: { ...input.part, text: 'Otro texto' } },
      { ...input, part: { ...input.part, attempt: 2 } }]) expect((await sendMetaTestPart(data, channel)).outcome).toBe('held');
    expect((await sendMetaTestPart(input, { ...channel, provider: 'botpress' })).outcome).toBe('held');
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', wrongPhone);
    expect((await sendMetaTestPart(input, channel)).outcome).toBe('held');
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', input.phone);
    await db`UPDATE contact_channel_permissions p SET reply_window_expires_at=now() - interval '1 minute'
      FROM contacts c WHERE c.id=p.contact_id AND c.phone=${input.phone}`;
    expect(await sendMetaTestPart(input, channel)).toMatchObject({ outcome: 'held', reason: 'WHATSAPP_WINDOW_CLOSED' });
    await db`UPDATE contact_channel_permissions p SET reply_window_expires_at=now()+interval '24 hours', consent_status='revoked'
      FROM contacts c WHERE c.id=p.contact_id AND c.phone=${input.phone}`;
    expect(await sendMetaTestPart(input, channel)).toMatchObject({ outcome: 'held', reason: 'CONSENT_REVOKED' });
    expect(sendText).not.toHaveBeenCalled();
  });
  it('permits only the first acknowledged revocation, based on the actual inbound permission transition', async () => {
    const ack = await prepare(true);
    await report('wamid.unrelated', ack.input.phone, 'read'); // A status never supersedes an inbound turn.
    expect(await sendMetaTestPart(ack.input, ack.channel)).toEqual({ outcome: 'accepted' });
    expect(await sendMetaTestPart(ack.input, ack.channel)).toEqual({ outcome: 'accepted' });
    expect(ack.sendText).toHaveBeenCalledTimes(1);

    const revokedAgain = await prepare(true);
    // Link a later explicit revocation before attempting the stale acknowledgement.
    await ingestMetaTestCapture(await capture(revokedAgain.input.phone, 'STOP'));
    expect((await sendMetaTestPart(revokedAgain.input, revokedAgain.channel)).outcome).toBe('held');
    expect(revokedAgain.sendText).not.toHaveBeenCalled();

    const removedProof = await prepare(true);
    await db`UPDATE contact_channel_permissions p SET evidence_event_id=NULL FROM contacts c
      WHERE p.contact_id=c.id AND c.phone=${removedProof.input.phone}`;
    expect((await sendMetaTestPart(removedProof.input, removedProof.channel)).outcome).toBe('held');
    expect(removedProof.sendText).not.toHaveBeenCalled();
  });
  it('holds stale output when a new message was captured before canonical ingestion', async () => {
    const { input, channel, sendText } = await prepare();
    await capture(input.phone, 'STOP');
    expect(await sendMetaTestPart(input, channel)).toEqual({ outcome: 'held', reason: 'NEWER_INBOUND' });
    expect(sendText).not.toHaveBeenCalled();
  });
});
