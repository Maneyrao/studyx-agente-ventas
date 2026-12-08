import { createHash } from 'node:crypto';
import { describe,it,expect,vi } from 'vitest';
import { downloadVerifiedWhatsAppMedia, interpretVerifiedWhatsAppMedia } from '@/features/messaging/adapters/whatsapp-direct-media';
const bytes = Buffer.from('OggSfixture');
const sha256 = createHash('sha256').update(bytes).digest('base64');
const options = (url = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123') => ({
  accessToken:'secret',graphApiVersion:'v23.0',maxBytes:32,
  ports: { verifyMediaIdentity: vi.fn().mockResolvedValue({id:'123',mime:'audio/ogg',sha256}),transcribeAudio:vi.fn().mockResolvedValue('texto') },
  fetchImpl:vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'123',mime_type:'audio/ogg',file_size:bytes.length,url,sha256}))
    .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':'audio/ogg'}})),
});
describe('verified direct media',()=>{
  it('downloads only the signed identity and delegates unchanged bytes to the existing audio port',async()=>{
    const o=options();expect(await interpretVerifiedWhatsAppMedia('capture',o)).toBe('texto');
    expect(o.ports.transcribeAudio).toHaveBeenCalledWith(bytes,'audio/ogg');
    expect(o.ports.verifyMediaIdentity).toHaveBeenCalledWith('capture');
  });
  it.each(['https://evil.test/private','http://lookaside.fbsbx.com/private','https://lookaside.fbsbx.com.evil.test/x','https://user:pass@lookaside.fbsbx.com/x'])(
    'rejects unsafe media URL %s before attaching a bearer token',async url=>{
      const o=options(url);await expect(downloadVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('HOST_REJECTED');expect(o.fetchImpl).toHaveBeenCalledTimes(1);
    });
  it.each(['hex', 'base64'] as const)('accepts signed hex with Graph %s and verifies actual bytes',async encoding=>{
    const o=options();o.ports.verifyMediaIdentity.mockResolvedValue({id:'123',mime:'audio/ogg',sha256:createHash('sha256').update(bytes).digest('hex')});
    o.fetchImpl.mockReset().mockResolvedValueOnce(Response.json({id:'123',mime_type:'audio/ogg',file_size:bytes.length,url:'https://lookaside.fbsbx.com/x',sha256:createHash('sha256').update(bytes).digest(encoding)}))
      .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':'audio/ogg'}}));
    expect((await downloadVerifiedWhatsAppMedia('capture',o)).bytes).toEqual(bytes);
  });
  it('rejects a forged identity without network I/O',async()=>{
    const o=options();o.ports.verifyMediaIdentity.mockResolvedValue(null);
    await expect(downloadVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('NOT_AUTHORIZED');expect(o.fetchImpl).not.toHaveBeenCalled();
  });
  it('bounds body bytes even with a lying content-length',async()=>{
    const o=options();o.fetchImpl.mockReset().mockResolvedValueOnce(Response.json({id:'123',mime_type:'audio/ogg',file_size:7,url:'https://lookaside.fbsbx.com/x',sha256}))
      .mockResolvedValueOnce(new Response(Buffer.alloc(33),{headers:{'content-type':'audio/ogg','content-length':'7'}}));
    await expect(downloadVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('TOO_LARGE');
  });
});

describe('media integrity and safe failure',()=>{
  it.each([undefined,'',sha256+'!',sha256.trimEnd()+' ',sha256.slice(0,-1),Buffer.alloc(31).toString('base64'),Buffer.alloc(33).toString('base64'),'a'.repeat(63)])(
    'rejects a malformed or non-32-byte signed hash (%s) before download',async invalid=>{
      const o=options();o.ports.verifyMediaIdentity.mockResolvedValue({id:'123',mime:'audio/ogg',sha256:invalid});
      await expect(interpretVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('HASH_MISMATCH');
      expect(o.fetchImpl).toHaveBeenCalledTimes(1);expect(o.ports.transcribeAudio).not.toHaveBeenCalled();
    });
  it('rejects modified bytes even when both declared hashes agree',async()=>{
    const o=options();o.fetchImpl.mockReset().mockResolvedValueOnce(Response.json({id:'123',mime_type:'audio/ogg',file_size:bytes.length,url:'https://lookaside.fbsbx.com/x',sha256}))
      .mockResolvedValueOnce(new Response(Buffer.from('OggSmutated'),{headers:{'content-type':'audio/ogg'}}));
    await expect(interpretVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('HASH_MISMATCH');expect(o.ports.transcribeAudio).not.toHaveBeenCalled();
  });
  it('rejects a false file signature even when its hash is correct',async()=>{
    const data=Buffer.from('not an ogg'),hash=createHash('sha256').update(data).digest('base64');
    const o=options();o.ports.verifyMediaIdentity.mockResolvedValue({id:'123',mime:'audio/ogg',sha256:hash});
    o.fetchImpl.mockReset().mockResolvedValueOnce(Response.json({id:'123',mime_type:'audio/ogg',file_size:data.length,url:'https://lookaside.fbsbx.com/x',sha256:hash}))
      .mockResolvedValueOnce(new Response(data,{headers:{'content-type':'audio/ogg'}}));
    await expect(interpretVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('MIME_MISMATCH');expect(o.ports.transcribeAudio).not.toHaveBeenCalled();
  });
  it.each([404,410])('classifies expired retrieval (%s) without interpreting',async status=>{
    const o=options();o.fetchImpl.mockReset().mockResolvedValueOnce(new Response(null,{status}));
    await expect(interpretVerifiedWhatsAppMedia('capture',o)).rejects.toThrow('EXPIRED');expect(o.ports.transcribeAudio).not.toHaveBeenCalled();
  });
  it('keeps the audio failure factual when the transcriber throws a private provider error',async()=>{
    const o=options();o.ports.transcribeAudio.mockRejectedValue(new Error('private provider URL and key'));
    expect(await interpretVerifiedWhatsAppMedia('capture',o)).toBe('[audio_no_transcrito]');
  });
  it('accepts a PNG with mixed SHA formats and delegates the exact image bytes',async()=>{
    const data=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.from('fixture')]);
    const hash=createHash('sha256').update(data),hex=hash.digest('hex');
    const analyzeImage=vi.fn().mockResolvedValue('Consulta de contenidos');
    const o={...options(),ports:{verifyMediaIdentity:async()=>({id:'123',mime:'image/png',sha256:hex}),analyzeImage},
      fetchImpl:vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({id:'123',mime_type:'image/png',file_size:data.length,url:'https://lookaside.fbsbx.com/x',sha256:Buffer.from(hex,'hex').toString('base64')}))
        .mockResolvedValueOnce(new Response(data,{headers:{'content-type':'image/png'}}))};
    expect(await interpretVerifiedWhatsAppMedia('capture',o)).toBe('Consulta de contenidos');expect(analyzeImage).toHaveBeenCalledWith(data,'image/png');
  });
});
