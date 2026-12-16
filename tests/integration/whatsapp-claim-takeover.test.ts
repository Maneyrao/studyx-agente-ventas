import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { sql } from '@/lib/db/orchestrator';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
const store = new PostgresOrchestrationStore();
let workspaceId: string;
const slug = `claim-takeover-${randomUUID()}`;
const account = { businessAccountId: '8801', phoneNumberId: '8802' };
beforeAll(async () => {
  if (!clients.length) return;
  const [row] = await clients[0]`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Takeover') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(clients[0]).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
});
afterAll(async () => { vi.unstubAllEnvs(); await Promise.all(clients.map(db => db.end())); if (clients.length) await sql.end(); });
async function dueBatch() {
  const id = randomUUID();
  const envelope: InboundEnvelope = { schema_version: 1, source: 'botpress', channel: 'emulator', integration_id: 'takeover',
    external_message_id: id, external_conversation_id: id, external_user_id: id, phone_e164: `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
    trace_id: randomUUID(), message: { type: 'text', text: 'Hola', occurred_at: new Date().toISOString(), reply_to_external_message_id: null } };
  const ingested = await processInboundMessage(envelope);
  await clients[0]`UPDATE inbound_batches SET due_at = now() - interval '1 second' WHERE id = ${ingested.batch.id}`;
  return ingested.batch.id as string;
}
async function leasedJob(sender: string) {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+' + sender, ['turn']);
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
    payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], clients[0]);
  const jobs = new PostgresWhatsAppInboxJobs(clients[0], { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
  const job = await jobs.claim('w', 55_000);
  expect(job).not.toBeNull();
  return { jobs, job: job! };
}
run('safe takeover of a direct batch claim', () => {
  it('keeps the exclusion while the owning job lease is alive', async () => {
    const batch = await dueBatch(); const { job } = await leasedJob('5491100007001');
    expect((await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${job.token}` })).outcome).toBe('claimed');
    expect((await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${randomUUID()}` })).outcome).toBe('absorbed');
  });
  it('lets a new job take over once the owner job settled, rotating the token so the old worker is fenced', async () => {
    const batch = await dueBatch(); const { jobs, job } = await leasedJob('5491100007002');
    const first = await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${job.token}` });
    expect(await jobs.retry({ ...job, resultReason: 'TURN_NOT_COMMITTED' }, 2000)).toBe(true);
    const second = await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${randomUUID()}` });
    expect(second).toMatchObject({ outcome: 'claimed', stolen: true });
    expect(second.claim_token).not.toBe(first.claim_token);
    const [stale] = await clients[0]`SELECT * FROM schedule_inbound_batch_recovery(${batch}::uuid, ${first.claim_token}::uuid, 'AGENT_A_CONTINUATION_REJECTED', 'studyx')`;
    expect(stale.outcome).toBe('not_owner');
  });
  it('takes over when the owner job lease has expired without settling (killed function)', async () => {
    const batch = await dueBatch(); const { job } = await leasedJob('5491100007003');
    await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${job.token}` });
    await clients[0]`UPDATE studyx_private.whatsapp_inbox_jobs SET lease_until = now() - interval '1 second' WHERE token = ${job.token}::uuid`;
    expect((await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${randomUUID()}` })).outcome).toBe('claimed');
  });
  it('never takes over a claim that is not a direct-job claim or a batch that already has a decision path owner', async () => {
    const batch = await dueBatch();
    await store.claimBatch({ batch_id: batch, claimed_by: 'http-route-worker' });
    expect((await store.claimBatch({ batch_id: batch, claimed_by: `whatsapp-direct:${randomUUID()}` })).outcome).toBe('absorbed');
  });
  it('bounds TURN_NOT_COMMITTED waits by capture age without counting them as failures before that', async () => {
    for (const [sender, aged] of [['5491100007004', false], ['5491100007005', true]] as const) {
      const { jobs, job } = await leasedJob(sender);
      if (aged) await clients[0]`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at = now() - interval '31 minutes' WHERE id = ${job.captureId}::uuid`;
      await jobs.retry({ ...job, resultReason: 'TURN_NOT_COMMITTED' }, 2000);
      const [row] = await clients[0]`SELECT failure_count FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id = ${job.captureId}::uuid`;
      expect(row.failure_count).toBe(aged ? 1 : 0);
    }
  });
});
