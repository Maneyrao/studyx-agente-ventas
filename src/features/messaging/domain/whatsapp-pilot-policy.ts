import { z } from 'zod';
import type { WhatsAppScope } from '../ports/whatsapp-route';
export const pilotEffects = ['turn', 'message', 'media', 'call', 'payment', 'enrollment', 'post_sale', 'followup', 'projection'] as const;
export type WhatsAppPilotEffect = typeof pilotEffects[number];
const fullPhone = z.string().regex(/^\+[1-9][0-9]{7,14}$/u);
const schema = z.object({
  workspaceId: z.string().uuid(), wabaId: z.string().regex(/^[0-9]+$/u),
  phoneNumberId: z.string().regex(/^[0-9]+$/u), participantPhoneE164: fullPhone,
  allowedEffects: z.array(z.enum(pilotEffects)).min(1).refine(v => new Set(v).size === v.length),
}).strict();
export type WhatsAppPilotScope = z.infer<typeof schema>;
/** A single exact account/participant, never a suffix/list wildcard or test-mode bypass. */
export function loadWhatsAppPilotScope(env: Readonly<Record<string, string | undefined>> = process.env): WhatsAppPilotScope | null {
  try {
    const raw = env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON ?? '';
    const keys = [...raw.matchAll(/("(?:\\.|[^"\\])*")\s*:/gu)].map(match => JSON.parse(match[1]) as string);
    if (new Set(keys).size !== keys.length) return null;
    const parsed = schema.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : null;
  } catch { return null; }
}
export function isWhatsAppPilotAllowed(scope: WhatsAppScope, participant: unknown, destination: unknown, effect: WhatsAppPilotEffect,
  env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const config = loadWhatsAppPilotScope(env);
  const normalize = (value: unknown) => typeof value === 'string' && /^\+?[1-9][0-9]{7,14}$/u.test(value) ? value.replace(/^\+/u, '') : null;
  return !!config && config.workspaceId === scope.workspaceId && config.wabaId === scope.wabaId
    && config.phoneNumberId === scope.phoneNumberId && normalize(participant) === config.participantPhoneE164.slice(1)
    && normalize(destination) === config.participantPhoneE164.slice(1) && config.allowedEffects.includes(effect);
}
