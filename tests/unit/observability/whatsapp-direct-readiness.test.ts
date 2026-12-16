import {describe,it,expect} from 'vitest';
import {inspectWhatsAppDirectEnvironment} from '@/features/observability/domain/whatsapp-direct-readiness';
const scope={workspaceId:'10000000-0000-4000-8000-000000000001',wabaId:'101',phoneNumberId:'202',mode:'public',allowedEffects:['turn','message']};
const env={STUDYX_WHATSAPP_CAPTURE_ENABLED:'true',STUDYX_WHATSAPP_DIRECT_ENABLED:'true',STUDYX_WHATSAPP_PUBLIC_ENABLED:'true',
 AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_PLANNERLESS_V2:'true',DEEPSEEK_API_KEY:'private-key',DATABASE_URL:'private-db',BUSINESS_WORKSPACE_SLUG:'studyx',
 CRON_SECRET:'private-secret',STUDYX_SIGNING_SECRET:'private-secret',ORCHESTRATOR_API_KEY:'private-key',ORCHESTRATOR_KEY_ID:'local',
 WHATSAPP_CLOUD_APP_SECRET:'private-secret',WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN:'private-secret',WHATSAPP_CLOUD_ACCESS_TOKEN:'private-token',
 WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:'101',WHATSAPP_CLOUD_PHONE_NUMBER_ID:'202',STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify(scope)};
describe('stripe capability follows the selected payment-link environment',()=>{
 const stripe=(patch:Record<string,string|undefined>)=>inspectWhatsAppDirectEnvironment({...env,STRIPE_WEBHOOK_SECRET:'private-secret',...patch}).checks.find(c=>c.name==='stripe')?.ready;
 const live={PAYMENT_LINK_12M:'a',PAYMENT_LINK_6M:'b',PAYMENT_LINK_CONTADO:'c'};
 const sandbox={PAYMENT_LINK_SANDBOX_12M:'a',PAYMENT_LINK_SANDBOX_6M:'b',PAYMENT_LINK_SANDBOX_CONTADO:'c'};
 it('is ready with the sandbox names alone when the selector is test',()=>{
  expect(stripe({PAYMENT_LINK_ENVIRONMENT:'test',...sandbox})).toBe(true);
  expect(stripe({PAYMENT_LINK_ENVIRONMENT:'test',...live})).toBe(false);
  expect(stripe({PAYMENT_LINK_ENVIRONMENT:'test',...sandbox,PAYMENT_LINK_SANDBOX_6M:' '})).toBe(false);
 });
 it('keeps requiring the live names when the selector is unset or live',()=>{
  expect(stripe({...live})).toBe(true);
  expect(stripe({...sandbox})).toBe(false);
  expect(stripe({PAYMENT_LINK_ENVIRONMENT:'live',...live})).toBe(true);
  expect(stripe({PAYMENT_LINK_ENVIRONMENT:'staging',...live,...sandbox})).toBe(false);
 });
});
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
 it('says why the scope is unusable when its JSON is broken (C-16)',()=>{
  const report=inspectWhatsAppDirectEnvironment({...env,STUDYX_WHATSAPP_PILOT_SCOPE_JSON:'{"workspaceId":'});
  expect(report.ready).toBe(false);
  expect(report.checks.find(c=>c.name==='channel_scope')).toMatchObject({required:true,ready:false,reason:'CHANNEL_SCOPE_INVALID_JSON_PARSE'});
  expect(inspectWhatsAppDirectEnvironment({...env,WHATSAPP_CLOUD_PHONE_NUMBER_ID:'203'}).checks.find(c=>c.name==='channel_scope')?.reason).toBe('CHANNEL_SCOPE_MISMATCH');
 });
 it('checks the Gemini key for audio fallback even when using the built-in model',()=>{
  const audio = (key:string) => inspectWhatsAppDirectEnvironment({...env,AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER:'groq',
   AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER:'gemini',GROQ_API_KEY:'fixture',GEMINI_API_KEY:key}).checks.find(c=>c.name==='audio')?.ready;
  expect(audio('fixture')).toBe(true);
  expect(audio('')).toBe(false);
 });
});
