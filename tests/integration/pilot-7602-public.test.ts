import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { env, scope } from '../helpers/line-7602-config';
import { pilotOwnershipReady } from '@/features/messaging/adapters/pilot-7602-ownership';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { readDirectWhatsAppJobOwnership } from '@/features/messaging/adapters/whatsapp-direct-job-ownership';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { resolveDirectWhatsAppTarget } from '@/features/messaging/adapters/postgres-whatsapp-direct-ingress';
import { PostgresWhatsAppScopedIdentity } from '@/features/messaging/adapters/postgres-whatsapp-scoped-identity';
import { isWhatsAppPilotAllowed } from '@/features/messaging/domain/whatsapp-pilot-policy';

const local = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await Promise.all(clients.map(client => client.end())); });

local('7602 public intake', () => {
  it('holds a pre-existing identity while processing two other senders of the same delivery exactly once', async () => {
    const rollback = new Error('rollback pilot fixture');
    await expect(clients[0].begin(async db => {
      const [w] = await db`INSERT INTO public.workspaces(slug,display_name) VALUES('studyx','Local')
        ON CONFLICT(slug) DO UPDATE SET slug=excluded.slug RETURNING id`;
      const workspaceId = String(w.id);
      const {wabaId, phoneNumberId, allowedEffects} = scope;
      const line = {workspaceId,wabaId,phoneNumberId};
      const account = {businessAccountId:wabaId,phoneNumberId};
      for (const [key,value] of Object.entries(env)) vi.stubEnv(key,value);
      vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED','true');
      vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...line,mode:'public',allowedEffects}));
      await db`SELECT * FROM studyx_private.whatsapp_route_create(${workspaceId},${wabaId},${phoneNumberId},'meta')`;
      await db`SELECT * FROM studyx_private.whatsapp_route_create(${workspaceId},'503','601','meta')`;
      const existing = '12025550191', a = '12025550192', b = '12025550193';
      await db`INSERT INTO contacts(phone,channel_origin) VALUES(${'+'+existing},'whatsapp')`;
      expect(await pilotOwnershipReady(db)).toBe(true);
      expect(await pilotOwnershipReady(db,process.env,existing)).toBe(false);
      const events = [existing,a,b].map((from,index) => {
        const id='wamid.'+randomUUID();
        return {kind:'message' as const,message_id:id,status:'' as const,occurred_at:new Date(Date.now()-5000+index).toISOString(),
          payload:{message:{id,from,type:'text',text:{body:'Hola'}}}};
      });
      await expect(captureWhatsAppWebhookBatch('studyx',{businessAccountId:'503',phoneNumberId:'601'},events,db)).rejects.toThrow('PILOT_NOT_READY');
      await captureWhatsAppWebhookBatch('studyx',account,events,db);
      await captureWhatsAppWebhookBatch('studyx',account,events,db);
      const jobs=new PostgresWhatsAppInboxJobs(db,line);
      const resolved:string[]=[];
      for(let n=0;n<3;n++){
        const job=await jobs.claim('pilot-test',30000);
        if(!job) throw new Error('missing scoped job');
        const proof=await readDirectWhatsAppJobOwnership(db,job);
        if(!proof.owned) {
          expect(proof.reason).toBe('PILOT_SCOPE_DENIED');
          expect(await jobs.retry({...job,resultReason:proof.reason,resultKind:'quarantined'},0,true)).toBe(true);
          continue;
        }
        const target=await resolveDirectWhatsAppTarget(db,line,job.captureId,job.expectedRevision);
        resolved.push(target.identity.senderId);
        expect(isWhatsAppPilotAllowed(line,target.identity.senderId,target.contact.phone,'message')).toBe(true);
        expect(isWhatsAppPilotAllowed(line,target.identity.senderId,existing,'message')).toBe(false);
        expect(isWhatsAppPilotAllowed(line,target.identity.senderId,target.contact.phone,'call')).toBe(false);
        expect(await jobs.finish(job)).toBe(true);
      }
      expect(resolved.sort()).toEqual([a,b]);
      expect(await jobs.claim('pilot-test',30000)).toBeNull();
      expect(await db`SELECT contact_id FROM studyx_private.whatsapp_scoped_identities WHERE sender_id=${existing}`).toHaveLength(0);
      expect(await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE phone_number_id='601'`).toHaveLength(0);
      // Regression evidence for the pending cutover. This assertion must flip to
      // two independent identities when the shared-schema change lands.
      const [inbound]=await db`INSERT INTO studyx_private.whatsapp_webhook_inbox
          (workspace_id,business_account_id,phone_number_id,kind,message_id,status,occurred_at,payload,public_capture,pilot_eligible_at)
        VALUES (${workspaceId},'503','601','message',${'wamid.'+randomUUID()},'',now(),
          ${db.json({message:{from:a}})}::jsonb,true,now()) RETURNING id`;
      const otherLine = {workspaceId,wabaId:'503',phoneNumberId:'601'};
      const second = await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(otherLine,String(inbound.id));
      expect(second).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
