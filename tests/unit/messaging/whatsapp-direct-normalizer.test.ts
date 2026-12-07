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

});
