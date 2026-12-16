import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { selectStripePaymentsForLine } from '@/features/payments/application/stripe-line-owner';
import { randomUUID } from 'node:crypto';

const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });
afterEach(() => vi.unstubAllEnvs());

describe.skipIf(!db)('payment isolation before webhook writes and sandbox recovery', () => {
  it('ignores the other line in both directions, including legacy and paused routes', async () => {
    const rollback = new Error('fixture rollback');
    await expect(db!.begin(async tx => {
      const [w] = await tx`INSERT INTO workspaces(slug,display_name) VALUES(${'pay-'+randomUUID().slice(0,8)},'Test') RETURNING id`;
      const [o] = await tx`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${w.id},'TEST','Test','course','active','test','fixed',360,'USD','one_time') RETURNING id`;
      const pilot = '1313661885166209', other = '600001';
      const ids:string[] = [];
      for (const phone of [pilot, other]) {
        await tx`SELECT * FROM studyx_private.whatsapp_route_create(${w.id},'501',${phone},'meta')`;
        const sender = '1202555017' + ids.length;
        const [c] = await tx`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+sender},'whatsapp') RETURNING id`;
        await tx`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES(${w.id},${c.id},'whatsapp')`;
        const [t] = await tx`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id)
            VALUES (${c.id},'whatsapp_cloud',${'501:'+phone},'whatsapp',${sender}) RETURNING id`;
        await tx`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
           VALUES(${w.id},'501',${phone},${sender},${c.id},${t.id})`;
        const [v] = await tx`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${c.id},'whatsapp',${t.id}) RETURNING id`;
        const [p] = await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,source_conversation_id,provider,amount,currency,environment,status,checkout_mode,plan_code,idempotency_key,created_at)
          VALUES(${w.id},${c.id},${o.id},${v.id},'stripe',360,'USD','test','reserved','payment','one_time',${randomUUID()},now()-interval '1 hour') RETURNING id`;
        ids.push(p.id);
      }
      const assert = async (line:string, expected:string[]) => {
        vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID',line);
        vi.stubEnv('STUDYX_LEGACY_ROUTES_OWNER',String(line!==pilot));
        for (const id of ids) {
          expect((await selectStripePaymentsForLine(tx,{paymentId:id})).length).toBe(Number(expected.includes(id)));
        }
        const found = await selectStripePaymentsForLine(tx,{minAgeMinutes:15,maxAgeDays:3,limit:200});
        expect(found.map(row=>row.id).filter(id=>ids.includes(id))).toEqual(expected);
      };
      await assert(pilot,[ids[0]]);
      await assert(other,[ids[1]]);
      await assert('',[ids[1]]);
      await tx`UPDATE studyx_private.whatsapp_routes SET owner='paused' WHERE workspace_id=${w.id} AND phone_number_id=${pilot}`;
      await assert(other,[ids[1]]);
      await assert(pilot,[]);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
