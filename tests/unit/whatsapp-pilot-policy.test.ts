import { describe, expect, it, vi } from 'vitest';
import { inspectWhatsAppPilotScope, isWhatsAppPilotAllowed, loadWhatsAppPilotScope, resetWhatsAppPilotScopeLogDedupe } from '@/features/messaging/domain/whatsapp-pilot-policy';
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

describe('explicit public channel', () => {
  const channel = { ...scope, mode: 'public', allowedEffects: ['turn', 'message', 'media'] };
  const enabled = { STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(channel), STUDYX_WHATSAPP_PUBLIC_ENABLED: 'true' };
  it('requires matching opt-ins and rejects mixed policies', () => {
    for (const flag of [undefined, 'false', '', '1']) {
      expect(loadWhatsAppPilotScope({ ...enabled, STUDYX_WHATSAPP_PUBLIC_ENABLED: flag })).toBeNull();
    }
    for (const value of [config, { ...channel, participantPhoneE164 }, { ...channel, mode: '*' }, { ...channel, workspaceId: 'studyx' }]) {
      expect(loadWhatsAppPilotScope({ ...enabled, STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(value) })).toBeNull();
    }
  });
  it('binds each reply to its own sender, channel and enabled effect', () => {
    for (const who of ['15555550123', '5491100000000']) {
      expect(isWhatsAppPilotAllowed(scope, who, '+' + who, 'message', enabled)).toBe(true);
      expect(isWhatsAppPilotAllowed(scope, who, who, 'payment', enabled)).toBe(false);
      expect(isWhatsAppPilotAllowed({ ...scope, phoneNumberId: '777' }, who, who, 'message', enabled)).toBe(false);
    }
    for (const bad of [null, '123', '*', 'not a phone']) expect(isWhatsAppPilotAllowed(scope, bad, bad, 'message', enabled)).toBe(false);
    expect(isWhatsAppPilotAllowed(scope, '15555550123', '5491100000000', 'message', enabled)).toBe(false);
  });
});

describe('invalid scope config is observable (C-01/C-16)', () => {
  it('reports unset, valid and invalid without leaking values', () => {
    expect(inspectWhatsAppPilotScope({}).status).toBe('unset');
    expect(inspectWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: '  ' }).status).toBe('unset');
    expect(inspectWhatsAppPilotScope(env)).toMatchObject({ status: 'valid' });
    const bad = inspectWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: '{"secret-value":' });
    expect(bad).toMatchObject({ status: 'invalid', scope: null, reason: 'JSON_PARSE' });
    expect(JSON.stringify(bad)).not.toContain('secret-value');
    expect(inspectWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify({ ...config, extra: 1 }) }).reason).toBe('SCHEMA');
    expect(inspectWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(config), STUDYX_WHATSAPP_PUBLIC_ENABLED: 'true' }).reason).toBe('MODE_FLAG_MISMATCH');
  });
  it('logs config.invalid once per reason with no values', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    resetWhatsAppPilotScopeLogDedupe();
    loadWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: '{"secret-value":' });
    loadWhatsAppPilotScope({ STUDYX_WHATSAPP_PILOT_SCOPE_JSON: '{"secret-value":' });
    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0][0]);
    expect(line).toContain('config.invalid');
    expect(line).not.toContain('secret-value');
    spy.mockRestore();
  });
});
