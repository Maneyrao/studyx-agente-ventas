import { describe, expect, it } from 'vitest';
import {
  callDestinationQuoteContainsPhoneV1,
  callDestinationWithinVerifiedCountryV1,
  countryCallingCodeV1,
  containsCompleteInternationalPhoneV1,
  excludeCallDestinationFromProfileV1,
} from '@/shared/conversation/call-destination';

const destination = {
  phone_e164: '+5491125334541',
  source_message_id: '10000000-0000-4000-8000-000000000001',
  source_quote: 'llamame al +54 9 11 2533-4541',
} as const;

describe('one-call destination boundary', () => {
  it('binds the destination to the phone digits in the exact customer quote', () => {
    expect(callDestinationQuoteContainsPhoneV1(destination.source_quote, destination.phone_e164)).toBe(true);
    expect(callDestinationQuoteContainsPhoneV1(destination.source_quote, '+5491125331554')).toBe(false);
    expect(callDestinationQuoteContainsPhoneV1(
      'llamame al +54 9 11 2533-45410',
      destination.phone_e164,
    )).toBe(false);
    expect(callDestinationQuoteContainsPhoneV1(
      'llamame al +54 9 11 2533-4541-0',
      destination.phone_e164,
    )).toBe(false);
  });

  it('recognizes complete Argentina and United States numbers, not local fragments', () => {
    expect(containsCompleteInternationalPhoneV1('llamame al +54 9 11 2533-4541')).toBe(true);
    expect(containsCompleteInternationalPhoneV1('call me at +1 (786) 916-4375')).toBe(true);
    expect(containsCompleteInternationalPhoneV1('llamame al 2533-4541')).toBe(false);
  });

  it('removes only the duplicate durable profile mutation for that call destination', () => {
    const unrelated = {
      field: 'correo', operation: 'set', value: 'aurora@example.test',
      source_message_id: destination.source_message_id, source_quote: 'aurora@example.test',
    } as const;
    const duplicatedPhone = {
      field: 'telefono', operation: 'set', value: '+54 9 11 2533 4541',
      source_message_id: destination.source_message_id, source_quote: '+54 9 11 2533 4541',
    } as const;

    expect(excludeCallDestinationFromProfileV1({
      destination,
      updates: [unrelated, duplicatedPhone],
      confirmedPhone: '+54 9 11 2533 4541',
    })).toEqual({ updates: [unrelated], confirmedPhone: null });
  });

  it('preserves an independent contact correction', () => {
    const correction = {
      field: 'telefono', operation: 'set', value: '+5491125339999',
      source_message_id: '10000000-0000-4000-8000-000000000002',
      source_quote: 'mi número nuevo es +54 9 11 2533-9999',
    } as const;
    expect(excludeCallDestinationFromProfileV1({
      destination,
      updates: [correction],
      confirmedPhone: '+5491125339999',
    })).toEqual({ updates: [correction], confirmedPhone: '+5491125339999' });
  });
});

describe('one-call destination country guard', () => {
  it('derives E.164 country calling codes of one, two and three digits', () => {
    expect(countryCallingCodeV1('+12125550123')).toBe('1');
    expect(countryCallingCodeV1('+5491125334541')).toBe('54');
    expect(countryCallingCodeV1('+59899123456')).toBe('598');
    expect(countryCallingCodeV1('+88216123456')).toBe('882');
  });

  it('accepts another number in the same country as the verified phone', () => {
    expect(callDestinationWithinVerifiedCountryV1('+5491125334541', '+5491133330000')).toBe(true);
    expect(callDestinationWithinVerifiedCountryV1('+541143210000', '+5491133330000')).toBe(true);
    expect(callDestinationWithinVerifiedCountryV1('+13055550123', '+12125550123')).toBe(true);
    expect(callDestinationWithinVerifiedCountryV1('+14165550123', '+12125550123')).toBe(true);
  });

  it('rejects foreign, premium and satellite destinations', () => {
    expect(callDestinationWithinVerifiedCountryV1('+59899123456', '+5491133330000')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+12125550123', '+5491133330000')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+88216123456', '+5491133330000')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+5491125334541', '+12125550123')).toBe(false);
  });

  it('rejects non-domestic NANP ranges unless the verified phone is in that same area', () => {
    expect(callDestinationWithinVerifiedCountryV1('+18765550123', '+12125550123')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+18095550123', '+12125550123')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+12125550123', '+18765550123')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+18765550999', '+18765550123')).toBe(true);
  });

  it('rejects malformed numbers on either side', () => {
    expect(callDestinationWithinVerifiedCountryV1('5491125334541', '+5491133330000')).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+5491125334541', '')).toBe(false);
  });
});
