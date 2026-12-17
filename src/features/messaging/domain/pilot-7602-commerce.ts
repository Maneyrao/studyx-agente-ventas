import { testerHash, tabFileHash } from './pilot-7602-pins';
import { createHash } from 'node:crypto';
import { inspectWhatsAppPilotScope } from './whatsapp-pilot-policy';
import { loadWhatsAppStabilizationScope, stabilizationBlocks } from './whatsapp-stabilization-policy';
import { loadAccessTemplateConfig } from '@/features/fulfillment/post-sale/access-template';
import { loadCentralCargaConfig } from '@/features/fulfillment/central-carga/config';

type Env = Readonly<Record<string, string | undefined>>;
export const isolated7602 = {
  workspaceId: 'b0000000-0000-4000-8000-000000000001',
  contactId: 'a43d0251-56d9-4251-8ea1-969a0efd9454',
  threadId: '62f34a98-6439-459d-a803-aaf0b932e67b',
  internalKey: '+999760200000001',
  wabaId: '1587924856341647',
  phoneNumberId: '1313661885166209',
  effects: ['turn','message','media','call','payment','enrollment','post_sale','followup','projection'],
  until: '2026-12-21T03:00:00Z',
} as const;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const isTester7602 = (phone: string) => digest(phone) === testerHash;
export const private7602 = (env: Env = process.env) => env.STUDYX_7602_E2E_ENABLED === 'true'
  && env.STUDYX_7602_GUARD === '7602' && env.VERCEL_PROJECT_ID === 'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD'
  && env.STUDYX_WHATSAPP_PUBLIC_ENABLED === 'false' && env.STUDYX_LEGACY_ROUTES_OWNER === 'false'
  && env.WHATSAPP_CLOUD_PHONE_NUMBER_ID === isolated7602.phoneNumberId
  && env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID === isolated7602.wabaId;

// This is an outbound identity, not a general translation for synthetic phones.
// The adapter must also prove the exact binding against the database.
export function tester7602(env: Env = process.env): string | null {
  if (!private7602(env)) return null;
  const { scope } = inspectWhatsAppPilotScope(env);
  return scope && scope.workspaceId === isolated7602.workspaceId && scope.wabaId === isolated7602.wabaId
    && scope.phoneNumberId === isolated7602.phoneNumberId && 'participantPhoneE164' in scope
    && isTester7602(scope.participantPhoneE164) ? scope.participantPhoneE164 : null;
}

const fixed: Record<string,string> = {
  STUDYX_WHATSAPP_PUBLIC_ENABLED:'false', VOICE_PROVIDER:'xendra', XENDRA_CALL_URL:'https://orbun-admin.vercel.app/api/studyx/llamar',
  CENTRAL_CARGA_ENABLED:'true', CENTRAL_CARGA_ENVIRONMENT:'test',
  CENTRAL_CARGA_BASE_URL:'https://mystudyx.com/central-carga',
  CENTRAL_CARGA_SANDBOX_LIVE_UNTIL:isolated7602.until, CENTRAL_CARGA_ALLOW_SANDBOX_CONTACTS:'false',
  CENTRAL_CARGA_BONUS_ENABLED:'false', CENTRAL_CARGA_BONUS_FULFILLMENT_PAUSED:'true',
  CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS:isolated7602.contactId, COURSE_BONUS_FLOW_MODE:'direct',
  COURSE_BONUS_MAX_COURSES:'3', POST_SALE_ENABLED:'true', POST_SALE_CAMPUS_URL:'https://mystudyx.com/campus-virtual',
  STUDYX_CALL_APPOINTMENTS_ENABLED:'true', STUDYX_CHAT_FOLLOWUPS_ENABLED:'true',
  GOOGLE_SHEETS_TAB_NAME:'Piloto 7602', STUDYX_SYSTEM_JOBS_EXECUTION:'off',
};
const required = [
  'XENDRA_ORCHESTRATOR_SECRET','RETELL_TOOLS_SECRET','STRIPE_SANDBOX_WEBHOOK_SECRET',
  'CENTRAL_CARGA_SIGNING_SECRET','CENTRAL_CARGA_INITIAL_PASSWORD','CENTRAL_CARGA_ENROLL_PAID_AFTER',
  'POST_SALE_OFFICIAL_WHATSAPP','POST_SALE_STUDENT_SUPPORT_PHONE','POST_SALE_ADMIN_EMAIL','POST_SALE_TEACHERS_EMAIL',
  'GOOGLE_SHEETS_CLIENT_EMAIL','GOOGLE_SHEETS_PRIVATE_KEY','GOOGLE_SHEETS_SPREADSHEET_ID',
  'STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',
];
export const commerceSettings = new Set([...Object.keys(fixed), ...required]);
export function commerceErrors(env: Env) {
  const errors = Object.keys(fixed).filter(name => env[name] !== fixed[name]);
  for (const key of required) if (!env[key]?.trim()) errors.push(key);
  const participant = tester7602(env);
  if (!participant) errors.push('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
  const s = loadWhatsAppStabilizationScope(env);
  if (!s || !('participantPhoneE164' in s) || s.participantPhoneE164 !== participant
    || s.workspaceId !== isolated7602.workspaceId || s.wabaId !== isolated7602.wabaId || s.phoneNumberId !== isolated7602.phoneNumberId
    || !stabilizationBlocks.every(b => s.blocks.includes(b)) || s.enabledAt !== env.CENTRAL_CARGA_ENROLL_PAID_AFTER)
    errors.push('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON');
  const start = Date.parse(env.CENTRAL_CARGA_ENROLL_PAID_AFTER ?? '');
  if (!Number.isFinite(start) || start < Date.parse('2026-12-16T03:00:00Z') || start >= Date.parse(isolated7602.until))
    errors.push('CENTRAL_CARGA_ENROLL_PAID_AFTER');
  if (digest(env.GOOGLE_SHEETS_SPREADSHEET_ID ?? '') !== tabFileHash)
    errors.push('GOOGLE_SHEETS_SPREADSHEET_ID');
  try { loadAccessTemplateConfig(env); } catch { errors.push('POST_SALE_CONFIG'); }
  try { loadCentralCargaConfig(env); } catch { errors.push('CENTRAL_CARGA_CONFIG'); }
  return errors;
}

const callbacks = new Set(['/api/webhooks/payments/stripe/sandbox','/retell/eventos',
  ...['consultar-curso','consultar-oferta','derivar-humano','enviar-link-pago','enviar-material',
    'guardar-datos-contacto','registrar-resultado','verificar-pago'].map(name => '/retell/tools/'+name)]);
export function commerceCallback(path: string, method: string, env: Env) {
  return method === 'POST' && private7602(env) && callbacks.has(path);
}

// Only resolve the fixed, non-dialable key of this pilot's dedicated contact.
// Other numbers, including every other synthetic key, remain untouched.
export function contactChannelPhone7602(id: string, stored: string) {
  return id === isolated7602.contactId && stored === isolated7602.internalKey ? tester7602() ?? stored : stored;
}
