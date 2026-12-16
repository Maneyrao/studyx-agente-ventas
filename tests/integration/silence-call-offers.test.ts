import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { sendSilenceOffers } from '@/features/conversation/application/silence-call-offers';
import { evaluateVoiceConsent } from '@/features/calls/domain/call-consent';
import { sql } from '@/lib/db/orchestrator';

const daytime = () => new Date('2026-12-13T18:00:00Z'); // 15:00 in Buenos Aires
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function lead(count = 0, invitation?: string, id: string = randomUUID()) {
  const scope = { workspaceSlug: 'studyx', phoneId: 'account-' + id };
  const envelope: InboundEnvelope = { schema_version: 1, source: 'botpress', channel: 'whatsapp',
    integration_id: 'test-' + id, external_message_id: id, external_conversation_id: id,
    external_user_id: id, botpress_conversation_id: id, phone_e164: '+54911' + Math.floor(10_000_000 + Math.random()*89_999_999),
    trace_id: randomUUID(), message: { type: 'text', text: 'Hola', occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null, metadata: { bot_phone_number_id: scope.phoneId } } };
  const f = await processInboundMessage(envelope);
  const cid = f.conversation_id;
  await db!`UPDATE inbound_batches SET state='completed',completed_at=now() WHERE id=${f.batch.id}`;
  await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,call_offer_count,call_offer_status)
    SELECT id,${cid},${f.contact.id},${count},${count ? 'offered' : 'not_offered'} FROM workspaces WHERE slug='studyx'
    ON CONFLICT(workspace_id,conversation_id) DO UPDATE SET call_offer_count=excluded.call_offer_count,call_offer_status=excluded.call_offer_status`;
  await db!`INSERT INTO agent_decisions(turn_id,trace_id,schema_version,intent,decision_kind,response,response_type,next_state,
    reason_code,confidence,model_provider,model_name,prompt_version,payload_hash)
    VALUES (${f.turn_id},${randomUUID()},4,'commercial','reply',${invitation ?? 'Te cuento más.'},${invitation ? 'call_offer' : 'commercial_reply'},'waiting_user',
      'TEST',1,'test','test','test',decode(repeat('ab',32),'hex'))`;
  async function bubble(age: number, part = 0) {
    const [m] = await db!`INSERT INTO messages(contact_id,conversation_id,direction,content,in_reply_to,part_index,created_at)
      VALUES (${f.contact.id},${cid},'outbound',${invitation ?? 'Te cuento más.'},${f.turn_id},${part},now()-make_interval(secs=>${age})) RETURNING id`;
    await db!`INSERT INTO outbound_deliveries(message_id,contact_id,conversation_id,provider,integration_id,channel,destination,
      idempotency_key,provider_message_id,state,submitted_at) VALUES (${m.id},${f.contact.id},${cid},'botpress',${id},
      'whatsapp',${id},${randomUUID()},${randomUUID()},'submitted',now()-make_interval(secs=>${age}))`;
  }
  await bubble(960);
  vi.stubEnv('BOTPRESS_MANAGED_EGRESS_TOKEN','fixture');
  vi.stubEnv('BOTPRESS_MANAGED_EGRESS_BOT_ID','fixture');
  const send = vi.fn(async () => Response.json({ message: { id: randomUUID(), direction: 'outgoing' } }));
  vi.stubGlobal('fetch', send);
  const compose = vi.fn(async () => 'Te gustaría que sigamos por llamada para resolver tus dudas?');
  const execute = (connection = db!) => sendSilenceOffers(connection, scope, { compose, now: daytime,
    sender: (address, check) => createManagedOutboundSender(connection, address, undefined, true, check) });
  return { cid, send, compose, execute, bubble, f, scope, envelope };
}

run('Invitation after silence', () => {
  it('does not compose or send a second invitation after an unanswered multipart call offer', async () => {
    const { compose, execute, send, cid, bubble } = await lead(1, 'Te sirve si te llamo?');
    await bubble(930, 1);
    expect((await execute()).sent).toBe(0);
    expect(compose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await db!`SELECT 1 FROM agent_a_silence_offers WHERE conversation_id=${cid}`).toHaveLength(0);
  });
  // Owner rule 2026-12-16: the invitation of the second reply is the only proactive one.
  it('never invites on silence once an invitation was already counted, even if the last reply carried none', async () => {
    const { compose, execute, send, cid } = await lead(1);
    expect((await execute()).sent).toBe(0);
    expect(compose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await db!`SELECT 1 FROM agent_a_silence_offers WHERE conversation_id=${cid}`).toHaveLength(0);
  });
  it('applies quiet hours by the contact phone, not by a Botpress conversation id that looks like +1', async () => {
    const { compose, execute, send } = await lead(0, undefined, '1' + randomUUID().slice(1));
    expect((await execute()).sent).toBe(1);
    expect(compose).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('skips the offer for an Argentine contact at 03:23 local without composing or sending', async () => {
    const { compose, scope, send, cid } = await lead();
    const result = await sendSilenceOffers(db!, scope, { compose, now: () => new Date('2026-12-13T06:23:00Z'),
      sender: (address, check) => createManagedOutboundSender(db!, address, undefined, true, check) });
    expect(result).toEqual({ sent: 0, stopped: 0, deferred: 1 });
    expect(compose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await db!`SELECT 1 FROM conversation_sales_context_states_v1 WHERE conversation_id=${cid} AND silence_offer_reservation IS NOT NULL`).toHaveLength(0);
  });
  it('keeps a Botpress-owned route on the direct path even with the lane flag on', async () => {
    vi.stubEnv('STUDYX_LANE_SILENCE_OFFER', 'true');
    const { execute, send, cid } = await lead();
    const result = await execute();
    expect(result).toEqual({ sent: 1, stopped: 0, deferred: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await db!`SELECT 1 FROM studyx_private.whatsapp_system_jobs WHERE ledger_id IN (SELECT decision_id FROM agent_a_silence_offers WHERE conversation_id=${cid})`).toHaveLength(0);
  });
  it('rewrites an unconfirmed action before sending the invitation', async () => {
    const { compose, execute, send } = await lead();
    compose.mockResolvedValueOnce('Te llamo ahora.');
    expect((await execute()).sent).toBe(1);
    expect(compose).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('waits for the last bubble, leases once, records the invitation and accepts a live reply', async () => {
    const { cid, send, execute, bubble, f } = await lead(0);
    await bubble(840, 1);
    expect((await execute()).sent).toBe(0);
    await db!`UPDATE outbound_deliveries SET submitted_at=now()-interval '15 minutes' WHERE conversation_id=${cid}
      AND submitted_at>now()-interval '15 minutes'`;
    const other = openLocalTestDatabase();
    try {
      const results = await Promise.all([execute(), execute(other)]);
      expect(results.reduce((sum,r) => sum+r.sent,0)).toBe(1);
    } finally { await other.end(); }
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db!`SELECT call_offer_count,awaiting_reply FROM conversation_sales_context_states_v1 WHERE conversation_id=${cid}`)[0])
      .toMatchObject({call_offer_count:1,awaiting_reply:'call_or_chat'});
    const facts = await new PostgresOrchestrationStore(db!).loadClaimedCallFacts({contact_id:f.contact.id,conversation_id:cid});
    expect(facts.open_offer).toBeTruthy();
    expect(evaluateVoiceConsent({ texts: ['sí'], now: new Date().toISOString(), openOffer: {
      decisionId: facts.open_offer!.decision_id, offeredAt: facts.open_offer!.offered_at } })).toMatchObject({allowed:true,mode:'accepted_offer'});
    expect((await execute()).sent).toBe(0);
    expect(await db!`SELECT id FROM call_sessions WHERE contact_id=${f.contact.id}`).toHaveLength(0);
  });
  it('reserves the last shared slot before the provider returns', async () => {
    const { send, execute, cid } = await lead(0);
    let conflict = '';
    send.mockImplementationOnce(async () => {
      try {
        await db!`UPDATE conversation_sales_context_states_v1 SET call_offer_count=2 WHERE conversation_id=${cid}`;
      } catch (error) { conflict = (error as Error).message; }
      return Response.json({message:{id:randomUUID(),direction:'outgoing'}});
    });
    expect((await execute()).sent).toBe(1);
    expect(conflict).toContain('CALL_OFFER_SLOT_RESERVED');
  });
  it('cancels an invitation when a reply arrives during composition', async () => {
    const { compose, execute, send, envelope } = await lead();
    compose.mockImplementationOnce(async () => {
      await processInboundMessage({...envelope, external_message_id: randomUUID(),trace_id:randomUUID()});
      return 'Te gustaría seguir por llamada?';
    });
    expect((await execute()).stopped).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });
  it('rechecks a refusal after the delivery is reserved, before the provider sees it', async () => {
    const { cid, scope, compose, send } = await lead();
    const result = await sendSilenceOffers(db!, scope, { compose, now: daytime,
      sender: (address, check) => createManagedOutboundSender(db!, address, undefined, true, async () => {
        await db!`UPDATE conversation_sales_context_states_v1 SET call_preference='declined'
          WHERE conversation_id=${cid}`;
        return check();
      }),
    });
    expect(result.stopped).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });
  it('never resends an ambiguous submission or counts it as consent', async () => {
    const { send, execute, cid } = await lead(0);
    send.mockRejectedValueOnce(new Error('timeout'));
    expect((await execute()).stopped).toBe(1);
    await db!`UPDATE agent_a_silence_offers SET lease_until=now() WHERE conversation_id=${cid}`;
    await execute();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db!`SELECT call_offer_count FROM conversation_sales_context_states_v1 WHERE conversation_id=${cid}`)[0].call_offer_count).toBe(0);
    expect(await db!`SELECT f.offered_at FROM agent_a_silence_offers f WHERE f.conversation_id=${cid} AND offered_at IS NOT NULL`).toHaveLength(0);
    await expect(db!`UPDATE conversation_sales_context_states_v1 SET call_offer_count=2 WHERE conversation_id=${cid}`)
      .rejects.toThrow('CALL_OFFER_SLOT_RESERVED');
  });
  it('does not claim historical Botpress work when direct mode has no valid participant', async () => {
    const { execute, cid, compose } = await lead();
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', undefined);
    await execute();
    expect(compose).not.toHaveBeenCalled();
    expect(await db!`SELECT 1 FROM agent_a_silence_offers WHERE conversation_id=${cid}`).toHaveLength(0);
  });
  it('stays quiet while a chat follow-up is queued on the system lane, as when it is scheduled', async () => {
    const { execute, cid, send, compose } = await lead();
    await db!`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at)
      SELECT w.id,c.contact_id,c.id,c.channel_thread_id,'queued',now(),'seguimiento',now() FROM conversations c, workspaces w WHERE w.slug='studyx' AND c.id=${cid}::uuid`;
    await execute();
    expect(compose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it('blocks chat preference, checkout and an exhausted budget', async () => {
    const { execute, cid, send, compose } = await lead(2);
    await execute();
    await db!`UPDATE conversation_sales_context_states_v1 SET call_offer_count=0,call_preference='chat' WHERE conversation_id=${cid}`;
    await execute();
    await db!`UPDATE conversation_sales_context_states_v1 SET call_preference='unknown',stage='plan_selected' WHERE conversation_id=${cid}`;
    await execute();
    expect(compose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
