// Start with a fresh environment so a developer's live Botpress, Stripe, voice,
// database and hosting credentials cannot leak into the trial process.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { parseEnv } from 'node:util';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const names = [
  'WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID',
  'WHATSAPP_CLOUD_PHONE_NUMBER_ID',
  'WHATSAPP_CLOUD_APP_SECRET',
  'WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN',
  'WHATSAPP_CLOUD_ACCESS_TOKEN',
  'WHATSAPP_CLOUD_GRAPH_API_VERSION',
  'DEEPSEEK_API_KEY',
  'STUDYX_META_TEST_RECIPIENTS',
  'STUDYX_WHATSAPP_PREVIEW_DATABASE_URL',
  'STUDYX_META_TEST_PORT',
];
const arg = process.argv.slice(2);
if (arg.length > 1 || (arg.length === 1 && arg[0] !== '--check'))
  throw new Error('Use npm run whatsapp:meta-test [-- --check]');
let file;
try {
  file = parseEnv(readFileSync(new URL('../.env.meta-test.local', import.meta.url), 'utf8'));
} catch {
  console.error(
    'Falta .env.meta-test.local. Copiá .env.meta-test.example y completá los datos del número de prueba.',
  );
  process.exit(1);
}
const config = Object.fromEntries(names.filter((k) => file[k]?.trim()).map((k) => [k, file[k].trim()]));
if (!config.STUDYX_WHATSAPP_PREVIEW_DATABASE_URL) {
  try {
    config.STUDYX_WHATSAPP_PREVIEW_DATABASE_URL = readFileSync(
      new URL('../.local-evidence/meta-test-pg/database-url', import.meta.url),
      'utf8',
    ).trim();
  } catch {
    throw new Error('Primero ejecutá npm run whatsapp:meta-test:db');
  }
}
for (const name of names.filter((k) => k !== 'STUDYX_META_TEST_PORT'))
  if (!config[name]) throw new Error('META_TEST_MISSING_' + name);
const secret = (label) =>
  createHmac('sha256', config.WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN)
    .update('meta-test-local/' + label)
    .digest('hex');
const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/serve-meta-test.ts', ...arg], {
  cwd: root,
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TZ: 'UTC',
    TSX_TSCONFIG_PATH: root + 'tsconfig.whatsapp-preview.json',
    ...config,
    DATABASE_URL: config.STUDYX_WHATSAPP_PREVIEW_DATABASE_URL,
    BUSINESS_WORKSPACE_SLUG: 'studyx-meta-test',
    STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true',
    AGENT_A_BRAIN_V1_ENABLED: 'true',
    AGENT_A_BRAIN_V1_SHADOW: 'false',
    AGENT_A_PLANNERLESS_V2: 'true',
    AGENT_A_ADVISOR_NAME: 'Emma',
    DB_POOL_MAX: '4',
    ORCHESTRATOR_KEY_ID: 'meta-test-local',
    ORCHESTRATOR_API_KEY: secret('orchestrator'),
    STUDYX_SIGNING_SECRET: secret('signing'),
    CRON_SECRET: secret('cron'),
    PAYMENT_LINK_12M: 'https://example.invalid/no-checkout',
    PAYMENT_LINK_6M: 'https://example.invalid/no-checkout',
    PAYMENT_LINK_CONTADO: 'https://example.invalid/no-checkout',
  },
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('error', () => {
  process.exitCode = 1;
});
child.on('exit', (code, sig) => {
  process.exitCode = code ?? (sig ? 1 : 0);
});
