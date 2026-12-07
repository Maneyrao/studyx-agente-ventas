import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { ingestMetaTestCapture } from '@/lib/services/ingestion.service';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { isRestrictedLocalMetaTestTurn } from '@/features/messaging/adapters/restricted-meta-test-turn';
const enabled = process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview') === true;
describe.skipIf(!enabled)('Restricted local Meta pilot provenance', () => {
  const db = enabled ? openLocalTestDatabase() : null;
  const slug = `restricted-${randomUUID()}`;
  const account = {businessAccountId:'900101',phoneNumberId:'900102'};
  let workspaceId: string;
  beforeAll(async () => {
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);
    vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID',account.businessAccountId);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',account.phoneNumberId);
    const [w] = await db!`INSERT INTO workspaces(slug,display_name,environment) VALUES(${slug},'Restricted local proof','sandbox') RETURNING id`;
    workspaceId=w.id;
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });
  async function fixture() {
    const from=`1518${randomInt(1e8,1e9)}`;
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS',`+${from}`);
    const message_id=`wamid.${randomUUID()}`;
    await captureWhatsAppWebhookBatch(slug,account,[{kind:'message',status:'',message_id,occurred_at:new Date().toISOString(),
      payload:{message:{id:message_id,from,type:'text',text:{body:'Hola'}}}}],db!);
    const [capture] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${message_id}`;
    const turn=await ingestMetaTestCapture(capture.id);
    return {...turn,captureId:capture.id};
  }
  it('accepts signed allowlisted pilot only and rechecks current configuration and all batch messages', async () => {
    const turn=await fixture();
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(true);
    const original=process.env.STUDYX_META_TEST_RECIPIENTS!;
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS','+15180000000');
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
    vi.stubEnv('STUDYX_META_TEST_RECIPIENTS',original);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID','999001');
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
    vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',account.phoneNumberId);
    await db!`INSERT INTO messages(conversation_id,contact_id,direction,content,batch_id)
      SELECT conversation_id,contact_id,'inbound','unsigned mixed message',batch_id FROM messages WHERE id=${turn.turnId}::uuid`;
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
  });
  it('rejects disguised direct captures and scopes already registered for commercial ownership', async () => {
    const turn=await fixture();
    await db!`UPDATE studyx_private.whatsapp_webhook_inbox SET direct_batch_id=${turn.batchId}::uuid WHERE id=${turn.captureId}::uuid`;
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
    await db!`UPDATE studyx_private.whatsapp_webhook_inbox SET direct_batch_id=NULL WHERE id=${turn.captureId}::uuid`;
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(true);
    await db!`SELECT studyx_private.whatsapp_route_create(${workspaceId}::uuid,${account.businessAccountId},${account.phoneNumberId},'paused')`;
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
    await db!`DELETE FROM studyx_private.whatsapp_routes WHERE workspace_id=${workspaceId}::uuid`;
    expect(await isRestrictedLocalMetaTestTurn(db!,turn.turnId)).toBe(false);
  });
});
