import {createHash,createHmac,randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {fixture7602 as env} from '../../helpers/line-7602-e2e';
import {verifyTick} from '@/lib/cron/private-7602';
vi.mock('@/features/messaging/domain/pilot-7602-pins',async()=>{
  const {createHash}=await import('node:crypto');
  return {testerHash:createHash('sha256').update('+12025550110').digest('hex'),tabFileHash:''};
});
it.each(['/api/cron/whatsapp-recovery','/api/cron/call-appointments'] as const)('only accepts fresh, signed pilot ticks for %s',path=>{
  const now=Date.now(),ts=Math.floor(now/1000).toString(),id=randomUUID();
  const key=createHmac('sha256',env.CRON_SECRET).update('studyx-7602-scheduler-v1').digest('hex');
  const proof=createHmac('sha256',key).update([env.VERCEL_PROJECT_ID,'GET',path,ts,id].join('\n')).digest('hex');
  const headers={'x-studyx-tick':id,'x-studyx-time':ts,'x-studyx-proof':proof};
  const url='https://studyx-emma-piloto-7602.vercel.app'+path;
  const signed=new Request(url,{headers});
  expect(verifyTick(signed,path,env,now)).toBe(id);
  expect(verifyTick(signed,path,env,now+31000)).toBeNull();
  expect(verifyTick(signed,path,{...env,STUDYX_WHATSAPP_PUBLIC_ENABLED:'true'})).toBeNull();
  expect(verifyTick(signed,path,{...env,CRON_SECRET:'different'})).toBeNull();
  expect(verifyTick(signed,path,{...env,DATABASE_URL:'postgresql://localhost'})).toBeNull();
  for(const req of [new Request(url+'?force=1',{headers}),new Request(url,{headers,method:'POST'}),
    new Request(url.replace('piloto','invalid'),{headers}),new Request(url+'s',{headers}),
    new Request(url,{headers:{...headers,'x-studyx-proof':createHash('sha256').update('bad').digest('hex')}})])
    expect(verifyTick(req,path,env)).toBeNull();
});
