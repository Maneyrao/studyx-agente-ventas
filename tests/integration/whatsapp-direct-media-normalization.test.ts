import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { normalizeDirectWhatsAppMediaCapture } from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import { resolveDirectWhatsAppTarget } from '@/features/messaging/adapters/postgres-whatsapp-direct-ingress';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '@/features/messaging/ports/whatsapp-route';
const run=process.env.TEST_DATABASE_URL?describe:describe.skip;
const clients=process.env.TEST_DATABASE_URL?openIndependentLocalTestDatabases(1):[];
afterAll(async()=>{await Promise.all(clients.map(db=>db.end()));});
afterEach(()=>vi.unstubAllEnvs());
const sender='1512555555555';
async function fixture(test:(db:DbClient,scope:WhatsAppScope,capture:(message:Record<string,unknown>)=>Promise<string>)=>Promise<void>){
  const rollback=new Error('rollback');
  try{await clients[0].begin(async db=>{
    const slug=`media-${randomUUID()}`;
    const [workspace]=await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Media fixture') RETURNING id`;
    const scope={workspaceId:String(workspace.id),wabaId:'123456789',phoneNumberId:'234567890'};
    await new PostgresWhatsAppRouteStore(db).create(scope,'meta');
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','media']);
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG',slug);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','synthetic-only');vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    const capture=async(message:Record<string,unknown>)=>{
      const id=`wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug,{businessAccountId:scope.wabaId,phoneNumberId:scope.phoneNumberId},[{
        kind:'message',message_id:id,status:'',occurred_at:new Date().toISOString(),payload:{message:{...message,id,from:sender}},
      }],db);
      const [row]=await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
      return String(row.id);
    };
    await test(db,scope,capture);throw rollback;
  });}catch(error){if(error!==rollback)throw error;}
}
run('persisted signed media normalization into direct ingress',()=>{
  it('accepts mixed PNG hashes and preserves the caption and reply through real ingress',()=>fixture(async(db,scope,capture)=>{
    const bytes=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.from('fixture')]);
    const sha=createHash('sha256').update(bytes).digest();
    const captureId=await capture({type:'image',image:{id:'789',mime_type:'image/png',sha256:sha.toString('base64'),caption:'Quiero saber los contenidos'},context:{id:'wamid.previous'}});
    const analyzeImage=vi.fn().mockResolvedValue('Consulta sobre clases');
    const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'789',mime_type:'image/png',file_size:bytes.length,sha256:sha.toString('hex'),url:'https://lookaside.fbsbx.com/x'}))
      .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':'image/png'}}));
    const proof=await normalizeDirectWhatsAppMediaCapture(scope,captureId,1,{db,fetchImpl,ports:{verifyMediaIdentity:async()=>({id:'789',mime:'image/png',sha256:sha.toString('base64')}),analyzeImage}});
    const target=await resolveDirectWhatsAppTarget(db,scope,captureId,1,proof!);
    expect(target.normalized).toMatchObject({text:'Quiero saber los contenidos\nConsulta sobre clases',replyToId:'wamid.previous',phone:'+'+sender});
    expect(analyzeImage).toHaveBeenCalledWith(bytes,'image/png');
  }));
  it('isolates an invalid audio and preserves the later text and sender identity',()=>fixture(async(db,scope,capture)=>{
    const captureId=await capture({type:'audio',audio:{id:'789',mime_type:'audio/ogg',sha256:'invalid'}});
    const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'789',mime_type:'audio/ogg',file_size:10,sha256:'invalid',url:'https://lookaside.fbsbx.com/x'}));
    const proof=await normalizeDirectWhatsAppMediaCapture(scope,captureId,1,{db,fetchImpl});
    const failed=await resolveDirectWhatsAppTarget(db,scope,captureId,1,proof!);
    expect(failed.normalized.text).toBe('[audio_no_transcrito]');
    const nextId=await capture({type:'text',text:{body:'No me llames, prefiero chat'},context:{id:'wamid.previous'}});
    expect(await normalizeDirectWhatsAppMediaCapture(scope,nextId,1,{db,fetchImpl})).toBeNull();
    const next=await resolveDirectWhatsAppTarget(db,scope,nextId,1);
    expect(next.normalized).toMatchObject({text:'No me llames, prefiero chat',replyToId:'wamid.previous'});
    expect(next.identity.contactId).toBe(failed.identity.contactId);expect(fetchImpl).toHaveBeenCalledTimes(1);
  }));
  it.each(['audio','image'] as const)('keeps overlong %s unavailable instead of truncating away later instructions',kind=>fixture(async(db,scope,capture)=>{
    const caption=kind==='image'?'No quiero llamadas. '+ 'x'.repeat(980):undefined;
    const mime=kind==='image'?'image/png':'audio/ogg';
    const bytes=kind==='image'?Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.from('image fixture')]):Buffer.from('OggS audio fixture');
    const sha=createHash('sha256').update(bytes).digest('hex');
    const id=await capture({type:kind,[kind]:{id:'789',mime_type:mime,sha256:sha,...(caption?{caption}:{})}});
    const start='Sí, llamame ahora. ',end=' No, mejor no.',length=kind==='image'?4096:5000;
    const interpreted=start+'y'.repeat(length-start.length-end.length)+end;
    const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'789',mime_type:mime,file_size:bytes.length,sha256:sha,url:'https://lookaside.fbsbx.com/media'}))
      .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':mime}}));
    const proof=await normalizeDirectWhatsAppMediaCapture(scope,id,1,{db,fetchImpl,ports:{
      verifyMediaIdentity:async()=>({id:'789',mime,sha256:sha}),analyzeImage:async()=>interpreted,transcribeAudio:async()=>interpreted,
    }});
    const expected=kind==='image'?caption+'\n[imagen_no_interpretada]':'[audio_no_transcrito]';
    expect(proof?.text).toBe(expected);expect(proof!.text.length).toBeLessThanOrEqual(4096);
    expect((await resolveDirectWhatsAppTarget(db,scope,id,1,proof!)).normalized.text).toBe(expected);
    const next=await capture({type:'text',text:{body:'Mejor continuemos por escrito'}});
    expect((await resolveDirectWhatsAppTarget(db,scope,next,1)).normalized.text).toBe('Mejor continuemos por escrito');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  }));

});
