export const VOICE_PROMOTION_INVALID = 'PROMOTIONAL_COURSE_INVALID';

export interface VoicePromotionCatalogEntryV4 {
  readonly id: string;
  readonly code: string;
  readonly status: string;
  readonly offeringType: string;
}

export function validateVoicePromotionalCourseCodesV4(
  paidCourseCode: string,
  requestedCodes: readonly string[],
  catalog: readonly VoicePromotionCatalogEntryV4[],
): ReadonlyArray<{ readonly id: string; readonly code: string }> {
  if (requestedCodes.length > 3 || new Set(requestedCodes).size !== requestedCodes.length) {
    throw new Error(VOICE_PROMOTION_INVALID);
  }
  const byCode = new Map(catalog.map((entry) => [entry.code, entry]));
  const selected = requestedCodes.map((code) => byCode.get(code));
  if (selected.some((entry) => !entry
    || entry.code === paidCourseCode
    || entry.status !== 'active'
    || entry.offeringType !== 'course')) {
    throw new Error(VOICE_PROMOTION_INVALID);
  }
  return selected.map((entry) => ({ id: entry!.id, code: entry!.code }));
}
