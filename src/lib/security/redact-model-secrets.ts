/**
 * Read-time projection for text that reaches an LLM or an external embedding provider.
 *
 * The exact message delivered to the student (and stored in `messages`) is unchanged; only the copy handed to a model
 * loses the shared initial Central password. Reads the env at call time and never logs it.
 */
export const MODEL_SECRET_PLACEHOLDER = '[REDACTED]';

function modelSecrets(): string[] {
  const password = process.env.CENTRAL_CARGA_INITIAL_PASSWORD;
  return password ? [password] : [];
}

export function redactModelSecrets<T extends string | null | undefined>(text: T): T {
  if (typeof text !== 'string') return text;
  let out: string = text;
  for (const secret of modelSecrets()) out = out.split(secret).join(MODEL_SECRET_PLACEHOLDER);
  return out as T;
}
