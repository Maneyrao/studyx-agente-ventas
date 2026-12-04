import { classifyDeterministicSalesSignal } from '@/features/orchestration/domain/sales-signal';

export const CALL_APPOINTMENT_GRACE_MINUTES = 15;
/** Leave time for the minute scheduler and outbound send before the free-form window shuts. */
export const CALL_APPOINTMENT_WHATSAPP_BUFFER_MINUTES = 2;
export const APPOINTMENT_TEMPLATE_TEXT =
  'Hola, habíamos quedado en retomar a esta hora. Podés atender una llamada ahora? Si preferís, seguimos por chat.';

export function callAppointmentsEnabled(environment = process.env): boolean {
  return environment.STUDYX_CALL_APPOINTMENTS_ENABLED === 'true';
}

/** The original invitation is never consent. Only the latest live reply can be. */
export function isLiveAppointmentAcceptance(texts: readonly string[]): boolean {
  const latest = texts.at(-1);
  if (!latest || texts.some(text => classifyDeterministicSalesSignal(text).type === 'opt_out')) return false;
  const signal = classifyDeterministicSalesSignal(latest, { pendingCallReply: true });
  if (signal.type === 'call_acceptance') return true;
  // The general sales classifier also sees "llamame mañana" as an intent to
  // talk. An appointment's last reply is an authorization to dial *now* only.
  return signal.type === 'direct_call_request' && /^(?:(?:s[ií]+|dale)[,\s]+)?(?:ll[aá]mame|ll[aá]menme|por llamada|me llam[aá]s|me puedes llamar)(?:\s+(?:ahora|ya|ahora mismo|en este momento))?[\s.!?]*$/iu.test(latest.trim());
}

export function appointmentTemplateConfig(environment = process.env) {
  const name = environment.STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME?.trim();
  const language = environment.STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE?.trim();
  const botPhoneNumberId = environment.STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID?.trim();
  return name && /^[a-z0-9_]+$/u.test(name) && language && /^[a-z]{2}(?:_[A-Z]{2})?$/u.test(language)
    && botPhoneNumberId && /^\d+$/u.test(botPhoneNumberId) ? { name, language, botPhoneNumberId } : null;
}

export function appointmentReminderKey(id: string, revision: number): string {
  return `call-appointment:${id}:${revision}`;
}
