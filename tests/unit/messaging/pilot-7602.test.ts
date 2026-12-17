import { describe, expect, it, vi } from 'vitest';
import { pilotConfigurationErrors, pilotDeployment, pilotPathAllowed } from '@/features/messaging/domain/pilot-7602';

import { scope, env, ref } from '../../helpers/line-7602-config';
describe('7602 first activation', () => {
  it('requires both a public flag and public scope, and keeps effects within the pilot', () => {
    const pub = {workspaceId:scope.workspaceId,wabaId:scope.wabaId,phoneNumberId:scope.phoneNumberId,
      mode:'public',allowedEffects:scope.allowedEffects};
    const cfg = {...env,STUDYX_WHATSAPP_PUBLIC_ENABLED:'true',STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify(pub)};
    expect(pilotConfigurationErrors(cfg)).toEqual([]);
    expect(pilotConfigurationErrors({...cfg, VERCEL:'1'})).toContain('STUDYX_WHATSAPP_PUBLIC_ENABLED');
    expect(pilotConfigurationErrors({...cfg,STUDYX_WHATSAPP_PUBLIC_ENABLED:'false'})).toContain('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
    expect(pilotConfigurationErrors({...env,STUDYX_WHATSAPP_PUBLIC_ENABLED:'true'})).toContain('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
    for (const extra of [{participantPhoneE164:scope.participantPhoneE164},{phoneNumberId:'777'},{wabaId:'123'},
      {allowedEffects:['turn','message','call']},{allowedEffects:['turn','media','payment']}]) {
      expect(pilotConfigurationErrors({...cfg,STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify({...pub,...extra})}))
        .toContain('STUDYX_WHATSAPP_PILOT_SCOPE_JSON');
    }
  });
  it('fails closed for any other participant in private mode', () => {
    expect(pilotConfigurationErrors(env)).toEqual(['STUDYX_WHATSAPP_PILOT_SCOPE_JSON']);
    expect(pilotDeployment({})).toBe(false);
    expect(pilotDeployment({VERCEL_PROJECT_ID:env.VERCEL_PROJECT_ID})).toBe(true);
    expect(pilotDeployment({WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId})).toBe(true);
  });
  it.each([
    ['PAYMENT_LINK_ENVIRONMENT','live'],['STUDYX_LEGACY_ROUTES_OWNER','true'],['STUDYX_WHATSAPP_PUBLIC_ENABLED','invalid'],
    ['GOOGLE_SHEETS_CLIENT_EMAIL','wrong'],['CENTRAL_CARGA_ENABLED','true'],['VOICE_PROVIDER','xendra'],
    ['WHATSAPP_CLOUD_PHONE_NUMBER_ID','777'],['STUDYX_CHAT_FOLLOWUPS_ENABLED','true'],['POST_SALE_ENABLED','true'],
    ['STRIPE_WEBHOOK_SECRET','wrong'],['STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','{}'],['STUDYX_CALL_APPOINTMENTS_ENABLED','true'],
  ])('blocks unsafe setting %s', (key,value) => {
    expect(pilotConfigurationErrors({...env,[key]:value})).toContain(key);
  });
  it('fails closed on another project, a different host, an admin or an unverified channel', () => {
    const wrong = 'abcdefghijklmnopqrst';
    for (const url of [env.DATABASE_URL.replace(ref,wrong),env.DATABASE_URL.replace('orchestrator_role','postgres'),
      env.DATABASE_URL.replace('orchestrator_role','thiago_dev').replace(ref,'eqspozrpzgzvtpowwprg').replace('aws-2-us-east-1','aws-1-us-east-2'),
      env.DATABASE_URL.replace('supabase.com','supabase.com.example.org'), env.DATABASE_URL.replace('verify-full','disable')]) {
      expect(pilotConfigurationErrors({...env, DATABASE_URL:url})).toContain('DATABASE_URL');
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
