import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ownsWhatsAppTurnRoute } from '@/features/messaging/adapters/whatsapp-turn-ownership';
import { sql } from '@/lib/db/orchestrator';
import { POST } from '@/app/api/agent/ingest/route';

// Run the real endpoint and persistence, but do not schedule external Sheets.
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), after: vi.fn() }));
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const run = db ? describe : describe.skip;
afterAll(async () => { await db?.end(); await sql.end(); });
afterEach(() => vi.unstubAllEnvs());

run('legacy ingest route fencing', () => {
  it('accepts only the Botpress owner and rejects paused, Meta and obsolete revisions without mutation', async () => {
    const slug = `legacy-fence-${randomUUID()}`;
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    const [{ id: workspaceId }] = await db!`INSERT INTO workspaces(slug,display_name,status,environment)
      VALUES(${slug},'Legacy ingress local','active','sandbox') RETURNING id`;
    const scope = { workspaceId, wabaId: '661001', phoneNumberId: '661002' };
    const phone = `+1512${Math.floor(100000000 + Math.random() * 899999999)}`;
    const routes = new PostgresWhatsAppRouteStore(db!);
    await routes.create(scope, 'botpress');
    // Bind the existing legacy account through the verified envelope route.
    const envelope = { schema_version: 1 as const, source: 'botpress' as const, channel: 'whatsapp' as const,
      integration_id: 'legacy-api', external_message_id: randomUUID(), external_user_id: phone,
      external_conversation_id: phone, phone_e164: phone, trace_id: randomUUID(),
      message: { type: 'text' as const, text: 'Hola', occurred_at: new Date().toISOString(),
        reply_to_external_message_id: null, metadata: { bot_phone_number_id: scope.phoneNumberId } } };
    await processInboundMessage(envelope);
    const request = (key: string) => new NextRequest('http://localhost/api/agent/ingest', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ ...envelope, external_message_id: key, trace_id: randomUUID(),
        message: { ...envelope.message, text: 'Seguimos por aquí', occurred_at: new Date().toISOString() } }),
    });
    expect((await POST(request(randomUUID()))).status).toBe(200);
    const [{ count: before }] = await db!`SELECT count(*)::int AS count FROM messages m
      JOIN workspace_contacts wc ON wc.contact_id=m.contact_id WHERE wc.workspace_id=${workspaceId}::uuid`;
    for (const [revision, owner] of [[1, 'paused'], [2, 'meta']] as const) {
      await routes.changeOwner(scope, revision, owner);
      const key = randomUUID();
      const response = await POST(request(key));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'LEGACY_ROUTE_NOT_OWNED' });
      await expect(processInboundMessage({ ...envelope, external_message_id: randomUUID(), trace_id: randomUUID() }))
        .rejects.toMatchObject({ code: 'LEGACY_ROUTE_NOT_OWNED' });
      expect(await db!`SELECT id FROM channel_events WHERE integration_id='legacy-api' AND external_message_id=${key}`).toHaveLength(0);
      expect(await ownsWhatsAppTurnRoute(db!, { workspaceId, phoneNumberId: scope.phoneNumberId,
        provider: 'botpress', integrationId: 'legacy-api' })).toBe(false);
    }
    // Exercise a stale revision using an otherwise valid, current pilot receipt.
    // An invented receipt ID is rejected earlier by the independent pilot guard.
    stubWhatsAppPilotFixture(scope, phone, ['turn']);
    const staleMessageId = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
      kind: 'message', message_id: staleMessageId, status: '', occurred_at: new Date().toISOString(),
      payload: { message: { id: staleMessageId, from: phone.slice(1), type: 'text', text: { body: 'Entrada de prueba' } } },
    }], db!);
    const [staleCapture] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${workspaceId}::uuid AND message_id=${staleMessageId}`;
    await expect(ingestDirectWhatsAppCapture(staleCapture.id, scope, 1))
      .rejects.toMatchObject({ code: 'DIRECT_ROUTE_CHANGED' });
    const [{ count: after }] = await db!`SELECT count(*)::int AS count FROM messages m
      JOIN workspace_contacts wc ON wc.contact_id=m.contact_id WHERE wc.workspace_id=${workspaceId}::uuid`;
    expect(after).toBe(before);
    await routes.changeOwner(scope, 3, 'botpress');
    expect(await ownsWhatsAppTurnRoute(db!, { workspaceId, phoneNumberId: scope.phoneNumberId,
      provider: 'botpress', integrationId: 'legacy-api', expected: { scope, revision: 1 } })).toBe(false);
    expect(await ownsWhatsAppTurnRoute(db!, { workspaceId, phoneNumberId: scope.phoneNumberId,
      provider: 'botpress', integrationId: 'legacy-api', expected: { scope, revision: 4 } })).toBe(true);
    expect((await POST(request(randomUUID()))).status).toBe(200);
  });
});
