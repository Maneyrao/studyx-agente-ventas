import { describe, expect, it } from 'vitest';
import { normalizeCapturedWhatsAppText, requireLocalWhatsAppPreviewDatabase } from '@/features/messaging/domain/whatsapp-preview-input';

describe('WhatsApp preview input', () => {
  it('requires a dedicated loopback preview DB and refuses the default app DB', () => {
    expect(requireLocalWhatsAppPreviewDatabase('postgres://postgres@127.0.0.1:55434/studyx_whatsapp_preview'))
      .toContain('/studyx_whatsapp_preview');
    for (const url of ['postgres://postgres@remote.example:55434/studyx_whatsapp_preview',
      'postgres://postgres@127.0.0.1:55434/studyx_whatsapp_preview?host=remote.example',
      'postgres://postgres@127.0.0.1:55434/studyx_test']) {
      expect(() => requireLocalWhatsAppPreviewDatabase(url)).toThrow('WHATSAPP_PREVIEW_REQUIRES_LOCAL_DATABASE');
    }
  });

  it('keeps the exact phone, text, quote and attribution from the signed message', () => {
    expect(normalizeCapturedWhatsAppText({ message: {
      type: 'text', from: '12025550101', text: { body: 'Hola\nQuiero seguir' },
      context: { id: 'wamid.quoted' }, referral: { source_id: 'ad-1', ctwa_clid: 'click-1' },
    }, contact: { wa_id: '12025550999' } })).toEqual({
      phone: '+12025550101', text: 'Hola\nQuiero seguir', replyToId: 'wamid.quoted',
      attribution: { meta_source_id: 'ad-1', meta_ctwa_clid: 'click-1' },
    });
  });

  it('holds unsupported text identities instead of guessing from the contact profile', () => {
    expect(normalizeCapturedWhatsAppText({ message: {
      type: 'text', from_user_id: 'US.synthetic', text: { body: 'Hola' },
    }, contact: { wa_id: '12025550101' } })).toEqual({ held: 'SENDER_PHONE_NOT_VERIFIED' });
    expect(normalizeCapturedWhatsAppText({ message: { type: 'image', from: '12025550101' } }))
      .toEqual({ held: 'MESSAGE_NOT_TEXT' });
  });
});

describe('signed interactive input',()=>{
  it.each([
    {type:'button',button:{text:'Quiero seguir por chat',payload:'call_now'}},
    {type:'interactive',interactive:{type:'button_reply',button_reply:{title:'Quiero seguir por chat',id:'call_now'}}},
    {type:'interactive',interactive:{type:'list_reply',list_reply:{title:'Quiero seguir por chat',id:'call_now',description:'Llámame ahora'}}},
  ])('normalizes only the selected visible response with its quote',message=>{
    expect(normalizeCapturedWhatsAppText({message:{...message,from:'12025550101',context:{id:'wamid.previous'}}})).toEqual({
      phone:'+12025550101',text:'Quiero seguir por chat',replyToId:'wamid.previous',attribution:{},
    });
  });
  it.each(['reaction','sticker','video','document','location'])('keeps %s isolated instead of reading its text-like metadata',type=>{
    expect(normalizeCapturedWhatsAppText({message:{type,from:'12025550101',text:{body:'sí'},reaction:{emoji:'👍'},document:{filename:'Llámame ahora'}}})).toEqual({held:'MESSAGE_NOT_TEXT'});
  });
});

describe('Meta campaign URL attribution',()=>{
  it('restores UTM fields alongside native campaign identity and the exact reply reference',()=>{
    const source_url='https://example.test/ad?utm_campaign=Equipo%20Norte&utm_content=video-2';
    expect(normalizeCapturedWhatsAppText({message:{type:'text',from:'12025550101',text:{body:'Quiero información'},context:{id:'wamid.ad'},
      referral:{source_url,source_id:'ad-1',campaign_name:'Campaña nativa',ctwa_clid:'click-1'}}})).toMatchObject({
      replyToId:'wamid.ad',attribution:{meta_source_url:source_url,meta_source_id:'ad-1',meta_campaign_name:'Campaña nativa',meta_ctwa_clid:'click-1',meta_utm_campaign:'Equipo Norte',meta_utm_content:'video-2'},
    });
  });
  it.each(['not a URL','https://example.test/no-query','javascript:alert(1)?utm_campaign=invented'])('does not invent URL labels for %s',source_url=>{
    const result=normalizeCapturedWhatsAppText({message:{type:'text',from:'12025550101',text:{body:'Hola'},referral:{source_url,source_id:'ad-1'}}});
    expect('attribution'in result&&result.attribution.meta_utm_campaign).toBeUndefined();
  });
});
