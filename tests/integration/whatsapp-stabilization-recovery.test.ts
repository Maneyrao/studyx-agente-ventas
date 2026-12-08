import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const slug = `stabilization-recovery-${randomUUID()}`;
const scope = { workspaceId: '', wabaId: '887711', phoneNumberId: '887722' };
beforeAll(async () => {
  if (!db) return;
  const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Synthetic recovery') RETURNING id`;
  scope.workspaceId = w.id as string;
  await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  stubWhatsAppPilotFixture(scope,'+15550000123',['turn']);
});
afterAll(async () => {
  if (!db) return;
  await db`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id IN (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid)`;
  await db`DELETE FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM workspaces WHERE id=${scope.workspaceId}::uuid`;
  vi.unstubAllEnvs(); await db.end();
});
run('inbox recovery through real drain and PostgreSQL settlement', () => {
  it('keeps valid waits outside failure budget, isolates exhausted work and serves next inbound', async () => {
    const store = new PostgresWhatsAppInboxJobs(db!,scope);
    const capture = async (body: string) => {
      const messageId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
        kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
        payload:{message:{id:messageId,from:'15550000123',type:'text',text:{body}}},
      }],db!);
      return messageId;
    };
    const firstId = await capture('Synthetic stalled attachment');
    // Exactly one claim per invocation exercises production drain and settle, without real time sleeps.
    const once = async (fail: boolean) => {
      let claimed = false;
      await drainWhatsAppInbox({enabled:true,deadlineMs:1,limit:1,now:()=>0,
        jobs:{claim:async (...args)=>{if(claimed)return null;claimed=true;return store.claim(...args);},
          finish:j=>store.finish(j),retry:(...args)=>store.retry(...args),nextDueInMs:async()=>null},
        processCapture:async()=>{if(fail)throw new Error('SYNTHETIC_MEDIA_TIMEOUT');return {outcome:'waiting',retryAfterMs:1000,reason:'MEDIA_PENDING'};},
        processStatus:async()=>({outcome:'done'}),
      });
      await db!`UPDATE studyx_private.whatsapp_inbox_jobs SET next_attempt_at=now()-interval '1 second' WHERE capture_id IN
        (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid)`;
    };
    for(let n=0;n<10;n++)await once(false);
    const [waiting]=await db!`SELECT j.* FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id WHERE e.message_id=${firstId}`;
    expect(waiting).toMatchObject({state:'pending',attempts:10,failure_count:0,last_reason_code:'MEDIA_PENDING',settlement_kind:'waiting'});
    for(let n=0;n<8;n++)await once(true);
    const [dead]=await db!`SELECT j.*,studyx_private.whatsapp_capture_ingestible(j.capture_id,${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS ingestible
      FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id WHERE e.message_id=${firstId}`;
    expect(dead).toMatchObject({state:'dead',attempts:18,failure_count:8,last_reason_code:'SYNTHETIC_MEDIA_TIMEOUT',settlement_kind:'failed_final',ingestible:false});
    const nextId=await capture('No me llames; sigo por texto');
    const next=await store.claim('next-text',120_000);
    const [target]=await db!`SELECT message_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${next!.captureId}::uuid`;
    expect(target.message_id).toBe(nextId);
    expect(await store.finish(next!)).toBe(true);
  });
  it('rejects arbitrary decision correlation and requires the current lease', async () => {
    await expect(db!`SELECT studyx_private.whatsapp_inbox_settle_result(${randomUUID()}::uuid,${randomUUID()}::uuid,true,0,false,${randomUUID()}::uuid,NULL,NULL)`)
      .rejects.toThrow('DECISION_SCOPE_MISMATCH');
    const [stale]=await db!`SELECT studyx_private.whatsapp_inbox_settle_result(${randomUUID()}::uuid,${randomUUID()}::uuid,true,0,false,NULL,NULL,NULL) AS changed`;
    expect(stale.changed).toBe(false);
  });
});
