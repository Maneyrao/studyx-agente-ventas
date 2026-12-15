/**
 * Zelle manual payments (owner 2026-12-15). One-time USD 360 only, to a fixed
 * recipient. The instruction text is fixed backend copy, never model-authored.
 * The 360 is also hard-coded in the payments_zelle_shape CHECK: changing the
 * price requires a migration (see 20261216090001_zelle_manual_payments.sql).
 */
export const ZELLE_RECIPIENT_EMAIL = 'info@studyxacademia.com';
export const ZELLE_AMOUNT_USD = 360;
export const ZELLE_TOKEN_TTL_HOURS = 72;
export const ZELLE_MAX_NOTIFY_ATTEMPTS = 8;

type Env = Readonly<Record<string, string | undefined>>;

const present = (value: string | undefined): boolean => Boolean(value?.trim());

export function zelleEmailChannelConfigured(env: Env = process.env): boolean {
  return present(env.RESEND_API_KEY) && present(env.ZELLE_NOTIFY_EMAIL) && present(env.ZELLE_NOTIFY_FROM);
}

export function zelleTelegramChannelConfigured(env: Env = process.env): boolean {
  return present(env.OPS_ALERT_TELEGRAM_BOT_TOKEN) && present(env.OPS_ALERT_TELEGRAM_CHAT_ID);
}

/**
 * Effective capability: the flag AND a notification channel AND the
 * confirmation secret. Without a channel nobody would ever learn a payment is
 * waiting, so the capability turns itself off instead of taking money blind.
 */
export function isZelleEnabled(env: Env = process.env): boolean {
  return env.STUDYX_ZELLE_ENABLED === 'true'
    && present(env.ZELLE_CONFIRM_SECRET)
    && (zelleEmailChannelConfigured(env) || zelleTelegramChannelConfigured(env));
}

export function zelleInstructionsText(): string {
  return [
    `Para pagar por Zelle, transferí USD ${ZELLE_AMOUNT_USD} (pago único) a ${ZELLE_RECIPIENT_EMAIL}.`,
    'En el concepto poné tu nombre completo, así podemos identificar tu pago.',
    'Cuando lo envíes, avisame por este chat.',
    'El acceso se activa cuando Studyx verifica el ingreso en el banco.',
  ].join('\n');
}

/** Zelle has no URL to read the environment from: it follows PAYMENT_LINK_ENVIRONMENT. */
export function zelleEnvironment(env: Env = process.env): 'test' | 'live' {
  return env.PAYMENT_LINK_ENVIRONMENT === 'live' ? 'live' : 'test';
}
