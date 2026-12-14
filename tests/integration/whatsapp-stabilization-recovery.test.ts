import { randomUUID, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { repairExhaustedInboundBatch } from '@/features/orchestration/adapters/postgres-turn-recovery';
import { sql } from '@/lib/db/orchestrator';
import { controlledWhatsAppRepair } from '@/features/messaging/application/controlled-whatsapp-repair';
import { hashCallContext } from '@/features/calls/domain/call-context';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const slug = `stabilization-recovery-${randomUUID()}`;
const sender = '1555'+randomInt(10000000,99999999);
const scope = { workspaceId: '', wabaId: '887711', phoneNumberId: '887722' };
beforeAll(async () => {
  if (!db) return;
  const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Synthetic recovery') RETURNING id`;
  scope.workspaceId = w.id as string;
  await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);
  stubWhatsAppPilotFixture(scope,'+'+sender,['turn','projection']);
});
afterAll(async () => {
  if (!db) return;
  await db`DELETE FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id IN (SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid)`;
  await db`DELETE FROM studyx_private.whatsapp_scoped_identities WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_route_history WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${scope.workspaceId}::uuid`;
  // Contact/history fixtures remain in this disposable database; remove all executable work.
  await db`DELETE FROM sheet_projection_rows WHERE workspace_id=${scope.workspaceId}::uuid`;
  await db`DELETE FROM agent_a_memory_projection_jobs WHERE turn_id IN (SELECT m.id FROM messages m
    JOIN workspace_contacts wc ON wc.contact_id=m.contact_id WHERE wc.workspace_id=${scope.workspaceId}::uuid)`;
  await db`DELETE FROM embedding_jobs WHERE message_id IN (SELECT m.id FROM messages m
    JOIN workspace_contacts wc ON wc.contact_id=m.contact_id WHERE wc.workspace_id=${scope.workspaceId}::uuid)`;
  await db`UPDATE inbound_batches SET state='abandoned',completed_at=coalesce(completed_at,now()),claim_token=NULL,
    claimed_by=NULL,claimed_at=NULL,lease_until=NULL WHERE contact_id IN
    (SELECT contact_id FROM workspace_contacts WHERE workspace_id=${scope.workspaceId}::uuid)`;
  await db`UPDATE workspace_contacts SET lifecycle_status='inactive' WHERE workspace_id=${scope.workspaceId}::uuid`;
  vi.unstubAllEnvs(); await db.end(); await sql.end();
});
run('inbox recovery through real drain and PostgreSQL settlement', () => {
  it('checks freshness as the application role without exposing the queue', async () => {
    const messageId = 'wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
      kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
      payload:{message:{id:messageId,from:sender,type:'text',text:{body:'Synthetic priority check'}}},
    }],db!);
    const [capture] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const allowed = () => db!.begin(async tx => {
      await tx`SET LOCAL ROLE orchestrator_role`;
      const [proof] = await tx`SELECT has_table_privilege(current_user,'studyx_private.whatsapp_inbox_jobs','SELECT') AS reads_queue,
        studyx_private.whatsapp_capture_can_supersede(${capture.id}::uuid,${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId}) AS eligible`;
      return proof;
    });
    expect(await allowed()).toMatchObject({reads_queue:false,eligible:true});
    const store = new PostgresWhatsAppInboxJobs(db!,scope);
    const job = await store.claim('application-role-test',120_000);
    expect(job?.captureId).toEqual(capture.id);
    expect(await allowed()).toMatchObject({eligible:true});
    expect(await store.finish(job!)).toBe(true);
    expect(await allowed()).toMatchObject({reads_queue:false,eligible:false});
  });
  it('keeps valid waits outside failure budget, isolates exhausted work and serves next inbound', async () => {
    const store = new PostgresWhatsAppInboxJobs(db!,scope);
    const capture = async (body: string) => {
      const messageId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
        kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
        payload:{message:{id:messageId,from:sender,type:'text',text:{body}}},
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
  it('operator batch repair also reopens its exact Meta job and preserves completed work on replay', async () => {
    const messageId='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
      kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
      payload:{message:{id:messageId,from:sender,type:'text',text:{body:'Synthetic recovery request'}}},
    }],db!);
    const [capture]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const ingested=await ingestDirectWhatsAppCapture(String(capture.id),scope,1);
    const store=new PostgresWhatsAppInboxJobs(db!,scope),job=(await store.claim('failed-job',120_000))!;
    expect(await store.retry(job,0,true)).toBe(true);
    await db!`UPDATE inbound_batches SET state='abandoned',completed_at=now(),last_error_code='AGENT_A_RECOVERY_EXHAUSTED',
      claim_token=NULL,claimed_by=NULL,claimed_at=NULL,lease_until=NULL WHERE id=${ingested.batchId}::uuid`;
    const repair={batchId:ingested.batchId,conversationId:ingested.conversationId,turnId:ingested.turnId,
      traceId:randomUUID(),workspaceSlug:slug};
    expect(await repairExhaustedInboundBatch(repair,db!)).toEqual({outcome:'reopened',replayed:false});
    const recovered=await store.claim('operator-reopened',120_000);
    expect(recovered?.captureId).toBe(capture.id);
    await store.finish(recovered!);
    expect(await repairExhaustedInboundBatch(repair,db!)).toEqual({outcome:'reopened',replayed:true});
    expect(await store.claim('no-duplicate',120_000)).toBeNull();
  });
  it('keeps operator repair read-only until the reviewed fingerprint, then closes only an unattempted call', async () => {
    const messageId='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
      kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
      payload:{message:{id:messageId,from:sender,type:'text',text:{body:'Synthetic call reservation'}}},
    }],db!);
    const [capture]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const ingested=await ingestDirectWhatsAppCapture(String(capture.id),scope,1);
    const [source]=await db!`SELECT contact_id FROM messages WHERE id=${ingested.turnId}::uuid`;
    const callId=randomUUID(),requestedAt=new Date(Date.now()-300_000).toISOString();
    const context={call_id:callId,nombre_lead:'Synthetic',curso_interes:'',pais:'',email_lead:'',resumen_whatsapp:'Synthetic fixture.',prompt_version:'agent-b-v1'};
    await db!`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,requested_at)
      VALUES(${callId}::uuid,${ingested.turnId}::uuid,${source.contact_id}::uuid,${ingested.conversationId}::uuid,
        'telegram_sandbox',${'synthetic-repair:'+callId},'requested',${ingested.turnId}::uuid,${db!.json(context)},
        decode(${hashCallContext(context)},'hex'),'agent-b-v1',${requestedAt}::timestamptz)`;
    const operation={...scope,revision:1,expectedCount:1,action:'cancel_unattempted_call',callId,expectedRequestedAt:requestedAt};
    const plan=await controlledWhatsAppRepair(db!,operation);
    expect(plan.mode).toBe('dry_run');
    expect((await db!`SELECT status FROM call_sessions WHERE id=${callId}::uuid`)[0].status).toBe('requested');
    await expect(controlledWhatsAppRepair(db!,operation,{apply:true,approve:'unreviewed'})).rejects.toThrow('FINGERPRINT_REQUIRED');
    await db!`SET ROLE orchestrator_role`;
    try {
      expect(await controlledWhatsAppRepair(db!,operation,{apply:true,approve:plan.review_fingerprint})).toMatchObject({mode:'applied',replayed:false});
      expect(await controlledWhatsAppRepair(db!,operation,{apply:true,approve:plan.review_fingerprint})).toMatchObject({mode:'applied',replayed:true});
    } finally {await db!`RESET ROLE`;}
    expect((await db!`SELECT status,provider_call_id FROM call_sessions WHERE id=${callId}::uuid`)[0]).toEqual({status:'cancelled',provider_call_id:null});
    expect(await db!`SELECT id FROM payments WHERE contact_id=${source.contact_id}::uuid`).toHaveLength(0);
    await expect(controlledWhatsAppRepair(db!,{...operation,revision:2})).rejects.toThrow('ROUTE_MISMATCH');
  });
});
