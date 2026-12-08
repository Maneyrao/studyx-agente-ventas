import { z } from 'zod';
import type { WhatsAppScope } from '../ports/whatsapp-route';

export const stabilizationBlocks = ['calls', 'commerce', 'post_turn', 'media_recovery'] as const;
export type StabilizationBlock = typeof stabilizationBlocks[number];
const schema = z.object({
  workspaceId: z.string().uuid(),
  wabaId: z.string().regex(/^[0-9]+$/u),
  phoneNumberId: z.string().regex(/^[0-9]+$/u),
  participantPhoneE164: z.string().regex(/^\+[1-9][0-9]{7,14}$/u),
  enabledAt: z.string().datetime({ offset: true }),
  blocks: z.array(z.enum(stabilizationBlocks)).min(1).refine(v => new Set(v).size === v.length),
}).strict();

/** Separate from the public channel selector: opening a fix never narrows public ingress. */
export function loadWhatsAppStabilizationScope(environment: Readonly<Record<string, string | undefined>> = process.env) {
  try {
    const raw = environment.STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON ?? '';
    const keys = [...raw.matchAll(/("(?:\\.|[^"\\])*")\s*:/gu)].map(match => JSON.parse(match[1]) as string);
    if (new Set(keys).size !== keys.length) return null;
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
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
    && input.participantPhoneE164 === config.participantPhoneE164
    && Number.isFinite(at) && at >= Date.parse(config.enabledAt) && at <= Date.now();
}
