import { describe, expect, it } from 'vitest';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

describe('loadDeploymentLine', () => {
  it('applies no line filter and owns legacy routes when nothing is configured', () => {
    expect(loadDeploymentLine({})).toEqual({ phoneNumberId: null, ownsLegacyRoutes: true });
    expect(loadDeploymentLine({ WHATSAPP_CLOUD_PHONE_NUMBER_ID: '  ' })).toEqual({ phoneNumberId: null, ownsLegacyRoutes: true });
  });
  it('reads the line and the legacy owner flag', () => {
    expect(loadDeploymentLine({ WHATSAPP_CLOUD_PHONE_NUMBER_ID: '1313661885166209', STUDYX_LEGACY_ROUTES_OWNER: 'false' }))
      .toEqual({ phoneNumberId: '1313661885166209', ownsLegacyRoutes: false });
    expect(loadDeploymentLine({ STUDYX_LEGACY_ROUTES_OWNER: 'true' }).ownsLegacyRoutes).toBe(true);
  });
});
