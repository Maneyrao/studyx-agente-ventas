import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(2) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); });
async function fixture() {
  const db = clients[0];
  const [workspace] = await db`INSERT INTO workspaces(slug,display_name) VALUES (${randomUUID()},'Route test') RETURNING id`;
  return { workspaceId: workspace.id as string, wabaId: '101', phoneNumberId: '202' };
}
run('WhatsApp route ownership', () => {
  it('fails closed for absent, paused, foreign business and stale revision routes', async () => {
    const scope = await fixture(); const store = new PostgresWhatsAppRouteStore(clients[0]);
    expect(await store.resolve(scope)).toBeNull(); expect(await store.wasMigrated(scope)).toBe(false);
    expect(await store.reserve(scope,'meta',1)).toBeNull();
    expect(await store.create(scope,'paused')).toMatchObject({ owner:'paused',revision:1 });
    expect(await store.wasMigrated(scope)).toBe(true);
    expect(await store.reserve(scope,'meta',1)).toBeNull();
    expect(await store.resolve({ ...scope,phoneNumberId:'999' })).toBeNull();
    expect(await store.changeOwner(scope,2,'meta')).toBeNull();
    expect(await store.changeOwner(scope,1,'meta')).toMatchObject({revision:2});
    expect(await store.reserve(scope,'botpress',2)).toBeNull();
  });
  it('serializes simultaneous reservations and fences uncertainty and provider round trips', async () => {
    const scope = await fixture(); const a = new PostgresWhatsAppRouteStore(clients[0]); const b = new PostgresWhatsAppRouteStore(clients[1]);
    await a.create(scope,'meta');
    const reservations = await Promise.all([a.reserve(scope,'meta',1), b.reserve(scope,'meta',1)]);
    expect(reservations.filter(Boolean)).toHaveLength(1); const held = reservations.find(Boolean)!;
    expect(await a.changeOwner(scope,1,'botpress')).toBeNull();
    expect(await a.release(scope,held.token,'uncertain')).toBe(true);
    expect(await a.changeOwner(scope,1,'botpress')).toBeNull();
    expect(await b.reserve(scope,'meta',1)).toBeNull();
    expect(await a.release(scope,randomUUID(),'confirmed')).toBe(false);
    expect(await a.release(scope,held.token,'confirmed')).toBe(true);
    expect(await a.changeOwner(scope,1,'botpress')).toMatchObject({revision:2});
    expect(await a.changeOwner(scope,2,'meta')).toMatchObject({revision:3});
    expect(await a.reserve(scope,'meta',1)).toBeNull();
    expect(await a.reserve(scope,'meta',3)).not.toBeNull();
  });
  it('grants runtime only reads and fenced reserve/release, never route changes or identity rewrites', async () => {
    const [grants] = await clients[0]`SELECT
      has_table_privilege('orchestrator_role','studyx_private.whatsapp_routes','UPDATE') AS rewrite,
      has_table_privilege('orchestrator_role','studyx_private.whatsapp_scoped_identities','INSERT') AS identity_insert,
      has_function_privilege('orchestrator_role','studyx_private.whatsapp_route_change(uuid,text,text,bigint,text)','EXECUTE') AS change,
      has_function_privilege('orchestrator_role','studyx_private.whatsapp_route_reserve(uuid,text,text,bigint,text)','EXECUTE') AS reserve,
      has_function_privilege('anon','studyx_private.whatsapp_route_reserve(uuid,text,text,bigint,text)','EXECUTE') AS anonymous`;
    expect(grants).toEqual({rewrite:false,identity_insert:false,change:false,reserve:true,anonymous:false});
  });

});
