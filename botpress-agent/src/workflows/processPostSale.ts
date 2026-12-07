import { createTurnEvidenceJournal, isTurnEvidencePersistenceError, TurnEvidencePersistenceError } from '../lib/observability/turn-evidence'
import { persistTurnEvidence } from '../lib/observability/persist-turn-evidence'
import { Workflow, configuration, secrets, z } from '@botpress/runtime'
import { requestStudyxJson } from '../utils/http'
import { createPostSaleNarrativeGenerator } from '../../../src/shared/conversation/post-sale-generation'
import { STUDYX_AGENT_A_CANONICAL_PROMPT } from '../prompts/studyx-agent-a-canonical.generated'
import { fallbackPostSaleNarrative, PostSaleClaimSchema, usesPostSaleAccessTemplate } from '../utils/post-sale-instructions'

const Delivery = z.object({
  outcome: z.string(),
  reason: z.string().optional(),
})

export const processPostSale = new Workflow({
  name: 'processPostSale',
  input: z.object({ notification_id: z.string().uuid(), conversation_id: z.string().min(1), dispatch_token: z.string().uuid().optional() }) as any,
  output: z.object({ outcome: z.string(), workflow_id: z.string().optional(), evidence_location: z.string().optional() }) as any,
  state: z.object({ trace_id: z.string().uuid().nullable().default(null),
    evidence_review: z.unknown().nullable().default(null) }) as any,
  timeout: '24h',
  handler: async ({ input, state, step, workflow, client }) => {
    const id = input.notification_id
    const conversationId = input.conversation_id
    const traceId = state.trace_id ?? crypto.randomUUID()
    state.trace_id = traceId
    const requireEvidenceReview = async (evidence_location = 'cached generate-post-sale step output.events and output.narrative') => {
      state.evidence_review = { workflow_id: workflow.id, notification_id: id,
        reason: 'TURN_EVIDENCE_UNAVAILABLE', evidence_location }
      try { await client.updateWorkflow({ id: workflow.id, tags: { studyxEvidenceReview: 'true' } }) }
      catch { console.info(JSON.stringify({ event: 'studyx.post_sale.evidence_review_tag_failed', workflow_id: workflow.id })) }
      return { outcome: 'evidence_review_required', workflow_id: workflow.id, evidence_location }
    }
    const claimed = await step('claim-post-sale', () => requestStudyxJson({ path: `/api/agent/post-sale/${id}/claim`,
      body: { botpress_conversation_id: conversationId, ...(input.dispatch_token ? { dispatch_token: input.dispatch_token } : {}) }, traceId, idempotencyKey: `post-sale-claim:${id}:${input.dispatch_token ?? 'legacy'}`, responseSchema: PostSaleClaimSchema }), { maxAttempts: 1 })
    if (!claimed.claimed) return { outcome: 'not_claimed' }
    if (usesPostSaleAccessTemplate(claimed)) {
      // Credentials and exact template stay entirely in the backend. The
      // workflow caches only its delivery receipt, never model prose or secrets.
      let delivery: z.infer<typeof Delivery>
      try {
        delivery = await step('deliver-post-sale-template', () => requestStudyxJson({
          path: `/api/agent/post-sale/${id}/deliver`,
          body: { claim_token: claimed.claim_token, botpress_conversation_id: conversationId },
          traceId, idempotencyKey: `post-sale-deliver:${id}:${claimed.claim_token}`, responseSchema: Delivery,
        }), { maxAttempts: 1 })
      } catch {
        await requestStudyxJson({ path: `/api/agent/post-sale/${id}/release`,
          body: { claim_token: claimed.claim_token }, traceId,
          idempotencyKey: `post-sale-release:${id}:${claimed.claim_token}`,
          responseSchema: z.object({ outcome: z.string() }),
        })
        return { outcome: 'released' }
      }
      const receipt = await step('evidence-event-post-sale-template-receipt', async () => ({
        event_id: crypto.randomUUID(), kind: 'post_sale_template_receipt',
        data: { delivery_mode: 'access_template', receipt: delivery },
      }), { maxAttempts: 1 })
      try {
        await persistTurnEvidence({ subject_type: 'post_sale', subject_id: id, trace_id: traceId }, receipt)
      } catch {
        return requireEvidenceReview('cached deliver-post-sale-template output and evidence-event-post-sale-template-receipt')
      }
      if (delivery.outcome === 'invalid_content') {
        await requestStudyxJson({ path: `/api/agent/post-sale/${id}/release`,
          body: { claim_token: claimed.claim_token }, traceId,
          idempotencyKey: `post-sale-release:${id}:${claimed.claim_token}`,
          responseSchema: z.object({ outcome: z.string() }),
        })
        return { outcome: 'released' }
      }
      return { outcome: delivery.outcome }
    }
    // Model output and failures are cached by the durable runtime BEFORE any
    // diagnostic HTTP write. Replaying persistence cannot regenerate prose.
    const generateNarrative = createPostSaleNarrativeGenerator({ claimed, id, advisorName: typeof configuration.agentAAdvisorName === 'string' ? configuration.agentAAdvisorName : '', apiKey: secrets.DEEPSEEK_API_KEY, canonicalPrompt: STUDYX_AGENT_A_CANONICAL_PROMPT })
    const generated = await step('generate-post-sale', () => generateNarrative(), { maxAttempts: 1 })
    let { narrative, usedFallback } = generated
    const subject = { subject_type: 'post_sale' as const, subject_id: id, trace_id: traceId }
    const journal = createTurnEvidenceJournal(event => persistTurnEvidence(subject, event), generated.events)
    try { await journal.flush() } catch { return requireEvidenceReview() }
    const recordStage = async (kind: string, data: Record<string, unknown>) => {
      const event = await step(`evidence-event-${kind}`, async () => ({ event_id: crypto.randomUUID(), kind, data }), { maxAttempts: 1 })
      try { await persistTurnEvidence(subject, event) } catch { throw new TurnEvidencePersistenceError() }
    }
    try {
      let delivery = await step('deliver-post-sale', () => requestStudyxJson({ path: `/api/agent/post-sale/${id}/deliver`,
        body: { claim_token: claimed.claim_token, botpress_conversation_id: conversationId, narrative },
        traceId, idempotencyKey: `post-sale-deliver:${id}:${claimed.claim_token}`, responseSchema: Delivery,
      }), { maxAttempts: 1 })
      await recordStage('post_sale_primary_receipt', { receipt: delivery })
      if (delivery.outcome === 'invalid_content' && !usedFallback) {
        console.warn(JSON.stringify({ event: 'studyx.post_sale.content_rejected', notification_id: id,
          reason: delivery.reason ?? 'POST_SALE_CONTENT_INVALID' }))
        const repaired = await step('repair-post-sale', () => generateNarrative(delivery.reason ?? 'POST_SALE_CONTENT_INVALID', narrative), { maxAttempts: 1 })
        const repairJournal = createTurnEvidenceJournal(event => persistTurnEvidence(subject, event), repaired.events)
        await repairJournal.flush()
        narrative = repaired.narrative
        usedFallback = repaired.usedFallback
        delivery = await step('deliver-post-sale-repair', () => requestStudyxJson({
          path: `/api/agent/post-sale/${id}/deliver`,
          body: { claim_token: claimed.claim_token, botpress_conversation_id: conversationId, narrative },
          traceId, idempotencyKey: `post-sale-deliver:${id}:${claimed.claim_token}`, responseSchema: Delivery,
        }), { maxAttempts: 1 })
        await recordStage('post_sale_repair_receipt', { receipt: delivery, narrative, used_fallback: usedFallback })
      }
      if (delivery.outcome === 'invalid_content' && !usedFallback) {
        console.warn(JSON.stringify({
          event: 'studyx.post_sale.content_rejected', notification_id: id,
          reason: delivery.reason ?? 'POST_SALE_CONTENT_INVALID',
        }))
        narrative = fallbackPostSaleNarrative(claimed)
        usedFallback = true
        delivery = await step('deliver-post-sale-fallback', () => requestStudyxJson({ path: `/api/agent/post-sale/${id}/deliver`,
          body: { claim_token: claimed.claim_token, botpress_conversation_id: conversationId, narrative },
          traceId, idempotencyKey: `post-sale-deliver:${id}:${claimed.claim_token}`,
          responseSchema: Delivery,
        }), { maxAttempts: 1 })
      }
      await recordStage('post_sale_final_receipt', { receipt: delivery, narrative, used_fallback: usedFallback })
      if (delivery.outcome === 'invalid_content') {
        console.warn(JSON.stringify({
          event: 'studyx.post_sale.safe_fallback_rejected', notification_id: id,
          reason: delivery.reason ?? 'POST_SALE_CONTENT_INVALID',
        }))
        throw new Error('POST_SALE_SAFE_FALLBACK_INVALID')
      }
      return { outcome: delivery.outcome }
    } catch (error) {
      if (isTurnEvidencePersistenceError(error)) return requireEvidenceReview()
      await requestStudyxJson({ path: `/api/agent/post-sale/${id}/release`,
        body: { claim_token: claimed.claim_token }, traceId, idempotencyKey: `post-sale-release:${id}:${claimed.claim_token}`,
        responseSchema: z.object({ outcome: z.string() }),
      })
      console.warn(JSON.stringify({ event: 'studyx.post_sale.retry', notification_id: id }))
      return { outcome: 'released' }
    }
  },
})
