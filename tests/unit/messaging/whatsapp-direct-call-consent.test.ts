import { describe, expect, it } from 'vitest';
import { laterInputsPreserveCallConsent } from '@/features/messaging/adapters/whatsapp-direct-call-consent';
import { selectAuthorizedVoiceConsentSourceIndex } from '@/features/calls/domain/call-consent';
import { immediateCallRequestIsCurrent, IMMEDIATE_CALL_REQUEST_LIFETIME_MS } from '@/shared/conversation/call-availability';

describe('pending direct call consent', () => {
  const ack = { preserved: true, interpreted: true, text: 'oki', message_type: 'text', call_preference: 'call', call_offer_status: 'accepted' };
  it('keeps harmless interpreted acknowledgement without granting a new permission', () => {
    expect(laterInputsPreserveCallConsent([ack])).toBe('fresh');
    expect(laterInputsPreserveCallConsent([{ ...ack, text: 'acá estoy esperando' }])).toBe('fresh');
    expect(laterInputsPreserveCallConsent([{ ...ack, text: 'mejor no' }])).toBe('blocked');
    expect(laterInputsPreserveCallConsent([{ ...ack, preserved: false }])).toBe('blocked');
    expect(laterInputsPreserveCallConsent([{ ...ack, interpreted: false }])).toBe('waiting');
    expect(laterInputsPreserveCallConsent([{ ...ack, call_offer_status: 'declined' }])).toBe('blocked');
  });
  it.each(['no', 'mañana', 'Llámame al +15125550199', 'sí, pero ahora no', 'prefiero chat', 'tal vez'])('blocks changed or ambiguous input: %s', text => {
    expect(laterInputsPreserveCallConsent([{ ...ack, text, preserved: false }])).toBe('blocked');
  });
  it('never treats reaction or caption as call consent', () => {
    expect(laterInputsPreserveCallConsent([{ ...ack, message_type: 'reaction' }])).toBe('blocked');
  });
  it('keeps exact availability provenance before a trailing acknowledgement', () => {
    expect(selectAuthorizedVoiceConsentSourceIndex({ mode: 'direct_request', texts: ['Así es','oki'] })).toBe(0);
  });
  it('uses a short request lifetime independent from provider acceptance timeout', () => {
    const now = Date.now();
    expect(immediateCallRequestIsCurrent(new Date(now), now)).toBe(true);
    expect(immediateCallRequestIsCurrent(new Date(now - IMMEDIATE_CALL_REQUEST_LIFETIME_MS - 1), now)).toBe(false);
    expect(immediateCallRequestIsCurrent(new Date(now + 1), now)).toBe(false);
    expect(immediateCallRequestIsCurrent('invalid', now)).toBe(false);
  });
});
