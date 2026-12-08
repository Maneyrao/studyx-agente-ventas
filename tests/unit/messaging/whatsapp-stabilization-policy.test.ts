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
});
