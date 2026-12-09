import { describe, expect, it } from 'vitest';
import { stabilizationOperationAllowed } from '@/features/messaging/domain/whatsapp-stabilization-policy';

describe('scoped stabilization opening', () => {
  const scope = { workspaceId: '00000000-0000-4000-8000-000000000001', wabaId: '123', phoneNumberId: '456' };
  const policy = { ...scope, participantPhoneE164: '+15550000001', enabledAt: new Date(Date.now()-60_000).toISOString(), blocks: ['calls'] };
  const env = { STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON: JSON.stringify(policy) };
  const operation = { scope, participantPhoneE164: policy.participantPhoneE164, block: 'calls' as const, operationCreatedAt: new Date() };
  it('allows only a new operation for the verified participant and enabled block', () => {
    expect(stabilizationOperationAllowed(operation, env)).toBe(true);
    for (const changed of [
      { operationCreatedAt: new Date(Date.now()-120_000) }, { operationCreatedAt: new Date(Date.now()+120_000) },
      { participantPhoneE164: '+15550000002' }, { scope: { ...scope, wabaId: '999' } }, { block: 'commerce' as const },
    ]) expect(stabilizationOperationAllowed({ ...operation, ...changed }, env)).toBe(false);
  });
  it('fails closed without a valid unique configuration', () => {
    for (const raw of ['', '{}', JSON.stringify({ ...policy, mode: 'public' }),
      JSON.stringify(policy).replace('"wabaId":"123"', '"wabaId":"123","wabaId":"123"')]) {
      expect(stabilizationOperationAllowed(operation, { STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON: raw })).toBe(false);
    }
  });
  it('opens only the configured public line, blocks, real participants and new operations', () => {
    const opening = { ...scope, mode:'public', enabledAt:policy.enabledAt, blocks:['calls','commerce','post_turn','media_recovery'] };
    const channel = { ...scope, mode:'public', allowedEffects:['turn','call','message','media','projection'] };
    const active = {
      STUDYX_WHATSAPP_DIRECT_ENABLED:'true', STUDYX_WHATSAPP_PUBLIC_ENABLED:'true',
      STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify(channel),
      STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify(opening),
    };
    for (const participantPhoneE164 of ['+15550000001','+5491100000002']) {
      for (const block of ['calls','commerce','post_turn','media_recovery'] as const)
        expect(stabilizationOperationAllowed({...operation,participantPhoneE164,block},active)).toBe(true);
    }
    for (const participantPhoneE164 of ['+99912345678','*','', '12345678'])
      expect(stabilizationOperationAllowed({...operation,participantPhoneE164},active)).toBe(false);
    for (const patch of [{workspaceId:'00000000-0000-4000-8000-000000000002'},{phoneNumberId:'789'},{wabaId:'999'}])
      expect(stabilizationOperationAllowed({...operation,scope:{...scope,...patch}},active)).toBe(false);
    expect(stabilizationOperationAllowed({...operation,operationCreatedAt:new Date(0)},active)).toBe(false);
    for (const changed of [
      {STUDYX_WHATSAPP_PUBLIC_ENABLED:'false'}, {STUDYX_WHATSAPP_DIRECT_ENABLED:'false'},
      {STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify({...channel,phoneNumberId:'789'})},
      {STUDYX_WHATSAPP_PILOT_SCOPE_JSON:JSON.stringify({...channel,allowedEffects:['turn','message']})},
      {STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify({...opening,blocks:['commerce']})},
      {STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON:JSON.stringify({...opening,participantPhoneE164:policy.participantPhoneE164})},
    ]) expect(stabilizationOperationAllowed(operation,{...active,...changed})).toBe(false);
  });
});
