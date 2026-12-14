import { describe, expect, it } from 'vitest';
import {
  isAvailabilityAffirmative,
  matchesCurrentAvailabilityEvidence,
} from '@/shared/conversation/call-availability';

const id = '10000000-0000-4000-8000-000000000001';
const evidence = (text: string) => matchesCurrentAvailabilityEvidence(
  [{ id, text }], { source_message_id: id, source_quote: text },
);

describe('everyday affirmatives as availability evidence (only under interpret_availability)', () => {
  it.each([
    'ok', 'oki', 'okay', 'Okey', 'perfecto', 'Perfecto!', 'dale', 'daleee', 'sisi', 'sisi!', 'sí puedo',
    'si puedo', 'ya te dije q si', 'ya te dije que sí', 'claro', 'Dale!!', 'perfectoo', 'dake', 'clato',
  ])('accepts %s', (text) => {
    expect(isAvailabilityAffirmative(text)).toBe(true);
    expect(evidence(text)).toBe(true);
  });

  it.each(['gracias', 'muchas gracias', 'entendido'])('keeps the bare acknowledgement %s as non-evidence', (text) => {
    expect(isAvailabilityAffirmative(text)).toBe(false);
    expect(evidence(text)).toBe(false);
  });

  it.each(['no', 'ahora no', 'dale pero ahora no', 'no puedo atender', 'ok no me llames'])('declines never count: %s', (text) => {
    expect(evidence(text)).toBe(false);
  });

  it.each(['caro', 'oka y cuánto sale', '', 'hola'])('is not an affirmative: %s', (text) => {
    expect(isAvailabilityAffirmative(text)).toBe(false);
  });

  it('still requires the quote to match the current message exactly', () => {
    expect(matchesCurrentAvailabilityEvidence([{ id, text: 'oki' }], { source_message_id: id, source_quote: 'dale' })).toBe(false);
  });

  it('a decline anywhere in the batch cancels the affirmative', () => {
    expect(matchesCurrentAvailabilityEvidence(
      [{ id, text: 'oki' }, { id: 'b', text: 'no me llames' }], { source_message_id: id, source_quote: 'oki' },
    )).toBe(false);
  });
});
