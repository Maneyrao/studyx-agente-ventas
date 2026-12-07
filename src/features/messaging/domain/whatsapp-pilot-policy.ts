import { z } from 'zod';
import type { WhatsAppScope } from '../ports/whatsapp-route';
export const pilotEffects = ['turn', 'message', 'media', 'call', 'payment', 'enrollment', 'post_sale', 'followup', 'projection'] as const;
export type WhatsAppPilotEffect = typeof pilotEffects[number];
const fullPhone = z.string().regex(/^\+[1-9][0-9]{7,14}$/u);
const account = z.object({
  workspaceId: z.string().uuid(), wabaId: z.string().regex(/^[0-9]+$/u),
  phoneNumberId: z.string().regex(/^[0-9]+$/u),
  allowedEffects: z.array(z.enum(pilotEffects)).min(1).refine(v => new Set(v).size === v.length),
}).strict();
const schema = z.union([
  account.extend({ participantPhoneE164: fullPhone }).strict(),
  account.extend({ mode: z.literal('public') }).strict(),
]);
export type WhatsAppPilotScope = z.infer<typeof schema>;
/** Opening a channel requires both an explicit public scope and an independent opt-in. */
export function loadWhatsAppPilotScope(env: Readonly<Record<string, string | undefined>> = process.env): WhatsAppPilotScope | null {
  try {
    const raw = env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON ?? '';
    const keys = [...raw.matchAll(/("(?:\\.|[^"\\])*")\s*:/gu)].map(match => JSON.parse(match[1]) as string);
    if (new Set(keys).size !== keys.length) return null;
    const parsed = schema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const flag = env.STUDYX_WHATSAPP_PUBLIC_ENABLED;
    if (flag !== undefined && flag !== 'true' && flag !== 'false') return null;
    if (('mode' in parsed.data) !== (flag === 'true')) return null;
    return parsed.data;
  } catch { return null; }
}
export function matchesWhatsAppChannel(config: WhatsAppPilotScope, scope: WhatsAppScope): boolean {
  return config.workspaceId === scope.workspaceId && config.wabaId === scope.wabaId
    && config.phoneNumberId === scope.phoneNumberId;
}
export function isWhatsAppPilotAllowed(scope: WhatsAppScope, participant: unknown, destination: unknown, effect: WhatsAppPilotEffect,
  env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const config = loadWhatsAppPilotScope(env);
  const normalize = (value: unknown) => typeof value === 'string' && /^\+?[1-9][0-9]{7,14}$/u.test(value) ? value.replace(/^\+/u, '') : null;
  const sender = normalize(participant);
  return !!config && matchesWhatsAppChannel(config, scope) && config.allowedEffects.includes(effect)
    && sender !== null && sender === normalize(destination)
    && ('mode' in config || sender === config.participantPhoneE164.slice(1));
}
