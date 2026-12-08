import { stubWhatsAppPilotFixture } from '../../helpers/whatsapp-pilot-fixture';
import { createHash } from 'node:crypto';
import { describe,it,expect,vi } from 'vitest';
vi.mock('@/lib/db/orchestrator',()=>({sql:vi.fn()}));
import { normalizeDirectWhatsAppMediaCapture,verifiesNormalizedWhatsAppMedia } from '@/features/messaging/adapters/whatsapp-direct-media-normalizer';
import { configuredWhatsAppMediaPorts } from '@/features/messaging/adapters/whatsapp-direct-media';
import type { DbClient } from '@/lib/db/types';
const scope={workspaceId:'c00748c1-798f-4bee-b452-b790a23d9a6d',wabaId:'123',phoneNumberId:'456'};
describe('verified media normalization handoff',()=>{
  it('binds interpreted text to exact signed payload, capture and business scope',async()=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fake');vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    try {
      const bytes=Buffer.from('OggSfixture'),sha256=createHash('sha256').update(bytes).digest('base64');
      const payload={message:{id:'wamid.in',type:'audio',from:'1512555555555',audio:{id:'789',mime_type:'audio/ogg',sha256}}};
      const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.in'}]) as unknown as DbClient;
      const ports={verifyMediaIdentity:vi.fn().mockResolvedValue({id:'789',mime:'audio/ogg',sha256}),transcribeAudio:vi.fn().mockResolvedValue('Quiero saber el precio.')};
      const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'789',mime_type:'audio/ogg',file_size:bytes.length,sha256,url:'https://lookaside.fbsbx.com/x'}))
        .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':'audio/ogg'}}));
      const proof=await normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db,ports,fetchImpl});expect(proof?.text).toBe('Quiero saber el precio.');
      expect(verifiesNormalizedWhatsAppMedia(proof!,scope,'capture',payload)).toBe(true);
      expect(verifiesNormalizedWhatsAppMedia({...proof!},scope,'capture',payload)).toBe(false);
      expect(verifiesNormalizedWhatsAppMedia(proof!,{...scope,phoneNumberId:'other'},'capture',payload)).toBe(false);
      expect(verifiesNormalizedWhatsAppMedia(proof!,scope,'capture',{message:{...payload.message,id:'changed'}})).toBe(false);
    } finally {vi.unstubAllEnvs();}
  });
  it('preserves existing disabled-provider fallback texts without external requests',async()=>{
    const ports=configuredWhatsAppMediaPorts(async()=>null,{});
    expect(await ports.transcribeAudio!(Buffer.from('OggS'), 'audio/ogg')).toBe('[audio_no_transcrito]');
    expect(await ports.analyzeImage!(Buffer.from('image'), 'image/png')).toBe('[imagen_no_interpretada]');
  });
  it('preserves unsupported media markers without downloading or interpreting',async()=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try {
      for(const type of ['video','document','sticker','location']) {
        const payload={message:{id:'wamid.in',type,from:'1512555555555'}};
        const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.in'}]) as unknown as DbClient;
        const fetchImpl=vi.fn<typeof fetch>();
        const proof=await normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db,fetchImpl});
        expect(proof?.kind).toBe('unsupported');expect(proof?.text).toBe(type==='location'?'[whatsapp_tipo_no_soportado]':'[whatsapp_media_no_soportado]');
        expect(fetchImpl).not.toHaveBeenCalled();expect(verifiesNormalizedWhatsAppMedia(proof!,scope,'capture',payload)).toBe(true);
      }
    }finally{vi.unstubAllEnvs();}
  });

  it('defers media before any work when its job budget is exhausted',async()=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try{
      const db=vi.fn() as unknown as DbClient;
      await expect(normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db,deadlineAt:Date.now()+100})).rejects.toThrow('WHATSAPP_JOB_DEADLINE');
      expect(db).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });

  it.each(['image','video','document'] as const)('retains a signed %s caption and quote without treating the filename as text',async kind=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try {
      const payload={message:{id:'wamid.in',type:kind,from:'1512555555555',context:{id:'wamid.prev'},[kind]:{caption:'Prefiero seguir por chat',filename:'Llámame ahora'}}};
      const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.in'}]) as unknown as DbClient;
      const fetchImpl=vi.fn<typeof fetch>();
      const proof=await normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db,fetchImpl});
      expect(proof?.text).toBe(`Prefiero seguir por chat\n${kind==='image'?'[imagen_no_interpretada]':'[whatsapp_media_no_soportado]'}`);
      expect(verifiesNormalizedWhatsAppMedia(proof!,scope,'capture',payload)).toBe(true);expect(fetchImpl).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });
  it('isolates an invalid audio and allows the next text through the real normalizers',async()=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN','fake');vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION','v23.0');
    try {
      const payload={message:{id:'wamid.bad',type:'audio',from:'1512555555555',audio:{id:'789',mime_type:'audio/ogg',sha256:'invalid'}}};
      const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.bad'}]) as unknown as DbClient;
      const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'789',mime_type:'audio/ogg',file_size:10,sha256:'invalid',url:'https://lookaside.fbsbx.com/x'}));
      expect((await normalizeDirectWhatsAppMediaCapture(scope,'bad',1,{db,fetchImpl}))?.text).toBe('[audio_no_transcrito]');
      const nextPayload={message:{id:'wamid.next',type:'text',from:'1512555555555',text:{body:'No me llames'},context:{id:'wamid.previous'}}};
      (db as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([{sender:'1512555555555',payload:nextPayload,message_id:'wamid.next'}]);
      expect(await normalizeDirectWhatsAppMediaCapture(scope,'next',1,{db,fetchImpl})).toBeNull();
      const {normalizeCapturedWhatsAppText}=await import('@/features/messaging/domain/whatsapp-preview-input');
      expect(normalizeCapturedWhatsAppText(nextPayload)).toMatchObject({text:'No me llames',replyToId:'wamid.previous'});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }finally{vi.unstubAllEnvs();}
  });
  it('does not convert a reaction into the emoji or a consent phrase',async()=>{
    stubWhatsAppPilotFixture(scope, '+1512555555555', ['turn', 'media']);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try{
      const payload={message:{id:'wamid.in',type:'reaction',from:'1512555555555',reaction:{emoji:'👍',message_id:'wamid.call'},text:{body:'sí'}}};
      const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.in'}]) as unknown as DbClient;
      expect((await normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db}))?.text).toBe('[whatsapp_tipo_no_soportado]');
    }finally{vi.unstubAllEnvs();}
  });

  it.each(['image','video','document'] as const)('respects a signed STOP caption on %s without media permission or provider access',async kind=>{
    stubWhatsAppPilotFixture(scope,'+1512555555555',['turn']);vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
    try{
      const payload={message:{id:'wamid.stop',type:kind,from:'1512555555555',[kind]:{id:'789',mime_type:kind==='image'?'image/png':'application/octet-stream',sha256:'invalid',caption:'STOP'}}};
      const db=vi.fn().mockResolvedValue([{sender:'1512555555555',payload,message_id:'wamid.stop'}]) as unknown as DbClient;
      const fetchImpl=vi.fn<typeof fetch>(),analyzeImage=vi.fn();
      const proof=await normalizeDirectWhatsAppMediaCapture(scope,'capture',1,{db,fetchImpl,ports:{verifyMediaIdentity:vi.fn(),analyzeImage}});
      expect(proof?.text).toBe('STOP');expect(proof?.kind).toBe('unsupported');
      expect(fetchImpl).not.toHaveBeenCalled();expect(analyzeImage).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });

});
