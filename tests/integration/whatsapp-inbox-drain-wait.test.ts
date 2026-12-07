import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import type { WhatsAppInboxProcessResult } from '@/features/messaging/ports/whatsapp-inbox-jobs';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
let workspaceId: string;
const slug = `inbox-drain-wait-${randomUUID()}`;
const account = { businessAccountId: '7991', phoneNumberId: '7992' };
const scope = () => ({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId });

beforeAll(async () => {
  if (!clients.length) return;
  const [row] = await clients[0]`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Drain wait') RETURNING id`;
  workspaceId = row.id as string;
  await new PostgresWhatsAppRouteStore(clients[0]).create(scope(), 'meta');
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
  await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', message_id: messageId, status: '',
    occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } }], clients[0]);
}

run('drain waits for a pending batch window in PostgreSQL', () => {
  it('reports nothing pending through the runtime role', async () => {
    await clients[0].begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      const [permissions] = await tx`SELECT has_function_privilege(current_user,
        'studyx_private.whatsapp_inbox_next_due_ms(uuid,text,text)','EXECUTE') AS legacy_due`;
      expect(permissions.legacy_due).toBe(false);
      const [row] = await tx`SELECT studyx_private.whatsapp_pilot_inbox_next_due_ms(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},'5491100007777') AS due`;
      expect(row.due).toBeNull();
    });
  });

  it('answers a lone message after its window closes, with no second event and no sweep', async () => {
    await capture('5491100007777');
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope());
    const outcomes: WhatsAppInboxProcessResult[] = [{ outcome: 'waiting', retryAfterMs: 1_500 }, { outcome: 'done' }];
    let calls = 0;
    const counts = await drainWhatsAppInbox({ enabled: true, jobs, workerId: 'drain-wait', deadlineMs: 45_000,
      processCapture: async () => outcomes[Math.min(calls++, 1)], processStatus: async () => ({ outcome: 'done' }) });
    expect(counts).toMatchObject({ claimed: 2, completed: 1, waits: 1 });
    expect(await jobs.nextDueInMs()).toBeNull();
    const [job] = await clients[0]`SELECT j.state FROM studyx_private.whatsapp_inbox_jobs j
      JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id WHERE e.workspace_id=${workspaceId}::uuid`;
    expect(job.state).toBe('completed');
  });

  it('reports the remaining delay of a rescheduled job and leaves it pending when past the budget', async () => {
    await capture('5491100008888');
    const jobs = new PostgresWhatsAppInboxJobs(clients[0], scope());
    const counts = await drainWhatsAppInbox({ enabled: true, jobs, workerId: 'drain-wait-2', deadlineMs: 45_000,
      processCapture: async () => ({ outcome: 'waiting', retryAfterMs: 40_000 }), processStatus: async () => ({ outcome: 'done' }) });
    expect(counts).toMatchObject({ claimed: 1, completed: 0, waits: 0 });
    const due = await jobs.nextDueInMs();
    expect(due).toBeGreaterThan(30_000); expect(due).toBeLessThanOrEqual(40_000);
  });
});
