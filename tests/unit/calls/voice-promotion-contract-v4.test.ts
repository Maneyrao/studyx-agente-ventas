import { describe, expect, it } from 'vitest';
import { validateVoicePromotionalCourseCodesV4 } from '@/features/calls/domain/voice-promotion-contract-v4';

const catalog = [
  { id: 'paid', code: 'real_estate', status: 'active', offeringType: 'course' },
  { id: 'bonus-1', code: 'fotografia', status: 'active', offeringType: 'course' },
  { id: 'bonus-2', code: 'marketing', status: 'active', offeringType: 'course' },
  { id: 'bonus-3', code: 'ventas', status: 'active', offeringType: 'course' },
  { id: 'inactive', code: 'curso_inactivo', status: 'inactive', offeringType: 'course' },
  { id: 'service', code: 'asesoria', status: 'active', offeringType: 'service' },
] as const;

describe('voice promotion contract v4 validation', () => {
  it('accepts zero through three exact active course codes', () => {
    expect(validateVoicePromotionalCourseCodesV4('real_estate', [], catalog)).toEqual([]);
    expect(validateVoicePromotionalCourseCodesV4(
      'real_estate', ['fotografia', 'marketing', 'ventas'], catalog,
    )).toEqual([
      { id: 'bonus-1', code: 'fotografia' },
      { id: 'bonus-2', code: 'marketing' },
      { id: 'bonus-3', code: 'ventas' },
    ]);
  });

  it.each([
    ['more than three', ['fotografia', 'marketing', 'ventas', 'otro']],
    ['unknown', ['otro']],
    ['inactive', ['curso_inactivo']],
    ['not a course', ['asesoria']],
    ['same as paid', ['real_estate']],
    ['duplicate', ['fotografia', 'fotografia']],
  ])('rejects %s without a partial package', (_label, codes) => {
    expect(() => validateVoicePromotionalCourseCodesV4('real_estate', codes, catalog))
      .toThrow('PROMOTIONAL_COURSE_INVALID');
  });
});
