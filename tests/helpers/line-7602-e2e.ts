import { env, scope } from './line-7602-config';
import { isolated7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { stabilizationBlocks } from '@/features/messaging/domain/whatsapp-stabilization-policy';

const { workspaceId, wabaId, phoneNumberId, participantPhoneE164 } = scope;
const line = { workspaceId, wabaId, phoneNumberId, participantPhoneE164 };
const start = '2026-12-16T03:00:00Z';
export const fixture7602 = {
  ...env,
  STUDYX_7602_E2E_ENABLED:'true', STUDYX_CALL_APPOINTMENTS_ENABLED:'true', STUDYX_CHAT_FOLLOWUPS_ENABLED:'true', STUDYX_SYSTEM_JOBS_EXECUTION:'off',
  STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify({...line,allowedEffects:isolated7602.effects}),
  STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify({...line,enabledAt:start,blocks:stabilizationBlocks}),
  VOICE_PROVIDER:'xendra',XENDRA_CALL_URL:'https://orbun-admin.vercel.app/api/studyx/llamar',
  RETELL_TOOLS_SECRET:'example', XENDRA_ORCHESTRATOR_SECRET:'example',
  STRIPE_SANDBOX_WEBHOOK_SECRET:'whsec_example',
  CENTRAL_CARGA_ENABLED:'true',CENTRAL_CARGA_BASE_URL:'https://mystudyx.com/central-carga',
  CENTRAL_CARGA_ENVIRONMENT:'test',CENTRAL_CARGA_ALLOW_SANDBOX_CONTACTS:'false',
  CENTRAL_CARGA_INITIAL_PASSWORD:'fixture',CENTRAL_CARGA_SIGNING_SECRET:'synthetic-secret-for-tests',
  CENTRAL_CARGA_ENROLL_PAID_AFTER:start,CENTRAL_CARGA_SANDBOX_LIVE_UNTIL:isolated7602.until,
  CENTRAL_CARGA_BONUS_ENABLED:'false',CENTRAL_CARGA_BONUS_FULFILLMENT_PAUSED:'true',
  CENTRAL_CARGA_BONUS_CANARY_CONTACT_IDS:isolated7602.contactId,COURSE_BONUS_FLOW_MODE:'direct',COURSE_BONUS_MAX_COURSES:'3',
  GOOGLE_SHEETS_TAB_NAME:'Piloto 7602',GOOGLE_SHEETS_SPREADSHEET_ID:'test-sheet',
  GOOGLE_SHEETS_CLIENT_EMAIL:'example@example.org',GOOGLE_SHEETS_PRIVATE_KEY:'example',
  POST_SALE_ENABLED:'true',POST_SALE_CAMPUS_URL:'https://mystudyx.com/campus-virtual',
  POST_SALE_ADMIN_EMAIL:'admin@example.org',POST_SALE_TEACHERS_EMAIL:'tutor@example.org',
  POST_SALE_OFFICIAL_WHATSAPP:'example',POST_SALE_STUDENT_SUPPORT_PHONE:'example',
};
