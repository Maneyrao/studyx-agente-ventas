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
