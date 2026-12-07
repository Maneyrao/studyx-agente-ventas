import { generateCommercialFollowupNarrative, executeCommercialFollowup } from '../../../src/shared/conversation/commercial-followup-generation'
import { Trigger, configuration, secrets, z } from '@botpress/runtime'
import { requestStudyxJson } from '../utils/http'
import { AGENT_A_DEEPSEEK_MODEL } from '../config/agent-a-model'
import { STUDYX_AGENT_A_CANONICAL_PROMPT } from '../prompts/studyx-agent-a-canonical.generated'
import { resolveCanonicalPromptIdentityV1 } from '../prompts/agent-a-identity'
import {
  CommercialFollowupClaimSchema,
} from '../utils/commercial-followup-instructions'

const Delivery = z.object({ outcome: z.string(), reason: z.string().optional() })

export default new Trigger({
  name: 'onStudyxCommercialFollowup',
  events: ['studyxCommercialFollowup'],
  handler: async ({ event }) => {
    const id = event.payload.followup_id
    const conversationId = event.conversationId
    if (!conversationId) return
    const traceId = crypto.randomUUID()
    const claimed = CommercialFollowupClaimSchema.parse(await requestStudyxJson({
      path: `/api/agent/commercial-followups/${id}/claim`,
      body: { botpress_conversation_id: conversationId, provider_event_id: event.id },
      traceId,
      idempotencyKey: `commercial-followup-claim:${id}:${event.id}`,
      // HTTP uses native Zui; the shared real schema validates immediately above.
      responseSchema: z.unknown(),
    }))
    if (!claimed.claimed) return

    try {
      await executeCommercialFollowup({claim:claimed,
        generate:async()=>{
          const identity=resolveCanonicalPromptIdentityV1(STUDYX_AGENT_A_CANONICAL_PROMPT,{
            advisor_name:typeof configuration.agentAAdvisorName==='string'?configuration.agentAAdvisorName:'',
            academy_name:claimed.academy_name,website:null,instagram:null,
          })
          if(identity.unresolved.length>0 || !secrets.DEEPSEEK_API_KEY) throw new Error('COMMERCIAL_FOLLOWUP_IDENTITY_OR_MODEL_MISSING')
          return generateCommercialFollowupNarrative(claimed,{canonicalPrompt:identity.prompt,model:AGENT_A_DEEPSEEK_MODEL,apiKey:secrets.DEEPSEEK_API_KEY})
        },
        deliver:async(narrative,fallback)=>Delivery.parse(await requestStudyxJson({
          path:`/api/agent/commercial-followups/${id}/deliver`,
          body:{claim_token:claimed.claim_token,botpress_conversation_id:conversationId,narrative},traceId,
          idempotencyKey:`commercial-followup-deliver${fallback?'-fallback':''}:${id}:${claimed.claim_token}`,responseSchema:Delivery,
        })),
        onFallback:()=>console.warn(JSON.stringify({event:'studyx.commercial_followup.fallback',followup_id:id})),
      })
    } catch {
      await requestStudyxJson({
        path: `/api/agent/commercial-followups/${id}/release`,
        body: { claim_token: claimed.claim_token },
        traceId,
        idempotencyKey: `commercial-followup-release:${id}:${claimed.claim_token}`,
        responseSchema: z.object({ outcome: z.string() }),
      })
      console.warn(JSON.stringify({ event: 'studyx.commercial_followup.retry', followup_id: id }))
    }
  },
})
