export const CALL_DESTINATION_E164_PATTERN = /^\+[1-9]\d{7,14}$/u;

/**
 * A one-call destination selected by Agent A from an explicit customer
 * message. It is evidence for the call effect, not a contact-profile update.
 */
export interface CallDestinationV1 {
  readonly phone_e164: string;
  readonly source_message_id: string;
  readonly source_quote: string;
}

/**
 * Extract complete international phone tokens without accepting a requested
 * number as a prefix of a longer, separator-formatted number.
 */
export function completeInternationalPhonesV1(text: string): string[] {
  return [...text.matchAll(/\+[1-9][\d\s().-]*/gu)]
    .map((match) => `+${match[0].replace(/\D/gu, '')}`)
    .filter((phone) => CALL_DESTINATION_E164_PATTERN.test(phone));
}

export function callDestinationQuoteContainsPhoneV1(
  quote: string,
  phoneE164: string,
): boolean {
  const requested = `+${phoneE164.replace(/\D/gu, '')}`;
  return completeInternationalPhonesV1(quote).includes(requested);
}

export function containsCompleteInternationalPhoneV1(text: string): boolean {
  return completeInternationalPhonesV1(text).length > 0;
}

type PhoneProfileUpdateV1 = {
  readonly field: string;
  readonly value: string | null;
  readonly source_message_id: string;
  readonly source_quote: string;
};

function samePhoneDigitsV1(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === 'string'
    && typeof right === 'string'
    && left.replace(/\D/gu, '') === right.replace(/\D/gu, '');
}

/**
 * A destination chosen only for one PSTN call is never a correction of the
 * durable contact profile. This strips only the exact duplicate mutation;
 * unrelated phone corrections remain untouched.
 */
export function excludeCallDestinationFromProfileV1<T extends PhoneProfileUpdateV1>(input: {
  readonly destination?: CallDestinationV1;
  readonly updates: readonly T[];
  readonly confirmedPhone?: string | null;
}): { updates: T[]; confirmedPhone: string | null } {
  const destination = input.destination;
  if (!destination) {
    return { updates: [...input.updates], confirmedPhone: input.confirmedPhone ?? null };
  }
  return {
    updates: input.updates.filter((update) => !(
      update.field === 'telefono'
      && update.source_message_id === destination.source_message_id
      && samePhoneDigitsV1(update.value, destination.phone_e164)
    )),
    confirmedPhone: samePhoneDigitsV1(input.confirmedPhone, destination.phone_e164)
      ? null
      : input.confirmedPhone ?? null,
  };
}
