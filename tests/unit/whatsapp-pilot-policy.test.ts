import { describe, expect, it } from 'vitest';
import { isWhatsAppPilotAllowed, loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
const scope = { workspaceId: '11111111-1111-4111-8111-111111111111', wabaId: '123456', phoneNumberId: '234567' };
const participantPhoneE164 = '+15555550123';
const config = { ...scope, participantPhoneE164, allowedEffects: ['turn', 'message'] };
const env = { STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(config) };
describe('direct pilot policy fails closed', () => {
  it('requires a complete unambiguous config', () => {
    for (const value of [undefined, '', '{}', 'null', '[]', 'bad', JSON.stringify({ ...config, participantPhoneE164: '50123' }), JSON.stringify({ ...config, allowedEffects: ['anything'] }), JSON.stringify({ ...config, allowedEffects: [] }), JSON.stringify({ ...config, extra: true }), '{}{}', JSON.stringify(config).replace('{', '{"workspaceId":"duplicate",')])
      expect(loadWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: value })).toBeNull();
  });
  it('requires exact account, workspace and full participant and destination', () => {
    expect(isWhatsAppPilotAllowed(scope, participantPhoneE164, participantPhoneE164, 'message', env)).toBe(true);
    for (const [s, p, d] of [[{ ...scope, workspaceId: '22222222-2222-4222-8222-222222222222' }, participantPhoneE164, participantPhoneE164],
    [{ ...scope, wabaId: '999999' }, participantPhoneE164, participantPhoneE164], [{ ...scope, phoneNumberId: '999999' }, participantPhoneE164, participantPhoneE164],
    [scope, '19995550123', participantPhoneE164], [scope, participantPhoneE164, '19995550123'], [scope, null, participantPhoneE164],
    [scope, participantPhoneE164, '155 55550123']] as const)
      expect(isWhatsAppPilotAllowed(s, p, d, 'message', env)).toBe(false);
  });
  it('test environment cannot bypass missing configuration', () => {
    expect(isWhatsAppPilotAllowed(scope, participantPhoneE164, participantPhoneE164, 'message', { NODE_ENV: 'test' })).toBe(false);
  });
  it('requires explicit effect permission independently of sender permission', () => {
    expect(isWhatsAppPilotAllowed(scope, participantPhoneE164, participantPhoneE164, 'call', env)).toBe(false);
    expect(isWhatsAppPilotAllowed(scope, participantPhoneE164, participantPhoneE164, 'message', {})).toBe(false);
  });
});
