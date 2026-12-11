import {describe,it,expect,vi} from 'vitest';
import {createDirectTurnTimingRecorder,observeDirectWhatsApp} from '@/features/messaging/application/whatsapp-direct-observability';
const job={captureId:'capture',scope:{workspaceId:'workspace',wabaId:'1',phoneNumberId:'2'},expectedRevision:3,kind:'message' as const,token:'token',attempts:1,decisionId:null};
describe('direct operational timing privacy',()=>{
 it('keeps repair/model separate and emits only known numeric metrics once',async()=>{
  const write=vi.fn();let clock=0;
  const metrics=createDirectTurnTimingRecorder(job,{model_ms:14,queue_ms:32,secret:99,commit_ms:NaN},{write,now:()=>clock});
  await metrics.step('generate-brain',async()=>{clock+=14;return 'private response';});
  await metrics.step('rewrite-after-feedback',async()=>{clock+=5;});metrics.emit();metrics.emit();
  expect(write.mock.calls.map(([row])=>row.stage).filter(Boolean)).toEqual(['model','repair']);
  expect(write.mock.calls.at(-1)?.[0]).toMatchObject({timings:{model_ms:14,queue_ms:32},total_ms:19});
  expect(JSON.stringify(write.mock.calls)).not.toMatch(/private response|secret|NaN/);
 });
 it('separates commit of a repaired draft from generation and recovery',async()=>{
  const write=vi.fn(),metrics=createDirectTurnTimingRecorder(job,{}, {write});
  for(const name of ['commit-agent-a-repair-after-backend-rejection','generate-structured-decision','continue-recovery'])await metrics.step(name,async()=>{});
  expect(write.mock.calls.map(([row])=>row.stage)).toEqual(['commit','model','recovery']);
 });
 it('accepts only technical IDs and ignores extra private metadata',()=>{
  const write=vi.fn(),id='10000000-0000-4000-8000-000000000001';
  observeDirectWhatsApp(job,'send_accepted',{outboundId:id,turnId:'private customer',batchId:id,deliveryAttempt:2,
    decisionId:id,...{text:'private message',token:'private credential'}},write);
  expect(write.mock.calls[0][0]).toMatchObject({outbound_id:id,turn_id:null,batch_id:id,delivery_attempt:2});
  expect(JSON.stringify(write.mock.calls)).not.toMatch(/private customer|private message|private credential/);
 });
 it('does not log thrown messages or unsafe reason text',async()=>{
  const write=vi.fn(),metrics=createDirectTurnTimingRecorder(job,{}, {write});
  await expect(metrics.step('repair',async()=>{throw new Error('sensitive user text');})).rejects.toThrow();
  observeDirectWhatsApp(job,'receipt_applied',{reason:'private text'},write);
  expect(JSON.stringify(write.mock.calls)).not.toMatch(/sensitive|private text/);
 });
 it('records hold checkpoint, attempts and stale settlement without tokens or arbitrary checkpoint text',()=>{
  const write=vi.fn();
  observeDirectWhatsApp({...job,attempts:27},'inbox_owner',{checkpoint:'before_model',reason:'WHATSAPP_JOB_LEASE_LOST'},write);
  observeDirectWhatsApp(job,'inbox_settlement',{settlementChanged:false,reason:'WHATSAPP_JOB_SETTLEMENT_STALE'},write);
  observeDirectWhatsApp(job,'inbox_owner',{checkpoint:'private customer text'},write);
  expect(write.mock.calls[0][0]).toMatchObject({checkpoint:'before_model',inbox_attempt:27,reason:'WHATSAPP_JOB_LEASE_LOST'});
  expect(write.mock.calls[1][0]).toMatchObject({settlement_changed:false,reason:'WHATSAPP_JOB_SETTLEMENT_STALE'});
  expect(write.mock.calls[2][0].checkpoint).toBeNull();
  expect(JSON.stringify(write.mock.calls)).not.toMatch(/private customer|token/);
 });

});
