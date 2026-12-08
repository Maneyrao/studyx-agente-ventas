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
 it('does not log thrown messages or unsafe reason text',async()=>{
  const write=vi.fn(),metrics=createDirectTurnTimingRecorder(job,{}, {write});
  await expect(metrics.step('repair',async()=>{throw new Error('sensitive user text');})).rejects.toThrow();
  observeDirectWhatsApp(job,'receipt_applied',{reason:'private text'},write);
  expect(JSON.stringify(write.mock.calls)).not.toMatch(/sensitive|private text/);
 });
});
