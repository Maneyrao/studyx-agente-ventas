import {recordCronHeartbeat} from '@/features/observability/application/cron-heartbeat';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {randomUUID,randomInt} from 'node:crypto';
import {afterAll,beforeAll,describe,it,expect,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {openLocalTestDatabase} from '../helpers/db';
import {stubWhatsAppPilotFixture} from '../helpers/whatsapp-pilot-fixture';
import {sql} from '@/lib/db/orchestrator';
import {captureWhatsAppWebhookBatch} from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import {PostgresWhatsAppRouteStore} from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import {ingestDirectWhatsAppCapture} from '@/lib/services/ingestion.service';
import {inspectWhatsAppDirectReadiness} from '@/features/observability/adapters/whatsapp-direct-readiness';
import {inspectWhatsAppScope} from '@/features/observability/application/inspect-whatsapp-scope';
import {isCurrentDirectWhatsAppTyping} from '@/features/messaging/adapters/whatsapp-direct-typing-ownership';
import {centralMessagingDiagnostic} from '@/features/observability/application/central-messaging-diagnostic';
import {GET} from '@/app/api/ready/whatsapp/route';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
run('scoped direct operations without provider traffic',()=>{
 const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
 const slug='ops-'+randomUUID(),sender='1512'+randomInt(10000000,99999999),account={businessAccountId:'701',phoneNumberId:'702'};
 let scope:{workspaceId:string;wabaId:string;phoneNumberId:string},captureId:string,inboundId:string;
 beforeAll(async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('UNEXPECTED_EXTERNAL_TRAFFIC');}));
  const [workspace]=await db!`INSERT INTO workspaces(slug,display_name,environment) VALUES(${slug},'Operations synthetic','sandbox') RETURNING id`;
  scope={workspaceId:workspace.id,wabaId:account.businessAccountId,phoneNumberId:account.phoneNumberId};
  stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','media','projection']);
  for(const [key,value] of Object.entries({BUSINESS_WORKSPACE_SLUG:slug,STUDYX_WHATSAPP_CAPTURE_ENABLED:'true',STUDYX_WHATSAPP_DIRECT_ENABLED:'true',
   AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_BRAIN_V1_SHADOW:'false',AGENT_A_PLANNERLESS_V2:'true',DEEPSEEK_API_KEY:'synthetic-api-key',
   CRON_SECRET:'synthetic-secret',STUDYX_SIGNING_SECRET:'synthetic-signing',ORCHESTRATOR_API_KEY:'synthetic-api',ORCHESTRATOR_KEY_ID:'local',
   WHATSAPP_CLOUD_APP_SECRET:'synthetic-secret',WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN:'synthetic-verify',WHATSAPP_CLOUD_ACCESS_TOKEN:'synthetic-token',
   WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:scope.wabaId,WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId}))vi.stubEnv(key,value);
  await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
  inboundId='wamid.ops.'+randomUUID();
  await captureWhatsAppWebhookBatch(slug,account,[{kind:'message',message_id:inboundId,status:'',occurred_at:new Date().toISOString(),
   payload:{message:{id:inboundId,from:sender,type:'text',text:{body:'Texto privado de prueba.'}}}}],db!);
  const [capture]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${inboundId}`;captureId=capture.id;
  await ingestDirectWhatsAppCapture(captureId,scope,1);
 });
 afterAll(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();await db?.end();await sql.end();});
 it('probes actual direct schema, privileges and exact route without exposing configuration',async()=>{
  await recordCronHeartbeat('whatsapp-recovery',db!);
  const report=await inspectWhatsAppDirectReadiness(db!);
  expect(report.checks.filter(c=>c.required&&!c.ready)).toEqual([]);expect(report.ready).toBe(true);expect(report).toMatchObject({owner:'meta',revision:1});
  expect(report.checks.find(c=>c.name==='direct_database_permissions')).toMatchObject({ready:true});
  const application=await db!.begin(async tx=>{await tx`SET LOCAL ROLE orchestrator_role`;return inspectWhatsAppDirectReadiness(tx);});
  expect(application.ready).toBe(true);
  expect(application.checks.find(c=>c.name==='direct_schema')).toMatchObject({ready:true});
  expect(application.checks.find(c=>c.name==='direct_database_permissions')).toMatchObject({ready:true});
  expect(application.checks.find(c=>c.name==='application_database_role')).toMatchObject({ready:true});
  // A claimed batch whose lease expired minutes ago is a turn nobody will finish: reported, never blocking readiness.
  expect(application).toMatchObject({stuck_claimed_batches:0});
  expect(application.checks.find(c=>c.name==='stuck_claimed_batches')).toMatchObject({required:false,ready:true});
  const [stuck]=await db!`SELECT b.id FROM studyx_private.whatsapp_webhook_inbox i JOIN inbound_batches b ON b.id=i.direct_batch_id WHERE i.id=${captureId}::uuid`;
  await db!`UPDATE inbound_batches SET state='claimed',claim_token=gen_random_uuid(),claimed_by='dead-worker',claimed_at=now()-interval '10 minutes',lease_until=now()-interval '5 minutes' WHERE id=${stuck.id}::uuid`;
  const stalled=await inspectWhatsAppDirectReadiness(db!);
  expect(stalled).toMatchObject({ready:true,stuck_claimed_batches:1});
  expect(stalled.checks.find(c=>c.name==='stuck_claimed_batches')).toMatchObject({required:false,ready:false,reason:'STUCK_CLAIMED_BATCHES'});
  await db!`UPDATE inbound_batches SET state='waiting',claim_token=NULL,claimed_by=NULL,claimed_at=NULL,lease_until=NULL WHERE id=${stuck.id}::uuid`;
  expect(JSON.stringify(report)).not.toContain('synthetic-secret');
  expect((await GET(new NextRequest('http://localhost/api/ready/whatsapp'))).status).toBe(401);
  expect((await GET(new NextRequest('http://localhost/api/ready/whatsapp',{headers:{authorization:'Bearer synthetic-secret'}}))).status).toBe(200);
 });
 it('returns bounded counts in a read-only transaction and refuses stale revision/count',async()=>{
  const input={...scope,revision:1,from:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+60000).toISOString()};
  const report=await inspectWhatsAppScope(db!,input);
  expect(report.mode).toBe('read_only');expect(report.inbox).toEqual([expect.objectContaining({kind:'message',count:1})]);
  expect(JSON.stringify(report)).not.toMatch(/Texto privado|synthetic-secret|1512\d{8}/u);
  expect((await inspectWhatsAppScope(db!,{...input,captureId,expectedCount:0})).recovery_dry_run).toEqual([]);
  await expect(inspectWhatsAppScope(db!,{...input,revision:2})).rejects.toThrow('REVISION_MISMATCH');
  await expect(inspectWhatsAppScope(db!,{...input,captureId,expectedCount:1})).rejects.toThrow('COUNT_MISMATCH');
 });
 it('diagnoses Central notifications on Meta without consulting Botpress',async()=>{
  expect(await centralMessagingDiagnostic(db!)).toMatchObject({provider:'whatsapp_cloud',ready:true,revision:1});
  expect(await centralMessagingDiagnostic(db!,randomUUID())).toMatchObject({provider:'hold',ready:false});
  expect(fetch).not.toHaveBeenCalled();
 });
 it('runs the operator CLI as a bounded read-only process and rejects an apply flag',()=>{
  const args=['--workspace',scope.workspaceId,'--waba',scope.wabaId,'--phone-number',scope.phoneNumberId,'--revision','1',
    '--from',new Date(Date.now()-60000).toISOString(),'--until',new Date(Date.now()+60000).toISOString()];
  const result=spawnSync(process.execPath,['--import','tsx',path.resolve('scripts/diagnose-whatsapp-scope.mts'),...args],{encoding:'utf8',env:process.env,timeout:10000});
  expect(result.status,result.stderr).toBe(0);expect(JSON.parse(result.stdout)).toMatchObject({mode:'read_only',recovery_dry_run:[]});
  const rejected=spawnSync(process.execPath,['--import','tsx',path.resolve('scripts/diagnose-whatsapp-scope.mts'),...args,'--apply','true'],{encoding:'utf8',env:process.env,timeout:10000});
  expect(rejected.status).not.toBe(0);expect(rejected.stderr).toContain('DIAGNOSTIC_READ_ONLY_ARGUMENTS_REQUIRED');
 });
 it('stops typing for a raw newer input or a changed owner',async()=>{
  const job={scope,captureId,expectedRevision:1,kind:'message' as const,token:randomUUID(),attempts:1,decisionId:null};
  expect(await isCurrentDirectWhatsAppTyping(db!,job,inboundId)).toBe(true);
  // The timer started while generation was pending. A durable decision ends
  // that work even if a sibling job or an old refresh is still alive.
  await db!`INSERT INTO agent_decisions(turn_id,trace_id,schema_version,intent,decision_kind,next_state,reason_code,confidence,
    model_provider,model_name,prompt_version,payload_hash)
    SELECT id,${randomUUID()}::uuid,2,'social','suppress','completed','FIXTURE',1,'fixture','fixture','fixture',decode(repeat('01',32),'hex')
    FROM messages WHERE batch_id=(SELECT direct_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE id=${captureId}::uuid)
      AND direction='inbound' LIMIT 1`;
  expect(await isCurrentDirectWhatsAppTyping(db!,job,inboundId)).toBe(false);
  const newer='wamid.ops.'+randomUUID();
  await captureWhatsAppWebhookBatch(slug,account,[{kind:'message',message_id:newer,status:'',occurred_at:new Date().toISOString(),
   payload:{message:{id:newer,from:sender,type:'text',text:{body:'Otro texto privado.'}}}}],db!);
  expect(await isCurrentDirectWhatsAppTyping(db!,job,inboundId)).toBe(false);
  expect(await isCurrentDirectWhatsAppTyping(db!,job,newer)).toBe(true);
  await new PostgresWhatsAppRouteStore(db!).changeOwner(scope,1,'botpress');
  expect(await isCurrentDirectWhatsAppTyping(db!,job,newer)).toBe(false);
 });
});
