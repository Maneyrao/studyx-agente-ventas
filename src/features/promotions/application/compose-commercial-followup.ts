import { generateCommercialFollowupNarrative } from '@/shared/conversation/commercial-followup-generation';
import { type CommercialFollowupClaim } from '@/shared/conversation/commercial-followup-instructions';
import { STUDYX_AGENT_A_CANONICAL_PROMPT } from '@/shared/prompts/studyx-agent-a-canonical.generated';
import { resolveCanonicalPromptIdentityV1 } from '../../../../botpress-agent/src/prompts/agent-a-identity';
import { AGENT_A_DEEPSEEK_MODEL } from '../../../../botpress-agent/src/config/agent-a-model';

/** Same prompt and narrative schema as the Botpress trigger; transport ownership adds no sales rules. */
export async function composeCommercialFollowupNarrative(claim: CommercialFollowupClaim, transport: typeof fetch = fetch) {
  const identity = resolveCanonicalPromptIdentityV1(STUDYX_AGENT_A_CANONICAL_PROMPT, {
    advisor_name: process.env.AGENT_A_ADVISOR_NAME ?? 'Emma', academy_name: claim.academy_name, website: null, instagram: null,
  });
  if (identity.unresolved.length || !process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('COMMERCIAL_FOLLOWUP_IDENTITY_OR_MODEL_MISSING');
  return generateCommercialFollowupNarrative(claim,{canonicalPrompt:identity.prompt,model:AGENT_A_DEEPSEEK_MODEL,apiKey:process.env.DEEPSEEK_API_KEY.trim(),transport});
}
