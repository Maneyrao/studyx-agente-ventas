import { vi } from 'vitest';
import type { WhatsAppScope } from '@/features/messaging/ports/whatsapp-route';

// Keep fixtures explicit even before the isolation runtime is integrated. No
// wildcard, test-mode switch, or default effect list can grant pilot access.
type PilotEffect = 'turn' | 'message' | 'media' | 'call' | 'payment'
  | 'enrollment' | 'post_sale' | 'followup' | 'projection';
export function stubWhatsAppPilotFixture(scope: WhatsAppScope, participantPhoneE164: string,
  allowedEffects: readonly [PilotEffect, ...PilotEffect[]]) {
  if (!/^\+[1-9][0-9]{7,14}$/u.test(participantPhoneE164)) throw new Error('INVALID_FIXTURE_PARTICIPANT');
  vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({
    ...scope, participantPhoneE164, allowedEffects,
  }));
}
