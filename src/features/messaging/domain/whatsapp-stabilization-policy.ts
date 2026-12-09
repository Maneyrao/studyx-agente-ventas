import { loadWhatsAppPilotScope, matchesWhatsAppChannel } from './whatsapp-pilot-policy';
import { z } from 'zod';
import type { WhatsAppScope } from '../ports/whatsapp-route';

export const stabilizationBlocks = ['calls', 'commerce', 'post_turn', 'media_recovery'] as const;
export type StabilizationBlock = typeof stabilizationBlocks[number];
const phone = z.string().regex(/^\+[1-9][0-9]{7,14}$/u).refine(value => !value.startsWith('+999'));
const base = z.object({
  workspaceId: z.string().uuid(),
  wabaId: z.string().regex(/^[0-9]+$/u),
  phoneNumberId: z.string().regex(/^[0-9]+$/u),
  enabledAt: z.string().datetime({ offset: true }),
  blocks: z.array(z.enum(stabilizationBlocks)).min(1).refine(v => new Set(v).size === v.length),
}).strict();

const schema = z.union([
  base.extend({ participantPhoneE164: phone }).strict(),
  base.extend({ mode: z.literal('public') }).strict(),
]);
export function matchesStabilizationParticipant(config: z.infer<typeof schema>, participant: string) {
  return phone.safeParse(participant).success && ('mode' in config || participant === config.participantPhoneE164);
}

/** Separate from the public channel selector: opening a fix never narrows public ingress. */
export function loadWhatsAppStabilizationScope(environment: Readonly<Record<string, string | undefined>> = process.env) {
  try {
    const raw = environment.STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON ?? '';
    const keys = [...raw.matchAll(/("(?:\\.|[^"\\])*")\s*:/gu)].map(match => JSON.parse(match[1]) as string);
    if (new Set(keys).size !== keys.length) return null;
    const parsed = schema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if ('mode' in parsed.data) {
      const channel = loadWhatsAppPilotScope(environment);
      if (environment.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true' || !channel || !('mode' in channel)
        || !matchesWhatsAppChannel(channel, parsed.data) || !channel.allowedEffects.includes('turn')) return null;
      const effects = channel.allowedEffects;
      const blocks = parsed.data.blocks.filter(block => {
        switch (block) {
          case 'calls': return effects.includes('call');
          case 'commerce': return effects.includes('message');
          case 'post_turn': return effects.includes('projection') || effects.includes('followup');
          case 'media_recovery': return effects.includes('media');
        }
      });
      if (!blocks.length) return null;
      return { ...parsed.data, blocks };
    }
    return parsed.data;
  } catch { return null; }
}

/** Historical evidence may be recorded; only a new, scoped operation may gain a continuation. */
export function stabilizationOperationAllowed(input: {
  scope: WhatsAppScope; participantPhoneE164: string; block: StabilizationBlock;
  operationCreatedAt: Date | string;
}, environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const config = loadWhatsAppStabilizationScope(environment);
  const at = new Date(input.operationCreatedAt).getTime();
  return !!config && config.workspaceId === input.scope.workspaceId && config.wabaId === input.scope.wabaId
    && config.phoneNumberId === input.scope.phoneNumberId && config.blocks.includes(input.block)
    && matchesStabilizationParticipant(config, input.participantPhoneE164)
    && (input.block !== 'post_turn' || !('mode' in config) || loadWhatsAppPilotScope(environment)?.allowedEffects.includes('projection') === true)
    && Number.isFinite(at) && at >= Date.parse(config.enabledAt) && at <= Date.now();
}
