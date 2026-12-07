import { createPostSaleNarrativeGenerator, type PostSaleNarrativeClaim } from '@/shared/conversation/post-sale-generation';
import { STUDYX_AGENT_A_CANONICAL_PROMPT } from '@/shared/prompts/studyx-agent-a-canonical.generated';
export async function generatePostSaleNarrative(claimed: PostSaleNarrativeClaim, id: string, rejectionCode?: string, rejectedNarrative?: {intro:string;suggestion:string}) {
  return createPostSaleNarrativeGenerator({ claimed, id, advisorName: process.env.AGENT_A_ADVISOR_NAME ?? '',
    apiKey: process.env.DEEPSEEK_API_KEY, canonicalPrompt: STUDYX_AGENT_A_CANONICAL_PROMPT })(rejectionCode, rejectedNarrative);
}
