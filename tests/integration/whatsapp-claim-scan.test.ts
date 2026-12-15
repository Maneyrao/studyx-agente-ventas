import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
let workspaceId: string;
const slug = `claim-scan-${randomUUID()}`;
const account = { businessAccountId: '7893', phoneNumberId: '7894' };
beforeAll(async () => {
  if (!clients.length) return;
  const [row] = await clients[0]`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Claim scan') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(clients[0]).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
});
afterAll(async () => {
  if (!clients.length) return;
  await clients[0]`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id IN
    (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid)`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
  await clients[0]`DELETE FROM workspaces WHERE id=${workspaceId}::uuid`;
  vi.unstubAllEnvs();
  await Promise.all(clients.map(db => db.end()));
});
async function capture(sender: string) {
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  stubWhatsAppPilotFixture({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, '+'+sender, ['turn']);
  const messageId = `wamid.${randomUUID()}`;
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
    payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], clients[0]);
  return messageId;
}
const scope = () => ({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });
run('claim only enqueues captures that have no job yet (C-02)', () => {
  it('creates the job, marks the capture, and never re-reads captures already enqueued', async () => {
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope());
    const messageId = await capture('5491100007001');
    const job = (await jobs.claim('w', 120000))!;
    expect(job).not.toBeNull();
    const [mark] = await clients[0]`SELECT job_enqueued_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${job.captureId}::uuid`;
    expect(mark.job_enqueued_at).not.toBeNull();
    expect(await jobs.finish(job)).toBe(true);
    // An enqueued capture is outside the claim's anti-join: deleting its job proves it is not rescanned/recreated.
    await clients[0]`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${job.captureId}::uuid`;
    expect(await jobs.claim('w', 120000)).toBeNull();
    const [count] = await clients[0]`SELECT count(*)::int AS n FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id WHERE e.message_id=${messageId}`;
    expect(count.n).toBe(0);
  });
  it('adopts a capture whose job was created by code that predates the marker, without a duplicate', async () => {
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope());
    const messageId = await capture('5491100007002');
    const [row] = await clients[0]`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    await clients[0]`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key) VALUES (${row.id}::uuid, ${`${workspaceId}:${account.businessAccountId}:${account.phoneNumberId}:5491100007002`})`;
    const job = (await jobs.claim('w', 120000))!;
    expect(job.captureId).toBe(row.id);
    const [mark] = await clients[0]`SELECT job_enqueued_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${row.id}::uuid`;
    expect(mark.job_enqueued_at).not.toBeNull();
    expect(await jobs.finish(job)).toBe(true);
  });
});
