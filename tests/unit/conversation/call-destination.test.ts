import { describe, expect, it } from 'vitest';
import {
  callDestinationQuoteContainsPhoneV1,
  callDestinationWithinVerifiedCountryV1,
  countryCallingCodeV1,
  completeInternationalPhonesV1,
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

describe('national-format destinations resolved with the verified sender country', () => {
  const ar = '+5491168004498';
  const us = '+13473566170';

  it.each([
    ['llamame al 11 5555 1234', '+5491155551234'],
    ['llamame al 1155551234', '+5491155551234'],
    ['mi otro número es 011 5555-1234', '+5491155551234'],
    ['(11) 5555.1234', '+5491155551234'],
  ])('Argentina sender: %s', (text, expected) => {
    expect(completeInternationalPhonesV1(text, ar)).toEqual([expected]);
    expect(callDestinationQuoteContainsPhoneV1(text, expected, ar)).toBe(true);
    expect(callDestinationWithinVerifiedCountryV1(expected, ar)).toBe(true);
    expect(containsCompleteInternationalPhoneV1(text, ar)).toBe(true);
  });

  it.each([
    ['call me at 786 916 4375', '+17869164375'],
    ['call me at (786) 916-4375', '+17869164375'],
    ['7869164375', '+17869164375'],
    ['1 786 916 4375', '+17869164375'],
  ])('US sender: %s', (text, expected) => {
    expect(completeInternationalPhonesV1(text, us)).toEqual([expected]);
    expect(callDestinationQuoteContainsPhoneV1(text, expected, us)).toBe(true);
    expect(callDestinationWithinVerifiedCountryV1(expected, us)).toBe(true);
  });

  it('keeps the NANP anti-fraud guard for a national-format number', () => {
    const [jamaica] = completeInternationalPhonesV1('llamame al 876 555 1234', us);
    expect(jamaica).toBe('+18765551234');
    expect(callDestinationWithinVerifiedCountryV1(jamaica!, us)).toBe(false);
  });

  it('never offers a foreign-country number: an explicit + is judged by the same-country rule', () => {
    expect(completeInternationalPhonesV1('llamame al +52 55 1234 5678', ar)).toEqual(['+525512345678']);
    expect(callDestinationWithinVerifiedCountryV1('+525512345678', ar)).toBe(false);
    expect(callDestinationWithinVerifiedCountryV1('+14155550123', ar)).toBe(false);
  });

  it('does not read fragments, long digit runs, or national numbers without a known sender country', () => {
    expect(completeInternationalPhonesV1('llamame al 2533-4541', ar)).toEqual([]);
    expect(completeInternationalPhonesV1('11 5555 1234 5678', ar)).toEqual([]);
    expect(completeInternationalPhonesV1('llamame al 11 5555 1234')).toEqual([]);
    expect(completeInternationalPhonesV1('llamame al 11 5555 1234', '+34600123456')).toEqual([]);
    expect(completeInternationalPhonesV1('son 1500 pesos', ar)).toEqual([]);
  });

  it('does not double count an international number as a national one', () => {
    expect(completeInternationalPhonesV1('llamame al +54 9 11 2533-4541', ar)).toEqual(['+5491125334541']);
  });
});

describe('national-format false positives are never phone numbers', () => {
  const ar = '+5491168004498';
  const us = '+13473566170';

  it.each([
    'entre 50.000-60.000',
    'sale entre 50.000-60.000 pesos',
    'pedido 1234567890',
    'mi pedido es el 1155551234',
    'orden 1155551234',
    'order 5125551234',
    'dni 30.123.456 15',
    'dni 1155551234',
    'cuit 2012345678',
    'factura 1155551234',
    'ticket 1155551234',
    'código 1155551234',
    '2026-12-14 15:30',
    '15 5555-1234',
    '0800 333 1234',
    '0810 333 1234',
    '0800-333-1234',
    '11  5555  1234',
    '11 - 5555 - 1234',
  ])('Argentina sender: %s', (text) => {
    expect(completeInternationalPhonesV1(text, ar)).toEqual([]);
  });

  it.each([
    '2026-12-14 15:30',
    'order 5125551234',
    'entre 50.000-60.000',
    '800 555 1234',
    '(800) 555-1234',
    '833 555 1234',
    '844 555 1234',
    '855 555 1234',
    '866 555 1234',
    '877 555 1234',
    '888 555 1234',
    '900 555 1234',
    '512  555  1234',
  ])('US sender: %s', (text) => {
    expect(completeInternationalPhonesV1(text, us)).toEqual([]);
  });

  it('rejects toll-free and premium NANP numbers as destinations even with an explicit +', () => {
    for (const area of ['800', '833', '844', '855', '866', '877', '888', '900']) {
      expect(callDestinationWithinVerifiedCountryV1(`+1${area}5551234`, us)).toBe(false);
    }
  });

  it.each([
    ['11 5555 1234', '+5491155551234'],
    ['1155551234', '+5491155551234'],
    ['11-5555-1234', '+5491155551234'],
    ['llamame al 011 5555-1234', '+5491155551234'],
    ['(11) 5555.1234', '+5491155551234'],
    ['mi dni es 30.123.456 y llamame al 11 5555 1234', '+5491155551234'],
  ])('keeps Argentina %s', (text, expected) => {
    expect(completeInternationalPhonesV1(text, ar)).toEqual([expected]);
  });

  it.each([
    ['512 555 1234', '+15125551234'],
    ['(512) 555-1234', '+15125551234'],
    ['512.555.1234', '+15125551234'],
    ['5125551234', '+15125551234'],
  ])('keeps US %s', (text, expected) => {
    expect(completeInternationalPhonesV1(text, us)).toEqual([expected]);
  });
});

