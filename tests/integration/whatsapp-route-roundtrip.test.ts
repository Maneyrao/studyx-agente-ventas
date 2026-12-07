import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { ownsWhatsAppTurnRoute } from '@/features/messaging/adapters/whatsapp-turn-ownership';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(2) : [];
afterAll(async () => { vi.unstubAllEnvs(); await Promise.all(clients.map(db => db.end())); });

run('paused WhatsApp owner round trip with two database consumers', () => {
  it('fences in-flight and uncertain output, captures without consuming, and rejects obsolete owners after return', async () => {
    const db = clients[0];
    const slug = `roundtrip-${randomUUID()}`;
    const [{ id: workspaceId }] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Round trip') RETURNING id`;
    const scope = { workspaceId, wabaId: '771001', phoneNumberId: '771002' };
    const a = new PostgresWhatsAppRouteStore(db);
    const b = new PostgresWhatsAppRouteStore(clients[1]);
    const jobsA = new PostgresWhatsAppInboxJobs(db, scope);
    const jobsB = new PostgresWhatsAppInboxJobs(clients[1], scope);
    await a.create(scope, 'botpress');
    const reservations = await Promise.all([a.reserve(scope, 'botpress', 1), b.reserve(scope, 'botpress', 1)]);
    expect(reservations.filter(Boolean)).toHaveLength(1);
    const held = reservations.find(Boolean)!;
    expect(await b.changeOwner(scope, 1, 'paused')).toBeNull();
    expect(await a.release(scope, held.token, 'uncertain')).toBe(true);
    expect(await b.changeOwner(scope, 1, 'paused')).toBeNull();
    expect(await b.reserve(scope, 'botpress', 1)).toBeNull();
    // Only a synthetic confirmed outcome settles this fixture; no timeout clears uncertainty.
    expect(await a.release(scope, held.token, 'confirmed')).toBe(true);
    expect(await b.changeOwner(scope, 1, 'paused')).toMatchObject({ owner: 'paused', revision: 2 });
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    stubWhatsAppPilotFixture(scope, '+15125550199', ['turn']);
    const messageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
      kind: 'message', message_id: messageId, status: '', occurred_at: new Date().toISOString(),
      payload: { message: { id: messageId, from: '15125550199', type: 'text', text: { body: 'Prueba sintética' } } },
    }], db);
    expect(await Promise.all([jobsA.claim('a-paused', 120000), jobsB.claim('b-paused', 120000)])).toEqual([null, null]);
    const [capture] = await db`SELECT id,direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid AND message_id=${messageId}`;
    expect(capture.direct_batch_id).toBeNull();
    expect(await db`SELECT capture_id FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${capture.id}::uuid`).toHaveLength(0);
    expect(await a.changeOwner(scope, 2, 'meta')).toMatchObject({ owner: 'meta', revision: 3 });
    // A paused receipt never gains permission merely because the owner changes.
    expect(await Promise.all([jobsA.claim('old-a-meta', 120000), jobsB.claim('old-b-meta', 120000)])).toEqual([null, null]);
    const [quarantined] = await db`SELECT pilot_eligible_at,pilot_quarantined_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${capture.id}::uuid`;
    expect(quarantined.pilot_eligible_at).toBeNull();
    expect(quarantined.pilot_quarantined_at).not.toBeNull();
    const freshId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
      kind: 'message', message_id: freshId, status: '', occurred_at: new Date().toISOString(),
      payload: { message: { id: freshId, from: '15125550199', type: 'text', text: { body: 'Entrada permitida nueva' } } },
    }], db);
    const [fresh] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid AND message_id=${freshId}`;
    const claimed = await Promise.all([jobsA.claim('a-meta', 120000), jobsB.claim('b-meta', 120000)]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    const job = claimed.find(Boolean)!;
    expect(job).toMatchObject({ captureId: fresh.id, expectedRevision: 3, attempts: 1 });
    expect(await jobsA.retry(job, 30000)).toBe(true);
    const output = (await a.reserve(scope, 'meta', 3))!;
    expect(output).toBeTruthy();
    expect(await b.changeOwner(scope, 3, 'paused')).toBeNull();
    expect(await a.release(scope, output.token, 'not_sent')).toBe(true);
    expect(await b.changeOwner(scope, 3, 'paused')).toMatchObject({ revision: 4 });
    expect(await a.reserve(scope, 'meta', 3)).toBeNull();
    expect(await a.changeOwner(scope, 4, 'botpress')).toMatchObject({ revision: 5 });
    expect(await b.reserve(scope, 'botpress', 1)).toBeNull();
    expect(await ownsWhatsAppTurnRoute(db, { workspaceId, phoneNumberId: scope.phoneNumberId,
      provider: 'whatsapp_cloud', integrationId: scope.wabaId+':'+scope.phoneNumberId, directEnabled: true,
      expected: { scope, revision: 3 } })).toBe(false);
    expect(await ownsWhatsAppTurnRoute(db, { workspaceId, phoneNumberId: scope.phoneNumberId,
      provider: 'botpress', integrationId: 'fixture', expected: { scope, revision: 5 } })).toBe(true);
    await db`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()-interval '1 second' WHERE capture_id=${fresh.id}::uuid`;
    expect(await jobsB.claim('late-meta-retry', 120000)).toBeNull();
    const [pending] = await db`SELECT state,attempts,token FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${fresh.id}::uuid`;
    expect(pending).toEqual({ state: 'pending', attempts: 1, token: null });
    expect(await db`SELECT owner,revision::int FROM studyx_private.whatsapp_route_history WHERE workspace_id=${workspaceId}::uuid ORDER BY revision`).toEqual([
      { owner:'botpress',revision:1 }, { owner:'paused',revision:2 }, { owner:'meta',revision:3 },
      { owner:'paused',revision:4 }, { owner:'botpress',revision:5 },
    ]);
  });
});
