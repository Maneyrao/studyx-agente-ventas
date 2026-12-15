import { createHash } from 'node:crypto';
/**
 * Guard de aislamiento del evaluador local.
 *
 * `.env.local` de este repositorio apunta a la Supabase de producción. Un
 * evaluador que corre 20 conversaciones sintéticas contra esa base escribe
 * contactos, conversaciones y mensajes inventados sobre datos reales, y no
 * hay forma de distinguirlos después.
 *
 * Este guard no confía en que quien corre la evaluación se acuerde. Mira la
 * forma del entorno y aborta: base fuera de loopback, puerto que no sea de
 * los desechables, o cualquier credencial que habilite un efecto externo.
 *
 * Ningún mensaje de error incluye el valor de una variable. Sólo su nombre.
 */

export class EvaluationIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationIsolationError';
  }
}

/**
 * Puertos de los clusters desechables (`scripts/pg-native-up.sh`).
 *
 * 5432 y 54322 quedan fuera a propósito: son el PostgreSQL del sistema y el
 * de Supabase local, y los dos pueden tener datos que a alguien le importan.
 */
const DISPOSABLE_PORTS_V1 = new Set([55432, 55433, 55434, 55435]);

const LOOPBACK_HOSTS_V1 = new Set(['127.0.0.1', 'localhost', '::1']);

const SYNTHETIC_PAYMENT_HOST_SUFFIXES_V1 = ['example.invalid', 'example.test'] as const;
const PAYMENT_LINK_VARIABLES_V1 = [
  'PAYMENT_LINK_12M',
  'PAYMENT_LINK_6M',
  'PAYMENT_LINK_CONTADO',
] as const;

/**
 * Credenciales cuya sola presencia habilita un efecto sobre un tercero.
 *
 * La lista es de habilitación, no de sospecha: si una de estas está cargada,
 * algún camino del código puede llamar afuera. La evaluación no necesita
 * ninguna, así que la respuesta correcta es abortar y no confiar en que ese
 * camino no se recorra.
 */
export const EXTERNAL_EFFECT_CREDENTIALS_V1 = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_AGENT_B_BOT_TOKEN',
  'TELEGRAM_AGENT_A_BOT_TOKEN',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'RETELL_API_KEY',
  'GOOGLE_SHEETS_PRIVATE_KEY',
  'GOOGLE_SHEETS_SPREADSHEET_ID',
  'WHATSAPP_CLOUD_ACCESS_TOKEN', 'WHATSAPP_CLOUD_APP_SECRET', 'WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN',
  'META_ACCESS_TOKEN', 'META_APP_SECRET', 'XENDRA_ORCHESTRATOR_SECRET', 'XENDRA_CALL_URL', 'RETELL_TOOLS_SECRET',
  'RESEND_API_KEY', 'CENTRAL_CARGA_SIGNING_SECRET', 'STRIPE_SANDBOX_SECRET_KEY', 'STRIPE_SANDBOX_WEBHOOK_SECRET',
  'OPS_ALERT_TELEGRAM_BOT_TOKEN', 'CENTRAL_CARGA_INITIAL_PASSWORD',
  'XENDRA_API_KEY', 'XENDRA_API_TOKEN', 'CENTRAL_CARGA_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY',
  'ZELLE_CONFIRM_SECRET', 'ZELLE_NOTIFY_TELEGRAM_BOT_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY',
] as const;

function present(environment: Readonly<Record<string, string | undefined>>, name: string): boolean {
  return (environment[name] ?? '').trim().length > 0;
}

function parseUrlWithoutValue(name: string, raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new EvaluationIsolationError(`EVAL_ISOLATION: ${name} no es una URL válida`);
  }
}

function assertEvalApiBaseUrl(raw: string): void {
  const parsed = parseUrlWithoutValue('STUDYX_EVAL_API_BASE_URL', raw);
  const port = Number(parsed.port);
  if (
    parsed.protocol !== 'http:'
    || !LOOPBACK_HOSTS_V1.has(parsed.hostname.replace(/^\[|\]$/gu, ''))
    || parsed.pathname !== '/'
    || parsed.search.length > 0
    || parsed.hash.length > 0
    || !Number.isInteger(port)
    || port < 3200
    || port > 3299
  ) {
    throw new EvaluationIsolationError(
      'EVAL_ISOLATION: STUDYX_EVAL_API_BASE_URL debe ser HTTP loopback en un puerto 3200–3299 dedicado.',
    );
  }
}

function assertSyntheticPaymentLink(name: string, raw: string): void {
  const parsed = parseUrlWithoutValue(name, raw);
  const hostAllowed = SYNTHETIC_PAYMENT_HOST_SUFFIXES_V1.some(
    (suffix) => parsed.hostname === suffix || parsed.hostname.endsWith(`.${suffix}`),
  );
  if (parsed.protocol !== 'https:' || !hostAllowed || parsed.username || parsed.password) {
    throw new EvaluationIsolationError(
      `EVAL_ISOLATION: ${name} debe ser HTTPS y apuntar a un dominio sintético example.invalid/example.test.`,
    );
  }
}

export function assertIsolatedEvaluationEnvironmentV1(
  environment: Readonly<Record<string, string | undefined>>,
): void {
  const raw = (environment.DATABASE_URL ?? '').trim();
  if (raw.length === 0) {
    throw new EvaluationIsolationError('EVAL_ISOLATION: falta DATABASE_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    // El valor no entra en el mensaje: puede traer usuario y contraseña.
    throw new EvaluationIsolationError('EVAL_ISOLATION: DATABASE_URL no es una URL válida');
  }

  const host = parsed.hostname.replace(/^\[|\]$/gu, '');
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || parsed.search || parsed.hash
    || !LOOPBACK_HOSTS_V1.has(host)) {
    throw new EvaluationIsolationError(
      'EVAL_ISOLATION: DATABASE_URL no es loopback. '
      + 'La evaluación sólo corre contra un cluster desechable local.',
    );
  }

  const port = Number(parsed.port);
  if (!DISPOSABLE_PORTS_V1.has(port)) {
    throw new EvaluationIsolationError(
      `EVAL_ISOLATION: puerto ${parsed.port || '(vacío)'} no es un cluster desechable. `
      + `Aprobados: ${[...DISPOSABLE_PORTS_V1].join(', ')} (scripts/pg-native-up.sh).`,
    );
  }

  const habilitadas = EXTERNAL_EFFECT_CREDENTIALS_V1.filter((name) => present(environment, name));
  if (habilitadas.length > 0) {
    throw new EvaluationIsolationError(
      `EVAL_ISOLATION: hay credenciales de efecto externo cargadas: ${habilitadas.join(', ')}. `
      + 'La evaluación no las necesita y su presencia habilita llamadas a terceros.',
    );
  }

  if (!present(environment, 'DEEPSEEK_API_KEY')) {
    throw new EvaluationIsolationError(
      'EVAL_ISOLATION: falta DEEPSEEK_API_KEY. Sin ella el runner cae a otro proveedor '
      + 'y los números describirían un modelo distinto del que se está evaluando.',
    );
  }

  const brainEnabled = environment.AGENT_A_BRAIN_V1_ENABLED?.trim().toLowerCase() === 'true';
  const brainShadow = environment.AGENT_A_BRAIN_V1_SHADOW?.trim().toLowerCase() === 'true';
  if (!brainEnabled || brainShadow) {
    throw new EvaluationIsolationError(
      'EVAL_ISOLATION: AGENT_A_BRAIN_V1_ENABLED debe estar activo y '
      + 'AGENT_A_BRAIN_V1_SHADOW inactivo. La evaluación no puede medir la ruta legacy.',
    );
  }

  const apiBaseUrl = (environment.STUDYX_EVAL_API_BASE_URL ?? '').trim();
  if (!apiBaseUrl) {
    throw new EvaluationIsolationError('EVAL_ISOLATION: falta STUDYX_EVAL_API_BASE_URL');
  }
  assertEvalApiBaseUrl(apiBaseUrl);

  for (const name of PAYMENT_LINK_VARIABLES_V1) {
    const rawPaymentLink = (environment[name] ?? '').trim();
    if (!rawPaymentLink) {
      throw new EvaluationIsolationError(`EVAL_ISOLATION: falta ${name}`);
    }
    assertSyntheticPaymentLink(name, rawPaymentLink);
  }
}

function objectValue(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null;
}

/** Proves that the process answering the evaluator is this checkout and is ready. */
export function assertEvaluationApiIdentityV1(input: {
  expectedCommit: string;
  health: unknown;
  readiness: unknown;
}): void {
  if (!/^[a-f0-9]{40}$/u.test(input.expectedCommit)) {
    throw new EvaluationIsolationError('EVAL_API_IDENTITY: commit esperado inválido');
  }
  const health = objectValue(input.health);
  if (health?.status !== 'ok' || health.commit !== input.expectedCommit) {
    throw new EvaluationIsolationError('EVAL_API_IDENTITY: /api/health no corresponde al commit esperado');
  }
  const readiness = objectValue(input.readiness);
  if (readiness?.status !== 'ready' || readiness.ready !== true) {
    throw new EvaluationIsolationError('EVAL_API_IDENTITY: /api/ready no está listo');
  }
}

/** Live calls require both deliberate opt-in and a process-wide small budget. */
export function assertExternalModelPolicyV1(input: { enabled?: boolean; source?: string; maxCalls?: number }): void {
  if (input.enabled !== true) throw new EvaluationIsolationError('REPLAY_EXTERNAL_MODEL_DISABLED');
  if (input.source !== 'synthetic') throw new EvaluationIsolationError('REPLAY_PRIVACY_REVIEW_REQUIRED');
  if (!Number.isInteger(input.maxCalls) || input.maxCalls! < 1 || input.maxCalls! > 16)
    throw new EvaluationIsolationError('REPLAY_MODEL_BUDGET_REQUIRED_1_TO_16');
}

export class EvaluationModelBudgetV1 {
  used = 0;
  constructor(readonly maxCalls: number) {
    assertExternalModelPolicyV1({ enabled: true, source: 'synthetic', maxCalls });
  }
  consume(): void {
    if (this.used >= this.maxCalls) throw new EvaluationIsolationError('REPLAY_MODEL_BUDGET_EXHAUSTED');
    this.used++;
  }
}

// Exact contents of the two committed synthetic conversations, not a caller's label.
const SYNTHETIC_CONVERSATION_DIGESTS = new Set([
  'f61169c471003d1238eda02f5518835b2541da39c08e2cfbfa656d098bc8f468',
  'a8d537593d9d8769f425e3ff82f6180c9743d6123cb235ab3f9381e7b5b8a945',
]);
export function assertCommittedSyntheticConversationsV1(conversations: readonly unknown[]): void {
  if (!conversations.length || conversations.some(value => !SYNTHETIC_CONVERSATION_DIGESTS.has(
    createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  ))) throw new EvaluationIsolationError('REPLAY_FIXTURE_NOT_COMMITTED_SYNTHETIC');
}
