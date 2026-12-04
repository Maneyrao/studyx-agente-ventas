import { describe, expect, it } from 'vitest';
import {
  callDestinationQuoteContainsPhoneV1,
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
