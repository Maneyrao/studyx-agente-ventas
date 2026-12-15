/**
 * Read-time projection for text that reaches an LLM or an external embedding provider.
 *
 * The exact message delivered to the student (and stored in `messages`) is unchanged; only the copy handed to a model
 * loses the shared initial Central password. Reads the env at call time and never logs it.
 */
export const MODEL_SECRET_PLACEHOLDER = '[REDACTED]';
const MIN_SECRET_LENGTH = 6;

function modelSecrets(): string[] {
  const password = process.env.CENTRAL_CARGA_INITIAL_PASSWORD;
  return password ? [password] : [];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * Fails closed: every configured secret is redacted. A long one anywhere it appears; a short one (which could also be a
 * slice of a price or a phone number) only as a standalone token, so it is still never handed to a model as a password.
 */
export function redactModelSecrets<T extends string | null | undefined>(text: T): T {
  if (typeof text !== 'string') return text;
  let out: string = text;
  for (const secret of modelSecrets()) {
    out = secret.length >= MIN_SECRET_LENGTH
      ? out.split(secret).join(MODEL_SECRET_PLACEHOLDER)
      : out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(secret)}(?![\\p{L}\\p{N}])`, 'gu'), MODEL_SECRET_PLACEHOLDER);
  }
  return out as T;
}
