import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { pilotOwnershipReady } from '@/features/messaging/adapters/pilot-7602-ownership';

const local = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(client => client.end())); });

local('pilot ownership in a shared workspace', () => {
  it('rejects an existing unbound contact, a conflicting thread and a stale route', async () => {
    const rollback = new Error('rollback pilot fixture');
    await expect(clients[0].begin(async db => {
      const [workspace] = await db`INSERT INTO public.workspaces(slug,display_name) VALUES('studyx','Local')
        ON CONFLICT(slug) DO UPDATE SET slug=excluded.slug RETURNING id`;
      const w=String(workspace.id), a=String(randomInt(10000000,99999999)), p=String(randomInt(10000000,99999999));
      const sender='1202555'+String(randomInt(1000,9999));
      const env={
        STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify({workspaceId:w,wabaId:a,phoneNumberId:p,
          participantPhoneE164:'+'+sender,allowedEffects:['turn','message','media']}),
        STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION:'1',
      };
      await db`SELECT * FROM studyx_private.whatsapp_route_create(${w},${a},${p},'meta')`;
      expect(await pilotOwnershipReady(db,env)).toBe(true);
      expect(await pilotOwnershipReady(db,{...env,STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION:'2'})).toBe(false);
      const [contact]=await db`INSERT INTO public.contacts(phone,channel_origin) VALUES(${'+'+sender},'whatsapp') RETURNING id`;
      const cid=String(contact.id);
      expect(await pilotOwnershipReady(db,env)).toBe(false);
      await db`INSERT INTO public.workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${w},${cid},'whatsapp')`;
      const [thread]=await db`INSERT INTO public.channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
        VALUES(${cid},'whatsapp_cloud',${a+':'+p},'whatsapp',${sender}) RETURNING id`;
      await db`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
        VALUES(${w},${a},${p},${sender},${cid},${String(thread.id)})`;
      expect(await pilotOwnershipReady(db,env)).toBe(true);
      const [other]=await db`INSERT INTO public.channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
        VALUES(${cid},'whatsapp_cloud',${randomUUID()},'whatsapp',${sender}) RETURNING id`;
      await db`INSERT INTO public.conversations(contact_id,channel,channel_thread_id) VALUES(${cid},'whatsapp',${String(other.id)})`;
      expect(await pilotOwnershipReady(db,env)).toBe(false);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
