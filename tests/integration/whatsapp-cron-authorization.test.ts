import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { GET as recover } from '@/app/api/cron/whatsapp-recovery/route';
import { GET as followups } from '@/app/api/cron/course-bonus-followups/route';
import { sql } from '@/lib/db/orchestrator';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await db?.end(); await sql.end(); });
run('cron handler authorization against local persistence', () => {
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'local-cron-fixture');
    vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'false');
    vi.stubEnv('CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS', '');
    vi.stubEnv('CENTRAL_CARGA_BONUS_CANARY_PHONE_E164S', '');
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('EXTERNAL_NETWORK_FORBIDDEN'); }));
  });
  it.each([['recovery', recover], ['bonus', followups]] as const)('%s denies missing, malformed, wrong and unconfigured secrets before any work', async (_, handler) => {
    const before = await db!`SELECT count(*)::int AS count FROM studyx_private.whatsapp_inbox_jobs`;
    for (const authorization of ['', 'Bearer wrong', 'bearer local-cron-fixture', 'Bearer local-cron-fixture-extra']) {
      const response = await handler(new NextRequest('http://localhost/api/cron/fixture', { headers: { authorization } }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'UNAUTHORIZED' });
    }
    vi.stubEnv('CRON_SECRET', '');
    expect((await handler(new NextRequest('http://localhost/api/cron/fixture', { headers: { authorization: 'Bearer ' } }))).status).toBe(401);
    expect(await db!`SELECT count(*)::int AS count FROM studyx_private.whatsapp_inbox_jobs`).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('authorized recovery retains capture-only work on paused owner across repeated invocations', async () => {
    const slug = `cron-paused-${randomUUID()}`;
    const [{ id: workspaceId }] = await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Cron paused') RETURNING id`;
    const scope = { workspaceId, wabaId:'772001', phoneNumberId:'772002' };
    await new PostgresWhatsAppRouteStore(db!).create(scope, 'paused');
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', scope.wabaId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', scope.phoneNumberId);
    stubWhatsAppPilotFixture(scope, '+15125550198', ['turn']);
    const id = `wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug, {businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId}, [{kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{id,from:'15125550198',type:'text',text:{body:'Prueba sintética'}}}}], db!);
    for (let i=0; i<2; i++) {
      const response = await recover(new NextRequest('http://localhost/api/cron/whatsapp-recovery', { headers:{authorization:'Bearer local-cron-fixture'} }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({claimed:0,completed:0,failed:0,stale:0,waits:0,
        recovered:{reconciled:0,continued:0,waiting:0}});
    }
    const [receipt] = await db!`SELECT i.direct_batch_id,j.state FROM studyx_private.whatsapp_webhook_inbox i LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=i.id WHERE i.workspace_id=${workspaceId}::uuid AND i.message_id=${id}`;
    expect(receipt).toEqual({direct_batch_id:null,state:null});
    expect(fetch).not.toHaveBeenCalled();
  });
  it('authorized bonus cron is inert when global and canary permissions are disabled', async () => {
    const before = await db!`SELECT id,status,schedule_attempt_count,attempt_count FROM course_bonus_followups ORDER BY id`;
    const response = await followups(new NextRequest('http://localhost/api/cron/course-bonus-followups', { headers:{authorization:'Bearer local-cron-fixture'} }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({reserved:0,scheduled:0,failed:0,ambiguous:0});
    expect(await db!`SELECT id,status,schedule_attempt_count,attempt_count FROM course_bonus_followups ORDER BY id`).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });
});
