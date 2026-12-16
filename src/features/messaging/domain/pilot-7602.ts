import { createHash } from 'node:crypto';
import { inspectWhatsAppPilotScope } from './whatsapp-pilot-policy';

type Env = Readonly<Record<string, string | undefined>>;
const project = 'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD';
const waba = '1587924856341647';
const phone = '1313661885166209';
const testerDigest = 'face2198d9d973bdcdc15294ba29d303a3cd4475ef5a63823c60664f0668b8ea';
export const pilotHeartbeat = 'whatsapp-recovery-7602';

export function pilotDeployment(env: Env = process.env): boolean {
  return env.VERCEL_PROJECT_ID === project || env.STUDYX_WHATSAPP_ISOLATED_PILOT === '7602'
    || env.WHATSAPP_CLOUD_PHONE_NUMBER_ID === phone;
}

// This branch is for an isolated Supabase development database. Refuse the shared
// StudyX project, admin credentials, connection-string overrides and other clouds.
function isolatedSupabase(env: Env): boolean {
  const ref = env.STUDYX_PILOT_SUPABASE_REF ?? '';
  if (!/^[a-z0-9]{20}$/.test(ref) || ref === 'eqspozrpzgzvtpowwprg') return false;
  try {
    const db = new URL(env.DATABASE_URL ?? '');
    const direct = db.hostname === 'db.' + ref + '.supabase.co' && db.username === 'orchestrator_role';
    const pool = /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(db.hostname)
      && db.username === 'orchestrator_role.' + ref;
    return (direct || pool) && ['postgres:', 'postgresql:'].includes(db.protocol) && !!db.password
      && db.pathname === '/postgres' && db.port === '6543' && !db.hash && db.search === '?sslmode=verify-full';
  } catch { return false; }
}

// Return setting names only. Intentionally preview the conversation and materials
// before any voice, payment, enrollment, follow-up or projection is enabled.
export function pilotConfigurationErrors(env: Env = process.env): string[] {
  const errors: string[] = [];
  const expected: Record<string,string> = {
    VERCEL_PROJECT_ID: project, STUDYX_WHATSAPP_ISOLATED_PILOT: '7602', BUSINESS_WORKSPACE_SLUG: 'studyx',
    WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: waba, WHATSAPP_CLOUD_PHONE_NUMBER_ID: phone,
    STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true', STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
    STUDYX_LEGACY_ROUTES_OWNER: 'false', STUDYX_WHATSAPP_PUBLIC_ENABLED: 'false',
    PAYMENT_LINK_ENVIRONMENT: 'test', AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_PLANNERLESS_V2: 'true',
    STUDYX_PUBLIC_ASSET_BASE_URL: 'https://studyx-emma-piloto-7602.vercel.app',
  };
  for (const [key,value] of Object.entries(expected)) if (env[key] !== value) errors.push(key);
  if (!isolatedSupabase(env)) errors.push('DATABASE_URL');
  if (!/^[1-9]\d*$/.test(env.STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION ?? '')) errors.push('STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION');
  const { scope } = inspectWhatsAppPilotScope(env);
  if (!scope || !('participantPhoneE164' in scope) || scope.wabaId !== waba || scope.phoneNumberId !== phone
    || createHash('sha256').update(scope.participantPhoneE164).digest('hex') !== testerDigest
    || scope.allowedEffects.length !== 3 || !scope.allowedEffects.every(x => ['turn','message','media'].includes(x)))
    errors.push('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
  const links = ['12M', '6M', 'CONTADO'].map(s => env['PAYMENT_LINK_SANDBOX_' + s] ?? '');
  if (new Set(links).size !== 3 || links.some(link => !/^https:\/\/buy\.stripe\.com\/test_[a-zA-Z0-9]+$/.test(link)))
    errors.push('PAYMENT_LINK_SANDBOX');
  for (const name of ['WHATSAPP_CLOUD_APP_SECRET', 'WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN', 'WHATSAPP_CLOUD_ACCESS_TOKEN',
    'WHATSAPP_CLOUD_GRAPH_API_VERSION','CRON_SECRET','DEEPSEEK_API_KEY','ORCHESTRATOR_API_KEY','ORCHESTRATOR_KEY_ID',
    'STUDYX_SIGNING_SECRET']) if (!env[name]?.trim()) errors.push(name);
  for (const [name,value] of Object.entries(env)) {
    if (!value) continue;
    if (/^(?:VOICE_PROVIDER$|RETELL_|XENDRA_|STRIPE_|PAYMENT_PROVIDER$|PAYMENT_LINK_(?:12M|6M|CONTADO|STRIPE_VERIFICATION)$|GOOGLE_SHEETS_|GOOGLE_APPLICATION_CREDENTIALS$|OPS_ALERT_TELEGRAM_|ZELLE_|STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON$|STUDYX_META_TEST_RECIPIENTS$)/.test(name)
      || (/^(?:CENTRAL_CARGA_|POST_SALE_|STUDYX_LANE_|STUDYX_(?:CHAT_FOLLOWUPS|CALL_APPOINTMENTS|SILENCE_CALL_OFFERS|ZELLE)_ENABLED$|AGENT_A_BRAIN_V1_SHADOW$)/.test(name) && value !== 'false'))
      errors.push(name);
  }
  return errors;
}
export function pilotPathAllowed(path: string, method: string) {
  return (path === '/api/webhooks/whatsapp' && ['GET','POST'].includes(method))
    || (method === 'GET' && ['/api/health','/api/ready/whatsapp','/api/cron/whatsapp-recovery'].includes(path));
}
