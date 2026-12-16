import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { WhatsAppNewerInboundError } from '@/features/messaging/adapters/whatsapp-turn-ownership';
import { sql } from '@/lib/db/orchestrator';

/**
 * Production incident (2026-12-14/15): a customer's phone delivered three messages hours late and out of order.
 * "Newer" was decided by the phone clock (occurred_at), so the message that ARRIVED last was held forever and
 * no reply ever included it. The rule under test: arrival order (received_at) decides what is newer; the
 * phone clock only orders messages inside one batch.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const slug = `arrival-order-${randomUUID()}`;
const scope = { workspaceId: '', wabaId: '661101', phoneNumberId: '661102' };
let sender = '';
function newCustomer() {
  sender = '1555' + randomInt(10000000, 99999999);
  stubWhatsAppPilotFixture(scope, '+' + sender, ['turn', 'message', 'projection']);
}

beforeAll(async () => {
  if (!db) return;
  const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Arrival order') RETURNING id`;
  scope.workspaceId = w.id as string;
  await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
});
afterAll(async () => {
  if (!db) return;
  await db`UPDATE inbound_batches SET state='abandoned',completed_at=coalesce(completed_at,now()),claim_token=NULL,
    claimed_by=NULL,claimed_at=NULL,lease_until=NULL WHERE contact_id IN
    (SELECT contact_id FROM workspace_contacts WHERE workspace_id=${scope.workspaceId}::uuid)`;
  vi.unstubAllEnvs(); await db.end(); await sql.end();
});

const ms = (n: number) => new Date(Date.now() + n);
async function arrive(text: string, phoneAt: Date, receivedAt: Date) {
  const id = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
    kind: 'message', status: '', message_id: id, occurred_at: phoneAt.toISOString(),
    payload: { message: { id, from: sender, type: 'text', text: { body: text } } },
  }], db!);
  await db!`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=${receivedAt.toISOString()}::timestamptz WHERE message_id=${id}`;
  const [capture] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
  // whatsapp_inbox_claim enqueues lazily; the same enqueue statement, without leasing anything.
  await db!`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key) SELECT e.id,
    e.workspace_id::text||':'||e.business_account_id||':'||e.phone_number_id||':'||(e.payload #>> '{message,from}')
    FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=${capture.id}::uuid ON CONFLICT DO NOTHING`;
  return capture.id as string;
}
const ingest = (captureId: string) => ingestDirectWhatsAppCapture(captureId, scope, 1);
const finishJob = async (captureId: string) => {
  await db!`UPDATE studyx_private.whatsapp_inbox_jobs SET state='completed' WHERE capture_id=${captureId}::uuid`;
  // Delivery closes the batch in production; the next capture then opens its own batch.
  await db!`UPDATE inbound_batches SET state='completed',completed_at=now() WHERE id IN
    (SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${captureId}::uuid) AND state<>'completed'`;
};
function proposal(text: string) {
  return {
    decision: { schema_version: 3 as const, intent: 'commercial' as const, kind: 'reply' as const, response: text,
      response_type: 'commercial_reply' as const, business_action: null, memory_candidates: [], missing_information: [],
      next_state: 'completed' as const, reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
    model: { provider: 'deepseek-direct' as const, model: 'fixture', prompt_version: 'fixture' },
    supports_send_fencing: true, supports_turn_supersession: true,
  };
}
const commit = (turnId: string, text: string) => commitAgentDecision({
  ...proposal(text), turn_id: turnId, trace_id: randomUUID(), transport_ownership: { scope, revision: 1 },
});
const decisionOf = async (turnId: string) => (await db!`SELECT decision_kind,reason_code FROM agent_decisions WHERE turn_id=${turnId}::uuid`)[0];
const intervention = async (turnId: string) => (await db!`SELECT content FROM agent_intervention_inbound_v1(${turnId}::uuid)`).map(r => r.content);
const sendersOutbounds = async (conversationId: string) => Number((await db!`SELECT count(*) FROM messages WHERE conversation_id=${conversationId}::uuid AND direction='outbound'`)[0].count);

run('arrival order decides what is newer (incident 2026-12-14)', () => {
  it('replays the incident: 3 messages typed :18/:23/:33, delivered 23 -> 18 -> 33 hours apart; none is held or left unanswered', async () => {
    newCustomer();
    const typed = Date.now() - 20 * 3_600_000;
    const c23 = await arrive('incidente :23', new Date(typed + 5_000), ms(-3 * 3_600_000));
    const t23 = await ingest(c23);
    await commit(t23.turnId, 'respuesta al :23');
    await finishJob(c23);
    const c18 = await arrive('incidente :18', new Date(typed), ms(-2 * 3_600_000));
    const t18 = await ingest(c18);
    // Before the fix: the :23 capture has a later phone clock and its job is completed -> WHATSAPP_NEWER_INBOUND (held forever).
    await expect(commit(t18.turnId, 'respuesta al :18')).resolves.toMatchObject({ status: 'committed' });
    expect(await decisionOf(t18.turnId)).toMatchObject({ decision_kind: 'reply' });
    await finishJob(c18);
    const c33 = await arrive('incidente :33', new Date(typed + 15_000), ms(-1_000));
    const t33 = await ingest(c33);
    await expect(commit(t33.turnId, 'respuesta al :33')).resolves.toMatchObject({ status: 'committed' });
    for (const t of [t23, t18, t33]) expect(await decisionOf(t.turnId)).toMatchObject({ decision_kind: 'reply' });
    expect(await sendersOutbounds(t18.conversationId)).toBe(3);
  });

  it('a late message that arrived within the phone-clock trust window (<10 min) is also answered, not superseded by the older arrival', async () => {
    newCustomer();
    const earlier = await arrive('B teléfono tarde', ms(-60_000), ms(-50_000));
    const b = await ingest(earlier);
    await commit(b.turnId, 'respuesta a B');
    await finishJob(earlier);
    const late = await arrive('A teléfono temprano', ms(-120_000), ms(-1_000));
    const a = await ingest(late);
    await expect(commit(a.turnId, 'respuesta a A')).resolves.toMatchObject({ status: 'committed' });
    expect(await decisionOf(a.turnId)).toMatchObject({ decision_kind: 'reply' });
  });

  it('fast race A,B 5 s apart (B arrives first, A is typed first): one reply that includes both, in arrival order', async () => {
    newCustomer();
    const t0 = Date.now();
    const cB = await arrive('B carrera', new Date(t0 + 5_000), ms(-4_000));
    const b = await ingest(cB);                                  // B is being generated
    const cA = await arrive('A carrera', new Date(t0), ms(-2_000));   // A arrives 2 s later, typed 5 s earlier
    // B's stale proposal is persisted as suppressed because A (arrived later) still has a live job.
    await commit(b.turnId, 'respuesta B');
    expect(await decisionOf(b.turnId)).toMatchObject({ decision_kind: 'suppress', reason_code: 'SUPERSEDED_BY_NEWER_INBOUND' });
    await finishJob(cB);
    const a = await ingest(cA);
    expect(await intervention(a.turnId)).toEqual(['B carrera', 'A carrera']);
    const before = await sendersOutbounds(a.conversationId);
    await expect(commit(a.turnId, 'una respuesta para A y B')).resolves.toMatchObject({ status: 'committed' });
    expect(await sendersOutbounds(a.conversationId)).toBe(before + 1);
    expect((await db!`SELECT count(*) FROM agent_decisions WHERE turn_id=${b.turnId}::uuid AND decision_kind='reply'`)[0].count).toBe('0');
  });

  it('still holds a stale turn when a newer arrival exists but cannot be answered (legacy contract)', async () => {
    newCustomer();
    const c1 = await arrive('quarantine base', ms(-3_000), ms(-3_000));
    const t1 = await ingest(c1);
    const c2 = await arrive('nuevo', ms(-1_000), ms(-1_000));
    await db!`UPDATE studyx_private.whatsapp_inbox_jobs SET state='dead' WHERE capture_id=${c2}::uuid`;
    await expect(commit(t1.turnId, 'x')).rejects.toBeInstanceOf(WhatsAppNewerInboundError);
  });
});
