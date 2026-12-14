export const CALL_DESTINATION_E164_PATTERN = /^\+[1-9]\d{7,14}$/u;

// ITU-T E.164 country codes that are one or two digits long; every other
// assigned code is three digits. Zone 1 (NANP) and 7 are the one-digit codes.
const TWO_DIGIT_COUNTRY_CODES = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44',
  '45', '46', '47', '48', '49', '51', '52', '53', '54', '55', '56', '57', '58',
  '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86', '90', '91',
  '92', '93', '94', '95', '98',
]);

// NANP area codes outside the US and Canada. They share +1 but bill as
// international calls and are the classic toll-fraud ("one ring") ranges.
const NANP_NON_DOMESTIC_AREA_CODES = new Set([
  '242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658',
  '664', '670', '671', '684', '721', '758', '767', '784', '787', '809', '829',
  '849', '868', '869', '876', '939',
]);

export function countryCallingCodeV1(phoneE164: string): string {
  const digits = phoneE164.replace(/\D/gu, '');
  if (digits.startsWith('1') || digits.startsWith('7')) return digits.slice(0, 1);
  if (TWO_DIGIT_COUNTRY_CODES.has(digits.slice(0, 2))) return digits.slice(0, 2);
  return digits.slice(0, 3);
}

/**
 * A customer-supplied one-call destination may only differ from the verified
 * contact phone within the same country (and, inside +1, the same NANP
 * jurisdiction class). This keeps a chat message from steering a paid PSTN
 * call to premium, satellite or foreign ranges.
 */
export function callDestinationWithinVerifiedCountryV1(
  destinationE164: string,
  verifiedE164: string,
): boolean {
  if (!CALL_DESTINATION_E164_PATTERN.test(destinationE164)) return false;
  if (!CALL_DESTINATION_E164_PATTERN.test(verifiedE164)) return false;
  const code = countryCallingCodeV1(destinationE164);
  if (code !== countryCallingCodeV1(verifiedE164)) return false;
  if (code !== '1') return true;
  const destinationArea = destinationE164.slice(2, 5);
  const verifiedArea = verifiedE164.slice(2, 5);
  if (!NANP_NON_DOMESTIC_AREA_CODES.has(destinationArea)) {
    return !NANP_NON_DOMESTIC_AREA_CODES.has(verifiedArea);
  }
  return destinationArea === verifiedArea;
}

/**
 * A one-call destination selected by Agent A from an explicit customer
 * message. It is evidence for the call effect, not a contact-profile update.
 */
export interface CallDestinationV1 {
  readonly phone_e164: string;
  readonly source_message_id: string;
  readonly source_quote: string;
}

function internationalPhonesV1(text: string): string[] {
  return [...text.matchAll(/\+[1-9][\d\s().-]*/gu)]
    .map((match) => `+${match[0].replace(/\D/gu, '')}`)
    .filter((phone) => CALL_DESTINATION_E164_PATTERN.test(phone));
}

/**
 * A national-format number (no "+") is read only against the verified
 * sender's country, and only for Argentina (+54, mobile "9") and NANP (+1).
 * Exactly ten national digits (AR may add a leading trunk "0"; NANP a leading
 * "1"): a fragment or a longer digit run is never a number. The result is a
 * candidate only; the same-country and NANP fraud guard still decide it.
 */
function nationalPhonesV1(text: string, verifiedE164: string): string[] {
  if (!CALL_DESTINATION_E164_PATTERN.test(verifiedE164)) return [];
  const country = countryCallingCodeV1(verifiedE164);
  if (country !== '54' && country !== '1') return [];
  const rest = text.replace(/\+[1-9][\d\s().-]*/gu, ' ; ');
  const phones: string[] = [];
  for (const match of rest.matchAll(/(?<!\d)\d(?:[\d\s().-]*\d)?/gu)) {
    let digits = match[0].replace(/\D/gu, '');
    if (country === '54') {
      if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
      if (/^[1-9]\d{9}$/u.test(digits)) phones.push(`+549${digits}`);
    } else {
      if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
      if (/^[2-9]\d{2}[2-9]\d{6}$/u.test(digits)) phones.push(`+1${digits}`);
    }
  }
  return phones;
}

/**
 * Extract complete phone tokens without accepting a requested number as a
 * prefix of a longer, separator-formatted number. With the verified sender
 * number, national formats of that country are also recognized.
 */
export function completeInternationalPhonesV1(text: string, verifiedE164?: string | null): string[] {
  return [...internationalPhonesV1(text), ...(verifiedE164 ? nationalPhonesV1(text, verifiedE164) : [])];
}

export function callDestinationQuoteContainsPhoneV1(
  quote: string,
  phoneE164: string,
  verifiedE164?: string | null,
): boolean {
  const requested = `+${phoneE164.replace(/\D/gu, '')}`;
  return completeInternationalPhonesV1(quote, verifiedE164).includes(requested);
}

export function containsCompleteInternationalPhoneV1(text: string, verifiedE164?: string | null): boolean {
  return completeInternationalPhonesV1(text, verifiedE164).length > 0;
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
