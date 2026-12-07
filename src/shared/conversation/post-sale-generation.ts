import { z } from 'zod';
import { AGENT_A_DEEPSEEK_MODEL } from '../../../botpress-agent/src/config/agent-a-model';
import { resolveCanonicalPromptIdentityV1 } from '../../../botpress-agent/src/prompts/agent-a-identity';
import { buildPostSaleInstructions, fallbackPostSaleNarrative, type PostSaleMode } from './post-sale-instructions';
const Narrative = z.object({ intro: z.string().min(1).max(500), suggestion: z.string().max(180) }).strict();
type TurnEvidenceEvent = { event_id: string; kind: string; data: Record<string, unknown> };
export type PostSaleNarrativeClaim = PostSaleMode & { academy_name: string; history: Array<{direction:string;content:string}> };
function responseText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as {
    output_text?: unknown
    output?: Array<{ content?: Array<{ type?: unknown; text?: unknown }> }>
  }
  if (typeof record.output_text === 'string') return record.output_text
  const parts = record.output?.flatMap(item => item.content ?? [])
    .filter(item => item.type === 'output_text' && typeof item.text === 'string')
    .map(item => String(item.text)) ?? []
  return parts.length > 0 ? parts.join('') : null
}

export function createPostSaleNarrativeGenerator({ claimed, id, advisorName, apiKey, canonicalPrompt: STUDYX_AGENT_A_CANONICAL_PROMPT, fetchImpl = fetch }: {claimed:PostSaleNarrativeClaim;id:string;advisorName:string;apiKey?:string;canonicalPrompt:string;fetchImpl?:typeof fetch}) {
  return async (rejectionCode?: string, rejectedNarrative?: z.infer<typeof Narrative>) => {
      const events: TurnEvidenceEvent[] = []
      const capture = (kind: string, data: Record<string, unknown>) => events.push({ event_id: crypto.randomUUID(), kind, data })
      capture('generation_started', { route: 'post_sale', rejection_code: rejectionCode ?? null })
    let narrative: z.infer<typeof Narrative>
    let usedFallback = false
    try {
      const identity = resolveCanonicalPromptIdentityV1(STUDYX_AGENT_A_CANONICAL_PROMPT, {
        advisor_name: advisorName,
        academy_name: claimed.academy_name,
        website: null,
        instagram: null,
      })
      if (identity.unresolved.length > 0 || !apiKey) {
        throw new Error('POST_SALE_IDENTITY_OR_MODEL_MISSING')
      }
      const response = await fetchImpl('https://api.deepseek.com/responses', {
        method: 'POST',
        signal: AbortSignal.timeout(6_000),
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: AGENT_A_DEEPSEEK_MODEL,
          instructions: buildPostSaleInstructions(identity.prompt, claimed)
            + (rejectionCode ? `\n<turn_rejection>${JSON.stringify({ subject: 'post_sale_narrative', code: rejectionCode, rejected_narrative: rejectedNarrative })}</turn_rejection>\nReescribe la respuesta completa corrigiendo únicamente el hecho o requisito rechazado; conserva tu voz. No afirmes efectos nuevos.` : ''),
          input: JSON.stringify(claimed),
          reasoning: { effort: 'none' },
          temperature: 0.3,
          stream: false,
          max_output_tokens: 350,
          text: { format: { type: 'json_schema', name: 'studyx_post_sale', schema: {
            type: 'object', additionalProperties: false, required: ['intro', 'suggestion'],
            properties: {
              intro: { type: 'string', minLength: 1, maxLength: 500 },
              suggestion: { type: 'string', maxLength: 180 },
            },
          } } },
        }),
      })
      if (!response.ok) throw new Error(`POST_SALE_MODEL_HTTP_${response.status}`)
      const raw = responseText(await response.json())
      capture('model_raw', { raw_content: raw, model: AGENT_A_DEEPSEEK_MODEL, status: response.status })
      if (!raw) throw new Error('POST_SALE_MODEL_EMPTY')
      narrative = Narrative.parse(JSON.parse(raw))
    } catch (error) {
      capture('generation_failed', { code: error instanceof Error ? error.message : 'UNKNOWN_ERROR' })
      // Verified payment/access is transactional and must not depend on model
      // availability. The fallback contains no identity, URL or credential;
      // those immutable values are still appended and authorized by backend.
      narrative = fallbackPostSaleNarrative(claimed)
      usedFallback = true
      console.warn(JSON.stringify({ event: 'studyx.post_sale.fallback', notification_id: id, reason: 'MODEL_UNAVAILABLE' }))
    }
      capture('post_sale_narrative', { narrative, used_fallback: usedFallback })
      return { narrative, usedFallback, events }
    }
}
