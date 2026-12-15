import { z } from 'zod';
import { logger } from '@/lib/observability/structured-log';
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
export type WhatsAppPilotScopeInspection =
  | { status: 'unset'; scope: null; reason: null }
  | { status: 'valid'; scope: WhatsAppPilotScope; reason: null }
  | { status: 'invalid'; scope: null; reason: 'JSON_PARSE' | 'DUPLICATE_KEYS' | 'SCHEMA' | 'FLAG_INVALID' | 'MODE_FLAG_MISMATCH' };
/** Distinguishes "never configured" from "configured but broken". Reasons never carry config values. */
export function inspectWhatsAppPilotScope(env: Readonly<Record<string, string | undefined>> = process.env): WhatsAppPilotScopeInspection {
  const raw = env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON ?? '';
  if (raw.trim() === '') return { status: 'unset', scope: null, reason: null };
  const invalid = (reason: Extract<WhatsAppPilotScopeInspection, { status: 'invalid' }>['reason']) => ({ status: 'invalid', scope: null, reason }) as const;
  let value: unknown;
  try {
    const keys = [...raw.matchAll(/("(?:\\.|[^"\\])*")\s*:/gu)].map(match => JSON.parse(match[1]) as string);
    if (new Set(keys).size !== keys.length) return invalid('DUPLICATE_KEYS');
    value = JSON.parse(raw);
  } catch { return invalid('JSON_PARSE'); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) return invalid('SCHEMA');
  const flag = env.STUDYX_WHATSAPP_PUBLIC_ENABLED;
  if (flag !== undefined && flag !== 'true' && flag !== 'false') return invalid('FLAG_INVALID');
  if (('mode' in parsed.data) !== (flag === 'true')) return invalid('MODE_FLAG_MISMATCH');
  return { status: 'valid', scope: parsed.data, reason: null };
}
const loggedInvalid = new Set<string>();
export function resetWhatsAppPilotScopeLogDedupe() { loggedInvalid.clear(); }
/** Opening a channel requires both an explicit public scope and an independent opt-in. */
export function loadWhatsAppPilotScope(env: Readonly<Record<string, string | undefined>> = process.env): WhatsAppPilotScope | null {
  const inspected = inspectWhatsAppPilotScope(env);
  if (inspected.status === 'invalid' && !loggedInvalid.has(inspected.reason)) {
    loggedInvalid.add(inspected.reason);
    logger.error({ event: 'config.invalid', setting: 'STUDYX_WHATSAPP_PILOT_SCOPE_JSON', reason: inspected.reason });
  }
  return inspected.scope;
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
