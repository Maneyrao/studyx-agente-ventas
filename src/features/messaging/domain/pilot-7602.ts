import { commerceCallback, commerceErrors, commerceSettings, isolated7602, isTester7602, tester7602 } from './pilot-7602-commerce';
import { inspectWhatsAppPilotScope } from './whatsapp-pilot-policy';
import { isPilotDatabase } from './pilot-7602-database';

type Env = Readonly<Record<string, string | undefined>>;
const project = 'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD';
const waba = '1587924856341647';
const phone = '1313661885166209';
export const pilotHeartbeat = 'whatsapp-recovery-7602';

export function pilotDeployment(env: Env = process.env): boolean {
  return env.VERCEL_PROJECT_ID === project || env.STUDYX_7602_GUARD === '7602'
    || env.WHATSAPP_CLOUD_PHONE_NUMBER_ID === phone;
}

// Return setting names only. Intentionally preview the conversation and materials
// before any voice, payment, enrollment, follow-up or projection is enabled.
export function pilotConfigurationErrors(env: Env = process.env): string[] {
  const e2e = env.STUDYX_7602_E2E_ENABLED === 'true';
  const errors: string[] = e2e ? commerceErrors(env) : [];
  const effects: readonly string[] = e2e ? isolated7602.effects : ['turn','message','media'];
  if (env.STUDYX_7602_E2E_ENABLED && !e2e && env.STUDYX_7602_E2E_ENABLED !== 'false') errors.push('STUDYX_7602_E2E_ENABLED');
  const expected: Record<string,string> = {
    VERCEL_PROJECT_ID: project, STUDYX_7602_GUARD: '7602', BUSINESS_WORKSPACE_SLUG: 'studyx',
    WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: waba, WHATSAPP_CLOUD_PHONE_NUMBER_ID: phone,
    STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true', STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
    STUDYX_LEGACY_ROUTES_OWNER: 'false',
    PAYMENT_LINK_ENVIRONMENT: 'test', AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_PLANNERLESS_V2: 'true',
    STUDYX_PUBLIC_ASSET_BASE_URL: 'https://studyx-emma-piloto-7602.vercel.app',
  };
  for (const [key,value] of Object.entries(expected)) if (env[key] !== value) errors.push(key);
  if (!isPilotDatabase(env.DATABASE_URL ?? '')) errors.push('DATABASE_URL');
  if (!/^[1-9]\d*$/.test(env.STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION ?? '')) errors.push('STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION');
  const { scope } = inspectWhatsAppPilotScope(env);
  // A live pilot cannot be reopened by switching both flags to the public profile.
  const publicFlag = env.STUDYX_WHATSAPP_PUBLIC_ENABLED;
  if (env.VERCEL === '1' && publicFlag === 'true') errors.push('STUDYX_WHATSAPP_PUBLIC_ENABLED');
  if (publicFlag !== 'true' && publicFlag !== 'false') errors.push('STUDYX_WHATSAPP_PUBLIC_ENABLED');
  if (!scope || scope.wabaId !== waba || scope.phoneNumberId !== phone
    || ('participantPhoneE164' in scope && !isTester7602(scope.participantPhoneE164))
    || scope.allowedEffects.length !== effects.length || !scope.allowedEffects.every(x => effects.includes(x)))
    errors.push('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
  const links = ['12M', '6M', 'CONTADO'].map(s => env['PAYMENT_LINK_SANDBOX_' + s] ?? '');
  if (new Set(links).size !== 3 || links.some(link => !/^https:\/\/buy\.stripe\.com\/test_[a-zA-Z0-9]+$/.test(link)))
    errors.push('PAYMENT_LINK_SANDBOX');
  for (const name of ['WHATSAPP_CLOUD_APP_SECRET', 'WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN', 'WHATSAPP_CLOUD_ACCESS_TOKEN',
    'WHATSAPP_CLOUD_GRAPH_API_VERSION','CRON_SECRET','DEEPSEEK_API_KEY','ORCHESTRATOR_API_KEY','ORCHESTRATOR_KEY_ID',
    'STUDYX_SIGNING_SECRET']) if (!env[name]?.trim()) errors.push(name);
  for (const [name,value] of Object.entries(env)) {
    if (!value || (e2e && commerceSettings.has(name))) continue;
    if (name.startsWith('BOTPRESS_MANAGED_EGRESS_')) errors.push(name);
    if (/^(?:VOICE_PROVIDER$|RETELL_|XENDRA_|STRIPE_|PAYMENT_PROVIDER$|PAYMENT_LINK_(?:12M|6M|CONTADO|STRIPE_VERIFICATION)$|GOOGLE_SHEETS_|GOOGLE_APPLICATION_CREDENTIALS$|OPS_ALERT_TELEGRAM_|ZELLE_|STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON$|STUDYX_META_TEST_RECIPIENTS$)/.test(name)
      || (/^(?:CENTRAL_CARGA_|POST_SALE_|STUDYX_LANE_|STUDYX_(?:CHAT_FOLLOWUPS|CALL_APPOINTMENTS|SILENCE_CALL_OFFERS|ZELLE)_ENABLED$|AGENT_A_BRAIN_V1_SHADOW$)/.test(name) && value !== 'false'))
      errors.push(name);
  }
  return errors;
}
export function pilotPathAllowed(path: string, method: string, env: Env = process.env) {
  return (path === '/api/cron/call-appointments' && method === 'GET' && !!tester7602(env))
    || commerceCallback(path, method, env) || (path === '/api/webhooks/whatsapp' && ['GET','POST'].includes(method))
    || (method === 'GET' && ['/api/health','/api/ready/whatsapp','/api/cron/whatsapp-recovery'].includes(path));
}
