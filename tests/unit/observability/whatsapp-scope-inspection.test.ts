import {describe,it,expect} from 'vitest';
import {parseWhatsAppInspectionInput} from '@/features/observability/application/inspect-whatsapp-scope';
const input={workspaceId:'10000000-0000-4000-8000-000000000001',wabaId:'101',phoneNumberId:'202',revision:1,from:'2026-12-08T00:00:00Z',until:'2026-12-09T00:00:00Z'};
describe('scoped read-only diagnostic bounds',()=>{
 it('requires exact operation identity and expected count for recovery review',()=>{
  expect(parseWhatsAppInspectionInput(input)).toEqual(input);
  expect(()=>parseWhatsAppInspectionInput({...input,captureId:input.workspaceId})).toThrow();
  expect(()=>parseWhatsAppInspectionInput({...input,captureId:input.workspaceId,decisionId:input.workspaceId,expectedCount:1})).toThrow();
  expect(()=>parseWhatsAppInspectionInput({...input,apply:true})).toThrow();
 });
 it('refuses global scope or unbounded date ranges',()=>{
  expect(()=>parseWhatsAppInspectionInput({...input,workspaceId:undefined})).toThrow();
  expect(()=>parseWhatsAppInspectionInput({...input,until:'2027-01-01T00:00:00Z'})).toThrow();
  expect(()=>parseWhatsAppInspectionInput({...input,revision:0})).toThrow();
 });
});
