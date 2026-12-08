import {describe,expect,it} from 'vitest';
import {parseControlledWhatsAppRepair} from '@/features/messaging/application/controlled-whatsapp-repair';
describe('controlled operator repair input',()=>{
 const scope={workspaceId:'00000000-0000-4000-8000-000000000001',wabaId:'123',phoneNumberId:'456',revision:1,expectedCount:1};
 it('accepts exact identity proof fields and rejects phone-only merges, batch replay and broad selectors',()=>{
  expect(parseControlledWhatsAppRepair({...scope,action:'bind_verified_legacy',integrationId:'legacy',
   canonicalThreadId:scope.workspaceId,senderId:'15550000001'})).toMatchObject({action:'bind_verified_legacy'});
  for(const operation of [{...scope,action:'bind_verified_legacy',phone:'+15550000001'},
   {...scope,action:'replay_history'}, {...scope,action:'cancel_unattempted_call',callId:scope.workspaceId,
    expectedRequestedAt:new Date().toISOString(),all:true}])expect(()=>parseControlledWhatsAppRepair(operation)).toThrow();
 });
});
