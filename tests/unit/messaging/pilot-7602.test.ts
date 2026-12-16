import { describe, expect, it, vi } from 'vitest';
import { pilotConfigurationErrors, pilotDeployment, pilotPathAllowed } from '@/features/messaging/domain/pilot-7602';

const ref = 'abcdefghijklmnopqrst';
const scope = { workspaceId: 'b0000000-0000-4000-8000-000000000001', wabaId: '1587924856341647', phoneNumberId: '1313661885166209',
  participantPhoneE164: '+12025550110', allowedEffects: ['turn','message','media'] };
const env = {
  STUDYX_WHATSAPP_ISOLATED_PILOT:'7602', VERCEL_PROJECT_ID:'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD',
  BUSINESS_WORKSPACE_SLUG:'studyx', STUDYX_WHATSAPP_CAPTURE_ENABLED:'true', STUDYX_WHATSAPP_DIRECT_ENABLED:'true',
  STUDYX_WHATSAPP_PUBLIC_ENABLED:'false', STUDYX_LEGACY_ROUTES_OWNER:'false', PAYMENT_LINK_ENVIRONMENT:'test',
  WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:scope.wabaId, WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId,
  STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(scope), STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION:'1',
  STUDYX_PILOT_SUPABASE_REF: ref, DATABASE_URL:'postgresql://orchestrator_role.'+ref+':example@aws-1-us-east-2.pooler.supabase.com:6543/postgres?sslmode=verify-full',
  PAYMENT_LINK_SANDBOX_12M:'https://buy.stripe.com/test_a', PAYMENT_LINK_SANDBOX_6M:'https://buy.stripe.com/test_b',
  PAYMENT_LINK_SANDBOX_CONTADO:'https://buy.stripe.com/test_c', AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_PLANNERLESS_V2:'true',
  STUDYX_PUBLIC_ASSET_BASE_URL:'https://studyx-emma-piloto-7602.vercel.app', WHATSAPP_CLOUD_APP_SECRET:'fixture',
  WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN:'fixture', WHATSAPP_CLOUD_ACCESS_TOKEN:'fixture', WHATSAPP_CLOUD_GRAPH_API_VERSION:'v26.0',
  CRON_SECRET:'fixture',DEEPSEEK_API_KEY:'fixture',ORCHESTRATOR_API_KEY:'fixture', ORCHESTRATOR_KEY_ID:'fixture', STUDYX_SIGNING_SECRET:'fixture',
};
describe('7602 first activation', () => {
  it('fails closed for any other participant even if every setting is present', () => {
    expect(pilotConfigurationErrors(env)).toEqual(['STUDYX_WHATSAPP_PILOT_SCOPE_JSON']);
    expect(pilotDeployment({})).toBe(false);
    expect(pilotDeployment({VERCEL_PROJECT_ID:env.VERCEL_PROJECT_ID})).toBe(true);
    expect(pilotDeployment({WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId})).toBe(true);
  });
  it.each([
    ['PAYMENT_LINK_ENVIRONMENT','live'],['STUDYX_LEGACY_ROUTES_OWNER','true'],['STUDYX_WHATSAPP_PUBLIC_ENABLED','true'],
    ['GOOGLE_SHEETS_CLIENT_EMAIL','wrong'],['CENTRAL_CARGA_ENABLED','true'],['VOICE_PROVIDER','xendra'],
    ['WHATSAPP_CLOUD_PHONE_NUMBER_ID','777'],['STUDYX_CHAT_FOLLOWUPS_ENABLED','true'],['POST_SALE_ENABLED','true'],
    ['STRIPE_WEBHOOK_SECRET','wrong'],['STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','{}'],['STUDYX_CALL_APPOINTMENTS_ENABLED','true'],
  ])('blocks unsafe setting %s', (key,value) => {
    expect(pilotConfigurationErrors({...env,[key]:value})).toContain(key);
  });
  it('fails closed on the shared database, a different host, an admin or an unverified channel', () => {
    const prod = 'eqspozrpzgzvtpowwprg';
    for (const url of [env.DATABASE_URL.replace(ref,prod),env.DATABASE_URL.replace('orchestrator_role','postgres'),
      env.DATABASE_URL.replace('supabase.com','supabase.com.example.org'), env.DATABASE_URL.replace('verify-full','disable')]) {
      expect(pilotConfigurationErrors({...env, DATABASE_URL:url, STUDYX_PILOT_SUPABASE_REF:url.includes(prod)?prod:ref})).toContain('DATABASE_URL');
    }
  });
  it('blocks mixed checkout links',()=>{
    expect(pilotConfigurationErrors({...env,PAYMENT_LINK_SANDBOX_6M:'https://buy.stripe.com/live'})).toContain('PAYMENT_LINK_SANDBOX');
    expect(pilotConfigurationErrors({...env,PAYMENT_LINK_SANDBOX_6M:env.PAYMENT_LINK_SANDBOX_12M})).toContain('PAYMENT_LINK_SANDBOX');
  });
  it('keeps the entry points narrow', () => {
    expect(pilotPathAllowed('/api/webhooks/whatsapp','POST')).toBe(true);
    expect(pilotPathAllowed('/api/webhooks/whatsapp','GET')).toBe(true);
    expect(pilotPathAllowed('/api/cron/whatsapp-recovery','GET')).toBe(true);
    for (const path of ['/retell/eventos','/api/webhooks/payments/stripe','/api/cron/call-appointments',
      '/api/cron/flush-projections','/api/cron/central-carga-enrollment','/api/agent/ingest']) {
      for (const method of ['POST','GET']) expect(pilotPathAllowed(path,method)).toBe(false);
    }
  });
  it('does not disclose secrets on failure', () => {
    const log = vi.spyOn(console,'error').mockImplementation(()=>{});
    try {
      const errors = pilotConfigurationErrors({...env, DATABASE_URL:'secret-user-info'});
      expect(errors).not.toContain('secret-user-info');
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});
