import {describe,it,expect} from 'vitest';
import {inspectWhatsAppDirectEnvironment} from '@/features/observability/domain/whatsapp-direct-readiness';
const scope={workspaceId:'10000000-0000-4000-8000-000000000001',wabaId:'101',phoneNumberId:'202',mode:'public',allowedEffects:['turn','message']};
const env={STUDYX_WHATSAPP_CAPTURE_ENABLED:'true',STUDYX_WHATSAPP_DIRECT_ENABLED:'true',STUDYX_WHATSAPP_PUBLIC_ENABLED:'true',
 AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_PLANNERLESS_V2:'true',DEEPSEEK_API_KEY:'private-key',DATABASE_URL:'private-db',BUSINESS_WORKSPACE_SLUG:'studyx',
 CRON_SECRET:'private-secret',STUDYX_SIGNING_SECRET:'private-secret',ORCHESTRATOR_API_KEY:'private-key',ORCHESTRATOR_KEY_ID:'local',
 WHATSAPP_CLOUD_APP_SECRET:'private-secret',WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN:'private-secret',WHATSAPP_CLOUD_ACCESS_TOKEN:'private-token',
 WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:'101',WHATSAPP_CLOUD_PHONE_NUMBER_ID:'202',STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify(scope)};
describe('actual direct channel readiness',()=>{
 it('requires plannerless and exact account while optional integrations degrade independently',()=>{
  expect(inspectWhatsAppDirectEnvironment(env).ready).toBe(true);
  expect(inspectWhatsAppDirectEnvironment({...env,AGENT_A_PLANNERLESS_V2:'false'}).ready).toBe(false);
  expect(inspectWhatsAppDirectEnvironment({...env,WHATSAPP_CLOUD_PHONE_NUMBER_ID:'203'}).ready).toBe(false);
  expect(inspectWhatsAppDirectEnvironment(env).checks.find(c=>c.name==='stabilization_scope')?.ready).toBe(false);
 });
 it('distinguishes the public scope from a pilot and a future opening',()=>{
  const opening={workspaceId:scope.workspaceId,wabaId:'101',phoneNumberId:'202',blocks:['commerce'],enabledAt:new Date(0).toISOString()};
  const inspect=(patch:Record<string,string>)=>inspectWhatsAppDirectEnvironment({...env,STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify({...opening,...patch})});
  expect(inspect({mode:'public'}).stabilizationMode).toBe('public');
  expect(inspect({participantPhoneE164:'+15550000000'}).stabilizationMode).toBe('pilot');
  expect(inspect({mode:'public',enabledAt:new Date(Date.now()+60000).toISOString()}).stabilizationMode).toBe('closed');
 });
 it('reports names and codes without secret values',()=>{
  const report=inspectWhatsAppDirectEnvironment(env);
  expect(JSON.stringify(report.checks)).not.toMatch(/private-key|private-db|private-secret|private-token/);
  expect(report.checks.find(c=>c.name==='central')).toMatchObject({required:false,ready:false});
 });
});
