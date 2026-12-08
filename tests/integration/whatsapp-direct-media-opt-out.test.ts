import { randomInt,randomUUID } from 'node:crypto';
import { afterAll,afterEach,describe,expect,it,vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { sql } from '@/lib/db/orchestrator';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { normalizeDirectWhatsAppMediaCapture } from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const db=process.env.TEST_DATABASE_URL?openLocalTestDatabase():null;
afterAll(async()=>{await db?.end();await sql.end();});afterEach(()=>vi.unstubAllEnvs());
run('signed attachment caption opt-out',()=>{
  it('revokes consent through real ingress before invalid media can invoke a provider',async()=>{
    const slug='media-stop-'+randomUUID(),sender='1512'+randomInt(100000000,999999999);
    const [workspace]=await db!`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Media STOP fixture') RETURNING id`;
    const scope={workspaceId:String(workspace.id),wabaId:'123456789',phoneNumberId:'234567890'};
    await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn']);
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    const messageId='wamid.'+randomUUID();
    await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
      kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
      payload:{message:{id:messageId,from:sender,type:'image',image:{id:'789',mime_type:'image/png',sha256:'invalid',caption:'STOP'}}},
    }],db!);
    const [capture]=await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
    const fetchImpl=vi.fn<typeof fetch>(),analyzeImage=vi.fn(),verifyMediaIdentity=vi.fn();
    const proof=await normalizeDirectWhatsAppMediaCapture(scope,String(capture.id),1,{db:db!,fetchImpl,ports:{verifyMediaIdentity,analyzeImage}});
    expect(proof).toMatchObject({kind:'unsupported',text:'STOP'});
    const ingested=await ingestDirectWhatsAppCapture(String(capture.id),scope,1,proof!);
    const [permission]=await db!`SELECT permission.consent_status FROM contact_channel_permissions permission
      JOIN conversations conversation ON conversation.contact_id=permission.contact_id
      WHERE conversation.id=${ingested.conversationId}::uuid AND permission.channel='whatsapp'`;
    expect(permission.consent_status).toBe('revoked');
    expect(fetchImpl).not.toHaveBeenCalled();expect(analyzeImage).not.toHaveBeenCalled();expect(verifyMediaIdentity).not.toHaveBeenCalled();
  });
});
