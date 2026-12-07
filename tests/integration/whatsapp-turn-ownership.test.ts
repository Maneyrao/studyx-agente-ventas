import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ownsWhatsAppTurnRoute, assertFreshWhatsAppInbound } from '@/features/messaging/adapters/whatsapp-turn-ownership';
import { PostgresWhatsAppScopedIdentity } from '@/features/messaging/adapters/postgres-whatsapp-scoped-identity';
import { processInboundMessage, ingestDirectWhatsAppCapture, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { sql } from '@/lib/db/orchestrator';

const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
const run = db ? describe : describe.skip;
run('turn effects obey business-number ownership', () => {
  it('preserves unregistered Botpress and fences stale effects across a provider round trip', async () => {
    const [{ id: workspaceId }] = await db!<{ id: string }[]>`INSERT INTO workspaces(slug,display_name,status,environment)
      VALUES(${`turn-owner-${randomUUID()}`},'Local test','active','sandbox') RETURNING id`;
    const scope = { workspaceId, wabaId: '561001', phoneNumberId: '561002' };
    const store = new PostgresWhatsAppRouteStore(db!);
    const legacy = { workspaceId, phoneNumberId: scope.phoneNumberId, provider: 'botpress', integrationId: 'legacy' };
    const direct = { ...legacy, provider: 'whatsapp_cloud', integrationId: `${scope.wabaId}:${scope.phoneNumberId}`, directEnabled: true };
    expect(await ownsWhatsAppTurnRoute(db!, legacy)).toBe(true);
    expect(await ownsWhatsAppTurnRoute(db!, direct)).toBe(false);
    await store.create(scope, 'meta');
    expect(await ownsWhatsAppTurnRoute(db!, legacy)).toBe(false);
    expect(await ownsWhatsAppTurnRoute(db!, { ...direct, expected: { scope, revision: 1 } })).toBe(true);
    expect(await ownsWhatsAppTurnRoute(db!, { ...direct, directEnabled: false })).toBe(false);
    expect(await ownsWhatsAppTurnRoute(db!, { ...direct, integrationId: 'foreign:561002' })).toBe(false);
    await store.changeOwner(scope, 1, 'botpress');
    expect(await ownsWhatsAppTurnRoute(db!, legacy)).toBe(true);
    expect(await ownsWhatsAppTurnRoute(db!, direct)).toBe(false);
    await store.changeOwner(scope, 2, 'meta');
    expect(await ownsWhatsAppTurnRoute(db!, { ...direct, expected: { scope, revision: 1 } })).toBe(false);
    expect(await ownsWhatsAppTurnRoute(db!, { ...direct, expected: { scope, revision: 3 } })).toBe(true);
    await db!`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
    expect(await ownsWhatsAppTurnRoute(db!, legacy)).toBe(false);
    await db!`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${workspaceId}::uuid`;
    await db!`DELETE FROM workspaces WHERE id=${workspaceId}::uuid`;
  });
  it('keeps a migrated Botpress thread canonical while authorizing only the actual inbound provider', async () => {
    const slug = `migrated-turn-${randomUUID()}`;
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    try {
      const [{ id: workspaceId }] = await db!<{ id: string }[]>`INSERT INTO workspaces(slug,display_name,status,environment)
        VALUES(${slug},'Migration test','active','sandbox') RETURNING id`;
      const scope = { workspaceId, wabaId: '571001', phoneNumberId: '571002' };
      const phone = `+1512${Math.floor(100000000 + Math.random() * 899999999)}`;
      stubWhatsAppPilotFixture(scope, phone, ['turn','message']);
      const legacy: InboundEnvelope = { schema_version: 1, source: 'botpress', channel: 'whatsapp',
        integration_id: randomUUID(), external_message_id: randomUUID(), external_user_id: randomUUID(),
        external_conversation_id: randomUUID(), phone_e164: phone, trace_id: randomUUID(),
        message: { type: 'text', text: 'Hola', occurred_at: new Date().toISOString(),
          reply_to_external_message_id: null,
          metadata: { bot_phone_number_id: scope.phoneNumberId } } };
      const prior = await processInboundMessage(legacy);
      const [{ channel_thread_id: threadId }] = await db!`SELECT channel_thread_id FROM conversations WHERE id=${prior.conversation_id}::uuid`;
      const routes = new PostgresWhatsAppRouteStore(db!);
      await routes.create(scope, 'botpress');
      expect(await new PostgresWhatsAppScopedIdentity(db!).bindVerifiedLegacy(scope, legacy.integration_id, threadId, phone.slice(1))).toBe(true);
      await routes.changeOwner(scope, 1, 'meta');
      const wamid = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
        kind: 'message', status: '', message_id: wamid, occurred_at: new Date().toISOString(),
        payload: { message: { id: wamid, from: phone.slice(1), type: 'text', text: { body: 'Seguimos por chat' } } },
      }], db!);
      const [{ id: captureId }] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${wamid}`;
      const current = await ingestDirectWhatsAppCapture(captureId, scope, 2);
      expect(current.conversationId).toBe(prior.conversation_id);
      const base = { decision: { schema_version: 3 as const, intent: 'commercial' as const, kind: 'reply' as const,
        response: 'Seguimos por aquí.', response_type: 'commercial_reply' as const, business_action: null,
        memory_candidates: [], missing_information: [], next_state: 'completed' as const, reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
        model: { provider: 'deepseek-direct' as const, model: 'fixture', prompt_version: 'fixture' }, supports_send_fencing: true };
      const committed = await commitAgentDecision({ ...base, turn_id: current.turnId, trace_id: randomUUID(), transport_ownership: { scope, revision: 2 } });
      const [part] = await db!`SELECT od.provider,od.integration_id,t.provider AS canonical_provider
        FROM outbound_deliveries od JOIN conversations c ON c.id=od.conversation_id JOIN channel_threads t ON t.id=c.channel_thread_id
        WHERE od.message_id=${committed.outbound!.id}::uuid`;
      expect(part).toMatchObject({ provider: 'whatsapp_cloud', integration_id: `${scope.wabaId}:${scope.phoneNumberId}`, canonical_provider: 'botpress' });
      await expect(commitAgentDecision({ ...base, turn_id: prior.turn_id, trace_id: randomUUID() })).rejects.toMatchObject({ reason: 'WHATSAPP_ROUTE_NOT_OWNER' });
      await expect(assertFreshWhatsAppInbound(db!, { scope, sourceTurnId: current.turnId })).resolves.toBeUndefined();
      const later = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
        kind: 'message', status: '', message_id: later, occurred_at: new Date().toISOString(),
        payload: { message: { id: later, from: phone.slice(1), type: 'text', text: { body: 'Espera, quiero corregir algo' } } },
      }], db!);
      await expect(assertFreshWhatsAppInbound(db!, { scope, sourceTurnId: current.turnId })).rejects.toMatchObject({ code: 'WHATSAPP_NEWER_INBOUND' });
    } finally { vi.unstubAllEnvs(); }
  });
  it('serializes signed capture persistence with the transaction authorizing effects', async () => {
    const slug = `capture-fence-${randomUUID()}`;
    const [{ id: workspaceId }] = await db!<{ id: string }[]>`INSERT INTO workspaces(slug,display_name,status,environment)
      VALUES(${slug},'Capture fence','active','sandbox') RETURNING id`;
    const scope = { workspaceId, wabaId: '581001', phoneNumberId: '581002' };
    await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
    const independent = openLocalTestDatabase();
    let captured: Promise<void> | undefined;
    let complete = false;
    try {
      await db!.begin(async tx => {
        await tx`SELECT * FROM studyx_private.whatsapp_route_ingress_lock(${workspaceId}::uuid,${scope.phoneNumberId})`;
        const id = `wamid.${randomUUID()}`;
        captured = captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
          kind: 'message', status: '', message_id: id, occurred_at: new Date().toISOString(),
          payload: { message: { id, from: '15125550000', type: 'text', text: { body: 'Nueva entrada' } } },
        }], independent).then(() => { complete = true; });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(complete).toBe(false);
      });
      await captured;
      expect(complete).toBe(true);
    } finally { await independent.end(); }
  });
  it('invalidates an effects snapshot when capture commits before the effects transaction takes its fence', async () => {
    const slug = `snapshot-fence-${randomUUID()}`;
    const [{ id: workspaceId }] = await db!<{ id: string }[]>`INSERT INTO workspaces(slug,display_name,status,environment)
      VALUES(${slug},'Snapshot fence','active','sandbox') RETURNING id`;
    const scope = { workspaceId, wabaId: '591001', phoneNumberId: '591002' };
    await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
    const independent = openLocalTestDatabase();
    try {
      await expect(db!.begin('isolation level serializable', async tx => {
        await tx`SELECT revision FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
        const id = `wamid.${randomUUID()}`;
        await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{
          kind: 'message', status: '', message_id: id, occurred_at: new Date().toISOString(),
          payload: { message: { id, from: '15125550001', type: 'text', text: { body: 'Entrada durante generación' } } },
        }], independent);
        await tx`SELECT * FROM studyx_private.whatsapp_route_ingress_lock(${workspaceId}::uuid,${scope.phoneNumberId})`;
      })).rejects.toMatchObject({ code: '40001' });
    } finally { await independent.end(); }
  });
});
