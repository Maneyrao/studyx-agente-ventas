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
