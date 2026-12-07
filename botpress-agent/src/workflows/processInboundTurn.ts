import { runAgentATurn } from '../../../src/features/orchestration/application/run-agent-a-turn'

import { createTurnEvidenceJournal, isTurnEvidencePersistenceError } from '../lib/observability/turn-evidence'
import { summarizeProviderError } from '../lib/observability/provider-error-summary'
import { persistTurnEvidence } from '../lib/observability/persist-turn-evidence'
import { getOrCreateEvidenceWorkflow } from '../lib/observability/evidence-workflow'




import { scheduleTurnRecovery } from '../actions/scheduleTurnRecovery'

import { captureContactProfile } from '../actions/captureContactProfile'

import { Autonomous, Workflow, actions as runtimeActions, configuration, context, secrets, z } from '@botpress/runtime'
import { claimBatch } from '../actions/claimBatch'
import { commitDecision as commitDecisionUnobserved } from '../actions/commitDecision'
import { dispatchCall } from '../actions/dispatchCall'
import { flushLeadProjection } from '../actions/flushLeadProjection'
import { ingestTurn } from '../actions/ingestTurn'
import { synchronizeConversationInbound } from '../lib/inbound/sync-conversation-inbound'
import { analyzeImage } from '../actions/analyzeImage'
import { planConversation } from '../actions/planConversation'
import { reportDelivery } from '../actions/reportDelivery'
import { authorizeOutboundContinuation } from '../actions/authorizeOutboundContinuation'
import { persistDeliveryReportDurably, type PendingDeliveryReport } from '../lib/delivery/durable-delivery-report'
import { transcribeAudio } from '../actions/transcribeAudio'
import { ClaimedTurnSchema, DecisionSchema, InboundEnvelopeSchema, ProcessingStateSchema, WorkflowInputSchema, WorkflowResultSchema, type ClaimedTurn, type IngestResponse, type WorkflowResult } from '../schemas/contracts'

import { requestStudyxJson, StudyxHttpError } from '../utils/http'


import { verifyAuthorizedEgressPortable } from '../utils/authorized-egress'

















import { courseProgramChannelsV1 } from '../../../src/shared/catalog/course-programs'




import { ComposedNarrativeV1Schema } from '../schemas/conversation-pipeline'




import { evaluateWhatsAppCanarySend } from '../channels/whatsapp.channel'
import { settleWhatsAppTypingStartV1, settleWhatsAppTypingStopV1 } from '../lib/channels/whatsapp-typing-presence'


// ADK 2.0.6 exposes integration actions at runtime, while its generated
// aggregate declaration can omit the alias in mixed workspace typechecks.
type WhatsappRuntimeActions = {
  startTypingIndicator(input: {
    conversationId: string
    messageId: string
    timeout?: number
  }): Promise<Record<string, never>>
  stopTypingIndicator(input: {
    conversationId: string
    messageId: string
  }): Promise<Record<string, never>>
}

const getWhatsappRuntimeActions = (): WhatsappRuntimeActions => (runtimeActions as typeof runtimeActions & {
  whatsapp: {
    startTypingIndicator(input: {
      conversationId: string
      messageId: string
      timeout?: number
    }): Promise<Record<string, never>>
    stopTypingIndicator(input: {
      conversationId: string
      messageId: string
    }): Promise<Record<string, never>>
  }
}).whatsapp

type BotpressActionClient = {
  callAction(input: {
    type: 'whatsapp:startTypingIndicator' | 'whatsapp:stopTypingIndicator'
    input: { conversationId: string; messageId: string }
  }): Promise<unknown>
}

/**
 * The integration action proxy can fail after a bot is copied across
 * workspaces even though the destination integration itself is healthy.
 * The bot-scoped client resolves the action against the destination bot and
 * is the same path verified by the production canary. Keep the runtime proxy
 * only as a compatibility fallback for local/emulated runtimes.
 */
function whatsappTypingActionsV1(client: unknown): WhatsappRuntimeActions {
  const actionClient = client as Partial<BotpressActionClient>
  if (typeof actionClient.callAction === 'function') {
    return {
      startTypingIndicator: async ({ conversationId, messageId }) => {
        await actionClient.callAction!({
          type: 'whatsapp:startTypingIndicator',
          input: { conversationId, messageId },
        })
        return {}
      },
      stopTypingIndicator: async ({ conversationId, messageId }) => {
        await actionClient.callAction!({
          type: 'whatsapp:stopTypingIndicator',
          input: { conversationId, messageId },
        })
        return {}
      },
    }
  }
  return getWhatsappRuntimeActions()
}

/**
 * One inbound turn, end to end.
 *
 *   Telegram → normalize → /ingest → sleep until due_at → /claim
 *            → prompt from the claimed context only → Decision v3
 *            → /decision → at most one createMessage → /delivery
 *
 * Three properties this file is responsible for, and the reason each exists:
 *
 * 1. **Nothing happens before the claim.** A workflow that loses the claim
 *    stops right there: no model call, no send, no cost. Three fast messages
 *    open one window and produce one answer, because the window — not this
 *    workflow — decides when a turn is ready.
 *
 * 2. **The prompt is exactly the claimed context.** Not the raw event, not
 *    whatever the channel happened to carry. Everything the model sees is
 *    inside one untrusted fence, and no retrieved text is ever promoted to an
 *    instruction.
 *
 * 3. **At most one physical send.** Every ambiguous outcome pauses instead of
 *    retrying. A message with a confirmed Botpress ID is never created again.
 */

/**
 * Explicit, versioned model choice — the remote bot configuration has no say.
 * The array is a FAILOVER chain, not a balancer: Botpress only moves past the
 * first entry when it fails.
 *
 * gemini-3.6-flash is the newer latency-class model (`adk models` lists it as
 * recommended in the same family); measured baseline with 3.5-flash was
 * model_ms 5.9-7.3s on real production turns (traces edfaa3f4, a68019b8).
 * 3.5-flash stays as first failover with the proven claude-haiku-4-5 behind
 * it, and every output still passes DecisionSchema + Next.js validation with
 * the technical fallback as the last resort.
 */

/**
 * A second iteration is available only when the first generated value fails
 * the structured exit. Live eval evidence showed Gemini confusing the
 * `offer_call` permission token with the `call_offer` response type; the
 * correction iteration lets it repair that shape without exposing fallback.
 */

/** Bounded: the window slides, but not forever. */
const MAX_CLAIM_ATTEMPTS = 6
const INBOUND_RECOVERY_BASE_DELAY_MS = 2_000
const INBOUND_RECOVERY_MAX_DELAY_MS = 15_000

const MIN_INTER_BUBBLE_DELAY_MS = 1_000
const INTER_BUBBLE_DELAY_RANGE_MS = 1_001
const MIN_WHATSAPP_REPLY_LATENCY_MS = 8_000
const WHATSAPP_REPLY_LATENCY_RANGE_MS = 6_001
const VISIBLE_OUTBOUND_BUDGET_MS = 15_000
const TYPING_INDICATOR_BUDGET_MS = 25_000

function interBubbleDelayMs(outboundId: string): number {
  let hash = 0
  for (const character of outboundId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return MIN_INTER_BUBBLE_DELAY_MS + hash % INTER_BUBBLE_DELAY_RANGE_MS
}

function stableJitterMs(value: string, rangeMs: number): number {
  let hash = 0
  for (const character of value) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return hash % rangeMs
}

export function whatsappReplyTargetLatencyMs(externalMessageId: string): number {
  return MIN_WHATSAPP_REPLY_LATENCY_MS
    + stableJitterMs(externalMessageId, WHATSAPP_REPLY_LATENCY_RANGE_MS)
}

const CALL_PROFILE_FIELDS_V1 = ['nombre', 'apellido', 'correo', 'telefono'] as const
type CallProfileFieldV1 = typeof CALL_PROFILE_FIELDS_V1[number]

/**
 * A call-specific operational fallback must keep the requested call durable
 * without materializing the rejected call effect. The next customer message
 * (contact data or availability) can then continue the same workflow.
 */

const DecisionExit = new Autonomous.Exit({
  name: 'turn_decision',
  description: 'Return exactly one safe, structured decision for the current sales turn.',
  schema: DecisionSchema,
})

const ComposerExit = new Autonomous.Exit({
  name: 'conversation_narrative_v1',
  description: 'Return natural narrative and cite every canonical fact it uses.',
  schema: ComposedNarrativeV1Schema,
})

/** P:17/236 and B:71: only a complete model-authored response may be reused.
 * Repairs happen before this recovery path. A rejected sentence or bubble
 * never authorizes the backend to choose a different part of the response.
 */

const workflowStateSchema = z.object({
  evidenceReview: z.object({ workflow_id: z.string(), subject_id: z.string(), reason: z.string(),
    evidence_location: z.string() }).nullable().default(null),
  pendingEvidence: z.array(z.object({ event_id: z.string().uuid(), kind: z.string(),
    data: z.record(z.string(), z.unknown()) })).default([]),
  phase: ProcessingStateSchema.default('received'),
  turnId: z.string().uuid().nullable().default(null),
  batchId: z.string().uuid().nullable().default(null),
  decisionId: z.string().uuid().nullable().default(null),
  outboundId: z.string().uuid().nullable().default(null),
  deliveryStatus: z.enum(['submitted_to_botpress', 'failed']).nullable().default(null),
  errorCode: z.string().nullable().default(null),
  needsOperator: z.boolean().default(false),
  inboundRecoveryDeadlineAt: z.number().nullable().default(null),
  pendingInboundRecovery: z.object({ stage: z.string(), errorCode: z.string(),
    attempt: z.number(), needsOperator: z.boolean(), nextRetryAt: z.number() }).nullable().default(null),
  pendingDeliveryReport: z.object({
    outboundId: z.string().uuid(), botpressMessageId: z.string().nullable(),
    stage: z.enum(['report', 'continuation', 'submission_review']),
    attempt: z.number(), errorCode: z.string(), needsOperator: z.boolean(),
    nextRetryAt: z.number(),
  }).nullable().default(null),
})

function safeLog(event: string, fields: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, ...fields }))
}

function errorCode(error: unknown): string {
  if (error instanceof StudyxHttpError) return error.code
  if (
    error !== null
    && typeof error === 'object'
    && 'code' in error
    && typeof error.code === 'string'
    && error.code.startsWith('BRAIN_')
  ) return error.code.slice(0, 128)
  if (
    error instanceof Error
    && error.message.startsWith('PLANNERLESS_PROPOSAL_REJECTED:')
  ) return error.message.slice(0, 256)
  if (error instanceof Error && error.name) return error.name.slice(0, 128)
  return 'UNKNOWN_ERROR'
}

export function isConfirmedPreSubmissionBlock(code: string): boolean {
  return ['AUTOMATION_DISABLED', 'WHATSAPP_ROLLOUT_MODE_INVALID', 'WHATSAPP_CANARY_DISABLED',
    'WHATSAPP_CANARY_ALLOWLIST_INVALID', 'WHATSAPP_CANARY_PHONE_NOT_ALLOWED',
    'WHATSAPP_BOT_PHONE_ALLOWLIST_INVALID', 'WHATSAPP_BOT_PHONE_NOT_ALLOWED', 'COURSE_PROGRAM_CHANNEL_UNSUPPORTED'].includes(code)
}

/**
 * Live 2026-11-10: a rejected payment-link request (the link action or a
 * course/plan resolution failure on a link request) is never an unreadable
 * turn. The caller retries the whole turn instead of the generic fallback.
 */

function resultFromState(state: z.infer<typeof workflowStateSchema>, traceId: string): WorkflowResult {
  return {
    status: state.phase,
    trace_id: traceId,
    turn_id: state.turnId,
    decision_id: state.decisionId,
    outbound_id: state.outboundId,
    delivery_status: state.deliveryStatus,
    error_code: state.errorCode,
  }
}

export const processInboundTurn = new Workflow({
  name: 'processInboundTurn',
  description: 'Idempotently coordinates one Botpress inbound turn through the canonical StudyX API.',
  input: WorkflowInputSchema as any,
  output: WorkflowResultSchema as any,
  state: workflowStateSchema as any,
  // Normal work expires after fifteen minutes. Pending transport recovery
  // renews this lifetime before each durable continuation.
  timeout: '15m',

  async handler({ input, state, step, execute, client, signal, workflow }) {
    input = WorkflowInputSchema.parse(input)
    state.phase = 'processing'
    state.errorCode = null
    let evidenceJournal: ReturnType<typeof createTurnEvidenceJournal> | null = null
    const whatsappTypingActions = whatsappTypingActionsV1(client)
    let whatsappTypingActive = false
    let firstWhatsappTypingAttemptAtMs: number | null = null
    const startWhatsAppTyping = async (): Promise<void> => {
      if (whatsappTypingActive
        || input.channel !== 'whatsapp'
        || input.sandbox_provider === 'telegram_sandbox') return
      const requestedAtMs = Date.now()
      if (firstWhatsappTypingAttemptAtMs === null) {
        firstWhatsappTypingAttemptAtMs = requestedAtMs
        if (Number.isFinite(occurredAtMs)) {
          timings.event_to_typing_request_ms = Math.max(0, requestedAtMs - occurredAtMs)
          timings.event_to_typing_request_over_budget =
            timings.event_to_typing_request_ms >= TYPING_INDICATOR_BUDGET_MS ? 1 : 0
        }
      }
      try {
        const typingStart = await settleWhatsAppTypingStartV1(
          whatsappTypingActions.startTypingIndicator({
          conversationId: input.botpress_conversation_id,
          messageId: input.external_message_id,
          timeout: 60_000,
          }),
        )
        if (typingStart === 'timed_out') {
          timings.typing_indicator_start_failed = 1
          safeLog('studyx.turn.typing_indicator_start_failed', {
            trace_id: input.trace_id,
            error_code: 'WHATSAPP_TYPING_START_TIMEOUT',
          })
          return
        }
        whatsappTypingActive = true
        timings.typing_indicator_start_success = 1
        if (Number.isFinite(occurredAtMs)) {
          timings.event_to_typing_accepted_ms = Math.max(0, Date.now() - occurredAtMs)
          timings.event_to_typing_accepted_over_budget =
            timings.event_to_typing_accepted_ms >= TYPING_INDICATOR_BUDGET_MS ? 1 : 0
        }
        safeLog('studyx.turn.typing_indicator_started', { trace_id: input.trace_id })
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        // Presence is UX only. A provider or integration failure must never
        // prevent the durable turn from producing the actual answer.
        safeLog('studyx.turn.typing_indicator_start_failed', {
          trace_id: input.trace_id,
          error_code: errorCode(error),
          provider_error: summarizeProviderError(error),
        })
        timings.typing_indicator_start_failed = 1
      }
    }
    const stopWhatsAppTyping = async (): Promise<void> => {
      if (!whatsappTypingActive) return
      whatsappTypingActive = false
      try {
        const typingStop = await settleWhatsAppTypingStopV1(
          whatsappTypingActions.stopTypingIndicator({
            conversationId: input.botpress_conversation_id,
            messageId: input.external_message_id,
          }),
        )
        if (typingStop === 'timed_out') {
          timings.typing_indicator_stop_failed = 1
          safeLog('studyx.turn.typing_indicator_stop_failed', {
            trace_id: input.trace_id,
            error_code: 'WHATSAPP_TYPING_STOP_TIMEOUT',
          })
        }
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        safeLog('studyx.turn.typing_indicator_stop_failed', {
          trace_id: input.trace_id,
          error_code: errorCode(error),
          provider_error: summarizeProviderError(error),
        })
        timings.typing_indicator_stop_failed = 1
      }
    }
    const finish = async (): Promise<WorkflowResult> => {
      await stopWhatsAppTyping()
      if (evidenceJournal) {
        evidenceJournal.capture({ kind: 'workflow_finished', phase: state.phase, error_code: state.errorCode, delivery_status: state.deliveryStatus })
        try { await evidenceJournal.flush() } catch {
          state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'
        }
      }
      if (state.errorCode?.startsWith('TURN_EVIDENCE_')) {
        state.evidenceReview = { workflow_id: workflow.id, subject_id: state.turnId ?? input.external_message_id,
          reason: state.errorCode, evidence_location: 'workflow state.pendingEvidence and cached generation steps' }
        // Await while in_progress: ADK's deferred tag save runs after completed.
        try { await client.updateWorkflow({ id: workflow.id, tags: { studyxEvidenceReview: 'true' } }) }
        catch { safeLog('studyx.turn.evidence_review_tag_failed', { workflow_id: workflow.id }) }
        safeLog('studyx.turn.evidence_review_required', state.evidenceReview)
      }
      return resultFromState(state, input.trace_id)
    }

    // A workflow may have been queued before a safer bundle was deployed.
    // Re-authorize the receiving WhatsApp business number before audio,
    // persistence, model calls, or any other external effect.
    if (input.channel === 'whatsapp' && input.sandbox_provider !== 'telegram_sandbox') {
      const authorization = evaluateWhatsAppCanarySend({
        automationEnabled: configuration.automationEnabled,
        whatsappPublicEnabled: configuration.whatsappPublicEnabled === true,
        whatsappCanaryEnabled: configuration.whatsappCanaryEnabled === true,
        allowlist: secrets.WHATSAPP_CANARY_PHONE_E164S,
        phoneE164: input.phone_e164,
        allowedBotPhoneNumberId: typeof configuration.whatsappAllowedBotPhoneNumberId === 'string'
          ? configuration.whatsappAllowedBotPhoneNumberId
          : undefined,
        botPhoneNumberId: input.message.metadata.bot_phone_number_id as string | undefined,
      })
      if (!authorization.allowed) {
        state.phase = 'abandoned'
        state.errorCode = authorization.reason
        safeLog('studyx.turn.whatsapp_business_number_blocked', {
          trace_id: input.trace_id,
          reason: authorization.reason,
        })
        return finish()
      }
    }

    // Per-stage wall-clock in milliseconds, logged once at every terminal
    // return via `emitTimings`. Content-free: stage names and durations only.
    // Best-effort under durable replays — a resumed workflow re-times only the
    // stages that actually re-run.
    const workflowStartedAt = Date.now()
    const recoveryJitterMs = (recovery: number): number => {
      // Stable per physical event so durable replays use the same schedule,
      // while different WhatsApp bubbles stop retrying in lockstep.
      let hash = recovery + 1
      for (const char of input.external_message_id) hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0
      return hash % 5_001
    }
    const recoverInboundOperation = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
      for (let recovery = 0; ; recovery += 1) {
        // Ingest and claim happen before the customer can receive a reply.
        // Keep recovery frequent even across consecutive transport failures;
        // an exponential five-minute gap turns a brief backend recovery into
        // customer-visible silence. The stable jitter still prevents a burst
        // of conversations from retrying in lockstep.
        const shortDelayMs = Math.min(
          INBOUND_RECOVERY_MAX_DELAY_MS,
          INBOUND_RECOVERY_BASE_DELAY_MS * 2 ** Math.min(recovery, 3)
            + recoveryJitterMs(recovery),
        )
        const receipt = await step(
          recovery === 0 ? name : `${name}-recovery-${recovery}`,
          async () => {
            try { return await operation() }
            catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
              if (!(error instanceof Error)) throw error
              // ADK rehydrates thrown errors as plain Error. Persist a typed
              // receipt so a durable sleep can replay the retry decision.
              return { studyx_inbound_retry: {
                code: errorCode(error),
                retryable: error instanceof StudyxHttpError && error.retryable,
              } }
            }
          },
          { maxAttempts: 1 },
        )
        // Successful receipts stay in their original shape for workflows
        // whose ingest/claim steps were cached by an earlier deployment.
        if (!receipt || typeof receipt !== 'object' || !('studyx_inbound_retry' in receipt)) {
          state.pendingInboundRecovery = null
          state.phase = 'processing'
          state.errorCode = null
          state.needsOperator = false
          return receipt as T
        }
        const failure = receipt.studyx_inbound_retry
        // Older typed receipts have retry_allowed rather than retryable. They
        // represent transient HTTP failures too; their old deadline no longer
        // completes and silently strands the original event.
        const retryable = !('retryable' in failure) || failure.retryable
        const delayMs = retryable ? shortDelayMs : 300_000
        state.phase = 'retry_pending'
        state.errorCode = failure.code
        state.needsOperator = !retryable
        state.pendingInboundRecovery = { stage: name, errorCode: failure.code,
          attempt: recovery + 1, needsOperator: !retryable, nextRetryAt: Date.now() + delayMs }
        safeLog(retryable ? 'studyx.turn.inbound_recovery_scheduled'
          : 'studyx.turn.inbound_recovery_operator_required', {
          trace_id: input.trace_id, stage: name, recovery: recovery + 1,
          delay_ms: delayMs, error_code: failure.code, needs_operator: !retryable,
        })
        // Only idempotent ingest and claim use this retry. Never wrap a
        // provider send, payment or call dispatch in it.
        await step(`${name}-recovery-keepalive-${recovery + 1}`, async () => {
          await workflow.setTimeout({ in: '30m' })
        }, { maxAttempts: 1 })
        await step.sleep(`${name}-recovery-wait-${recovery + 1}`, delayMs)
      }
    }
    const timings: Record<string, number> = {}
    let occurredAtMs = Date.parse(input.message.occurred_at ?? '')
    let latestInboundAtMs = occurredAtMs
    if (Number.isFinite(occurredAtMs)) {
      timings.telegram_to_router_ms = Math.max(0, workflowStartedAt - occurredAtMs)
    }
    const emitTimings = (extra: Record<string, unknown> = {}): void => {
      safeLog('studyx.turn.timings', {
        trace_id: input.trace_id,
        turn_id: state.turnId,
        phase: state.phase,
        ...timings,
        total_workflow_ms: Date.now() - workflowStartedAt,
        ...extra,
      })
    }

    // ---- Paso 1-2: normalizar audio pendiente ----------------------------
    // Si el adapter dejó la transcripción pendiente, se resuelve antes de
    // ingerir. El action ya contiene la cadena primaria/fallback: no se
    // reintenta el conjunto para evitar cobros y latencia duplicados.
    if (
      input.message.type === 'audio' &&
      input.message.audio_reference?.transcription_status === 'skipped'
    ) {
      const audioRef = input.message.audio_reference
      const providerSource = input.sandbox_provider === 'telegram_sandbox'
        ? 'telegram_sandbox'
        : input.channel === 'whatsapp'
          ? 'whatsapp_botpress'
          : null
      try {
        if (providerSource === null) throw new Error('UNSUPPORTED_AUDIO_SOURCE')
        const result = await step(
          'transcribe-audio',
          async () => {
            const r = await transcribeAudio.execute({
              input: {
                audio_reference: audioRef,
                provider_source: providerSource,
                ...(input.transport_media_url ? { media_download_url: input.transport_media_url } : {}),
              },
              client,
            })
            if (r.status !== 'ok') throw new Error(`TRANSCRIPTION_${r.reason ?? 'FAILED'}`)
            return r
          },
          { maxAttempts: 1 }
        )
        input.message.text = result.text
        input.message.audio_reference = {
          ...audioRef,
          transcription_status: 'ok',
          transcription_provider: result.provider,
        }
        safeLog('studyx.turn.audio_transcribed', {
          trace_id: input.trace_id,
          provider: result.provider,
        })
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        input.message.type = 'unsupported'
        input.message.text = '[audio_no_transcrito]'
        input.message.audio_reference = {
          ...audioRef,
          transcription_status: 'failed',
        }
        safeLog('studyx.turn.audio_transcription_failed', {
          trace_id: input.trace_id,
          error_code: errorCode(error),
        })
      }
    }

    if (
      input.message.type === 'image' &&
      input.message.text === '[imagen_pendiente_descripcion]'
    ) {
      try {
        if (input.channel !== 'whatsapp' || !input.transport_media_url) {
          throw new Error('UNSUPPORTED_IMAGE_SOURCE')
        }
        const result = await step(
          'analyze-image',
          async () => {
            const analyzed = await analyzeImage.execute({
              input: { media_download_url: input.transport_media_url },
              client,
            })
            if (analyzed.status !== 'ok') {
              throw new Error(`IMAGE_ANALYSIS_${analyzed.reason ?? 'FAILED'}`)
            }
            return analyzed
          },
          { maxAttempts: 1 },
        )
        input.message.text = result.text
        safeLog('studyx.turn.image_described', {
          trace_id: input.trace_id,
          provider: result.provider,
        })
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        input.message.type = 'unsupported'
        input.message.text = '[imagen_no_interpretada]'
        safeLog('studyx.turn.image_description_failed', {
          trace_id: input.trace_id,
          error_code: errorCode(error),
        })
      }
    }

    // ---- Paso 3: persistir ------------------------------------------------
    let ingest: IngestResponse
    const ingestStartedAt = Date.now()
    try {
      ingest = input.preingested ?? await recoverInboundOperation(
        'ingest-canonical-turn',
        () => {
          const occurredAt = Date.parse(input.message.occurred_at)
          // Past this horizon the backend deliberately stops trusting provider
          // occurrence time. Preserve the original event for review instead of
          // retiming an old question after a newer refusal or consent change.
          if (input.channel !== 'emulator'
            && (!Number.isFinite(occurredAt) || Date.now() - occurredAt > 10 * 60_000)) {
            throw new StudyxHttpError('INBOUND_EVENT_REQUIRES_REVIEW', false)
          }
          return ingestTurn.execute({
          input: InboundEnvelopeSchema.parse({ ...input, identity_owner:
            configuration.agentAPlannerlessV2Enabled === true ? 'agent_a_v1' : undefined }),
          client,
          })
        },
      )
      timings.ingest_ms = Date.now() - ingestStartedAt
      state.turnId = ingest.turn_id
      state.batchId = ingest.batch.id
    } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
      // ADK durable suspension is a control object, not a failed request.
      if (!(error instanceof Error)) throw error
      timings.ingest_ms = Date.now() - ingestStartedAt
      state.phase = 'paused_error'
      state.errorCode = errorCode(error)
      safeLog('studyx.turn.ingest_failed', { trace_id: input.trace_id, error_code: state.errorCode })
      emitTimings()
      return finish()
    }

    if (ingest.existing_result?.decision_id) {
      state.decisionId = ingest.existing_result.decision_id
      state.outboundId = ingest.existing_result.outbound_id
      if (!ingest.existing_result.outbound_id) {
        state.phase = ingest.existing_result.next_state
      } else if (ingest.existing_result.delivery_status === 'submitted_to_botpress') {
        state.deliveryStatus = 'submitted_to_botpress'
        state.phase = ingest.existing_result.next_state
      } else if (ingest.existing_result.delivery_status === 'failed') {
        state.deliveryStatus = 'failed'
        state.phase = 'paused_error'
        state.errorCode = 'EXISTING_DELIVERY_FAILED'
      } else {
        // Never make a second physical send while the backend cannot prove whether
        // the first submission happened. This createMessage path has no verified
        // provider idempotency contract.
        state.phase = 'retry_pending'
        state.errorCode = 'OUTBOUND_DELIVERY_UNRESOLVED'
      }
      safeLog('studyx.turn.replayed', {
        trace_id: input.trace_id,
        turn_id: ingest.turn_id,
        processing_state: state.phase,
      })
      emitTimings()
      return finish()
    }

    // ---- Pasos 4-6: dormir hasta due_at y reclamar ------------------------
    //
    // El sueño es un step durable: si el runtime recicla el workflow, se
    // reanuda en el mismo punto en vez de reprocesar el turno. Un reclamante
    // perdedor sale acá y nunca llega al modelo.
    //
    // No usar `step.sleepUntil`: el runtime le resta MIN_STEP_REMAINING_TIME_MS
    // (10s) al objetivo, así que cualquier ventana menor a 10s se convierte en
    // una espera de 0ms y el loop quema todos los intentos antes de `due_at`
    // (observado en prod: claim_exhausted en <1s con debounce de 2s).
    // `step.sleep(ms)` sí espera los ms exactos cuando son cortos y escala a
    // reprogramación durable cuando son largos.
    let claimed: ClaimedTurn | null = null
    let dueAt = ingest.batch.due_at
    timings.batch_wait_ms = 0
    timings.batch_wait_actual_ms = 0
    timings.batch_wait_scheduled_ms = 0
    timings.claim_ms = 0

    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const waitMs = Math.max(0, new Date(dueAt).getTime() - Date.now())
      const waitStartedAt = Date.now()
      await step.sleep(`await-batch-window-${attempt}`, waitMs)
      const actualWaitMs = Math.max(0, Date.now() - waitStartedAt)
      timings.batch_wait_actual_ms += actualWaitMs
      // Keep the established aggregate name, but make it report observed wall
      // time rather than the requested delay. The requested delay is useful
      // separately when diagnosing durable scheduler overhead.
      timings.batch_wait_ms += actualWaitMs
      timings.batch_wait_scheduled_ms += waitMs

      let outcome
      const claimStartedAt = Date.now()
      try {
        outcome = await recoverInboundOperation(
          `claim-inbound-batch-${attempt}`,
          async () => {
            // Read the durable transport source on every actual claim attempt,
            // including recovery after an outage, before canonical context closes.
            await synchronizeConversationInbound({ input, client })
            return claimBatch.execute({
              client,
              input: {
                batch_id: ingest.batch.id,
                trace_id: input.trace_id,
                claimed_by: `botpress:${workflow?.id ?? input.trace_id}`,
              },
            })
          },
        )
        timings.claim_ms += Date.now() - claimStartedAt
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        timings.claim_ms += Date.now() - claimStartedAt
        state.phase = 'paused_error'
        state.errorCode = errorCode(error)
        safeLog('studyx.turn.claim_failed', {
          trace_id: input.trace_id,
          batch_id: ingest.batch.id,
          error_code: state.errorCode,
        })
        emitTimings()
        return finish()
      }

      if (outcome.outcome === 'claimed') {
        claimed = ClaimedTurnSchema.parse(outcome)
        break
      }

      if (outcome.outcome === 'waiting') {
        // La ventana sigue abierta porque llegó otro mensaje: se corre el
        // despertador, no se fuerza la decisión.
        dueAt = new Date(Date.now() + Math.max(outcome.retry_after_ms, 250)).toISOString()
        continue
      }

      // absorbed / completed / abandoned / not_found: este workflow no es
      // dueño del turno. Se detiene sin llamar al modelo y sin enviar nada.
      state.phase = outcome.outcome === 'abandoned' || outcome.outcome === 'not_found'
        ? 'abandoned'
        : outcome.outcome === 'completed'
          ? 'completed'
          : 'absorbed'
      safeLog('studyx.turn.not_batch_owner', {
        trace_id: input.trace_id,
        batch_id: ingest.batch.id,
        outcome: outcome.outcome,
      })
      emitTimings()
      return finish()
    }

    if (!claimed) {
      state.phase = 'paused_error'
      state.errorCode = 'CLAIM_ATTEMPTS_EXHAUSTED'
      safeLog('studyx.turn.claim_exhausted', {
        trace_id: input.trace_id,
        batch_id: ingest.batch.id,
        attempts: MAX_CLAIM_ATTEMPTS,
      })
      emitTimings()
      return finish()
    }

    const claimedAgentLoopV3Mode = claimed.features?.agent_loop_v3_mode ?? 'off'
    const agentLoopV3KillSwitch = configuration.agentAAgentLoopV3KillSwitch === true
    // Normalize the claimed context once, before any current or future loop
    // branch can observe it. The bundle brake dominates every DB rollout mode.
    const owned: ClaimedTurn = agentLoopV3KillSwitch
      ? {
          ...claimed,
          features: {
            conversation_pipeline_v1_enabled:
              claimed.features?.conversation_pipeline_v1_enabled ?? false,
            ...claimed.features,
            agent_loop_v3_mode: 'off',
          },
        }
      : claimed
    state.turnId = owned.turn_id
    const batchEventTimes = owned.context.batch_messages
      .map((message) => Date.parse(message.occurred_at ?? message.created_at))
      .filter((value) => Number.isFinite(value))
    if (batchEventTimes.length > 0) {
      const firstBatchEventAtMs = Math.min(...batchEventTimes)
      const lastBatchEventAtMs = Math.max(...batchEventTimes)
      occurredAtMs = Number.isFinite(occurredAtMs)
        ? Math.min(occurredAtMs, firstBatchEventAtMs)
        : firstBatchEventAtMs
      latestInboundAtMs = Number.isFinite(latestInboundAtMs)
        ? Math.max(latestInboundAtMs, lastBatchEventAtMs)
        : lastBatchEventAtMs
    }
    // Only the durable batch owner may own WhatsApp presence. Starting it
    // before the claim allowed an absorbed workflow to stop the winner's
    // indicator when several customer bubbles arrived together.
    if (owned.policy.may_respond && !owned.contact.blocked) {
      await startWhatsAppTyping()
    }
    Object.assign(timings, owned.diagnostics.timings, owned.diagnostics.counters)
    safeLog('studyx.turn.claimed', {
      trace_id: input.trace_id,
      batch_id: owned.batch.id,
      turn_id: owned.turn_id,
      message_count: owned.batch.message_count,
      stolen: owned.batch.stolen,
      knowledge_base_available: owned.context.knowledge_base_available,
      long_term_memory_available: owned.context.long_term_memory_available,
      injection_suspected: owned.context.injection_suspected_count,
    })
    safeLog('studyx.turn.agent_loop_v3_rollout', {
      trace_id: input.trace_id,
      turn_id: owned.turn_id,
      claimed_mode: claimedAgentLoopV3Mode,
      effective_mode: owned.features?.agent_loop_v3_mode ?? 'off',
      kill_switch: agentLoopV3KillSwitch,
    })
    const journal = createTurnEvidenceJournal(event => persistTurnEvidence({
      subject_type: 'turn', subject_id: owned.turn_id, trace_id: input.trace_id,
    }, event), state.pendingEvidence ?? [], pending => { state.pendingEvidence = pending })
    evidenceJournal = journal
    if ((state.pendingEvidence?.length ?? 0) > 0) {
      const generatedWithoutReceipt = state.pendingEvidence.some((event: { kind: string }) =>
        ['generation_started', 'model_raw', 'generation_failed'].includes(event.kind))
      try { await journal.flush() } catch {
        state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return finish()
      }
      if (generatedWithoutReceipt) {
        state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_RECOVERED_REQUIRES_REVIEW'
        return finish()
      }
    }
    const turnResult = await runAgentATurn({ owned, input, state, configuration, secrets, step, journal,
      timings, occurredAtMs, signal, client, workflow,
      execute: request => execute(request as Parameters<typeof execute>[0]), DecisionExit, ComposerExit,
      commitDecisionUnobserved, captureContactProfile, planConversation, scheduleTurnRecovery,
      getOrCreateEvidenceWorkflow: (client, args) => getOrCreateEvidenceWorkflow(
        client as Parameters<typeof getOrCreateEvidenceWorkflow>[0],
        args as Parameters<typeof getOrCreateEvidenceWorkflow>[1]), emitTimings, log: safeLog })
    if (turnResult.outcome === 'finished') return finish()
    const { committed, agentTurnV2Commit, callOfferAudit, decisionModel, commercialRoute } = turnResult
    const observedCreateMessage = async (args: Parameters<typeof client.createMessage>[0]) => {
      const wire = args as { payload: unknown; tags?: unknown; conversationId: string }
      journal.capture({ kind: 'provider_send_attempt', text: wire.payload, tags: wire.tags ?? null,
        conversation_id: wire.conversationId })
      await journal.flush()
      try {
        const receipt = await client.createMessage(args)
        journal.capture({ kind: 'provider_accepted', receipt })
        return receipt
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        journal.capture({ kind: 'provider_send_ambiguous', code: errorCode(error),
          provider_error: summarizeProviderError(error) })
        throw error
      }
    }
    state.decisionId = committed.decision_id
    state.outboundId = committed.outbound?.id ?? null
    state.phase = 'decision_committed'
      // Passthrough-only field (spec §8): whether the claimed batch actually
      // reached `completed`. Never gates anything here — a non-`completed`/
      // `duplicate` value is the backend's reconciler's job, not this
      // workflow's; this is purely so it is visible in the trace.
      safeLog('studyx.turn.batch_completion', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        batch_id: owned.batch.id,
        batch_completion: committed.batch_completion ?? null,
      })
      if (callOfferAudit !== null) {
        const committedAudit = committed.status === 'committed' || committed.status === 'duplicate'
        const committedOutbounds = Array.isArray(committed.outbounds)
          ? committed.outbounds
          : null
        const declaredCallOffer = agentTurnV2Commit?.proposal.response.call_offer?.trim() ?? null
        const physicalCallOffer = committedAudit && declaredCallOffer !== null && (
          committedOutbounds === null
            ? callOfferAudit.offered_call
            : committedOutbounds.some((outbound) => outbound.content.trim() === declaredCallOffer)
        )
        safeLog('studyx.turn.call_offer_policy_v1', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          call_offer_count_before: callOfferAudit.call_offer_count_before,
          call_offer_count_after: physicalCallOffer
            ? Math.min(2, callOfferAudit.call_offer_count_before + 1)
            : callOfferAudit.call_offer_count_before,
          proposed_call_offer: declaredCallOffer !== null,
          visible_call_offer: physicalCallOffer,
          offered_call: physicalCallOffer,
          reason: callOfferAudit.reason,
          call_accepted: callOfferAudit.call_accepted,
          call_rejected: callOfferAudit.call_rejected,
          chat_preference: callOfferAudit.chat_preference,
          commit_status: committed.status,
        })
    }

    if (committed.status === 'rejected' || !committed.outbound) {
      state.phase = committed.next_state
      emitTimings()
      return finish()
    }

    // A reserved call is a deferred side effect. Agent A must first submit
    // its visible acknowledgement and durably record that submission. Only
    // then may this edge ask the voice provider to call. A channel failure or
    // an ambiguous delivery report returns before this function is reached,
    // so the customer can never receive an unexplained call.
    const dispatchAcknowledgedCall = async (): Promise<void> => {
      if (!committed.call_request) return
      const dispatchStartedAt = Date.now()
      try {
        const dispatched = await step(
          'dispatch-voice-call-after-agent-a-ack',
          () =>
            dispatchCall.execute({
              client,
              input: {
                call_id: committed.call_request!.call_id,
                trace_id: input.trace_id,
              },
            }),
          { maxAttempts: 1 }
        )
        timings.call_dispatch_ms = Date.now() - dispatchStartedAt
        safeLog('studyx.turn.call_dispatch_result', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          call_id: committed.call_request.call_id,
          dispatch_status: dispatched.status,
        })
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        timings.call_dispatch_ms = Date.now() - dispatchStartedAt
        safeLog('studyx.turn.call_dispatch_unconfirmed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          call_id: committed.call_request.call_id,
          error_code: errorCode(error),
        })
      }
    }

    const scheduleCommercialFollowups = async (messageId: string | null): Promise<void> => {
      for (const followup of committed.commercial_followups ?? []) {
        try {
          const delay = Math.max(0, Date.parse(followup.due_at) - Date.now())
          const scheduled = await step(
            `schedule-commercial-followup-${followup.id}`,
            () => client.createEvent({
              type: 'studyxCommercialFollowup',
              payload: { followup_id: followup.id },
              conversationId: input.botpress_conversation_id,
              ...(messageId ? { messageId } : {}),
              schedule: { delay },
            }),
            { maxAttempts: 3 },
          )
          await requestStudyxJson({
            path: `/api/agent/commercial-followups/${followup.id}/scheduled`,
            body: { provider_event_id: scheduled.event.id },
            traceId: input.trace_id,
            idempotencyKey: `commercial-followup-scheduled:${followup.id}:${scheduled.event.id}`,
            responseSchema: z.object({ recorded: z.boolean(), provider_event_id: z.string().nullable() }),
          })
          safeLog('studyx.turn.commercial_followup_scheduled', {
            trace_id: input.trace_id,
            turn_id: owned.turn_id,
            followup_id: followup.id,
            followup_kind: followup.kind,
            provider_event_id: scheduled.event.id,
            delay_ms: delay,
          })
        } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
          if (!(error instanceof Error)) throw error
          // The visible answer and the rest of the sale are never rolled back
          // because a secondary follow-up could not be scheduled.
          safeLog('studyx.turn.commercial_followup_schedule_failed', {
            trace_id: input.trace_id,
            turn_id: owned.turn_id,
            followup_id: followup.id,
            error_code: errorCode(error),
          })
        }
      }
    }

    const markDeliveryRecoveryPending = (outboundId: string, botpressMessageId: string | null,
      failure: PendingDeliveryReport): void => {
        state.phase = 'retry_pending'
        state.errorCode = failure.code
        state.needsOperator = !failure.retryable
        state.pendingDeliveryReport = { outboundId, botpressMessageId,
          stage: botpressMessageId ? 'report'
            : failure.code === 'OUTBOUND_SUBMISSION_AMBIGUOUS' ? 'submission_review' : 'continuation',
          attempt: failure.attempt, errorCode: failure.code,
          needsOperator: !failure.retryable, nextRetryAt: Date.now() + failure.delayMs }
        safeLog(failure.retryable ? 'studyx.turn.delivery_recovery_pending'
          : 'studyx.turn.delivery_recovery_operator_required', {
          trace_id: input.trace_id, turn_id: owned.turn_id, outbound_id: outboundId,
          stage: state.pendingDeliveryReport.stage, error_code: failure.code,
          recovery_attempt: failure.attempt, delay_ms: failure.delayMs,
          needs_operator: !failure.retryable,
        })
    }
    const recoverDeliveryOperation = <T>(name: string, outboundId: string,
      botpressMessageId: string | null, operation: () => Promise<T>) => persistDeliveryReportDurably({
      name, step, workflow, report: operation,
      onPending: failure => markDeliveryRecoveryPending(outboundId, botpressMessageId, failure),
      onRecovered: () => {
        state.pendingDeliveryReport = null
        state.errorCode = null
        state.needsOperator = false
        state.phase = 'decision_committed'
      },
    })

    // The WhatsApp channel sends no delivery webhook to this bot, so no
    // outbound ever left `submitted`, and bonus escalation, package identity
    // and acceptance (all gated on a confirmed delivery) never worked live.
    // createMessage resolving means the channel provider accepted the bubble;
    // record that as the delivery receipt. Never fatal: the bubble is out.
    const reportChannelAcceptance = async (name: string, outboundId: string,
      botpressMessageId: string, deliveryAttempt: number | null) => {
      try {
        await step(name, () => reportDelivery.execute({ client, input: {
          outbound_id: outboundId, trace_id: input.trace_id, status: 'delivered',
          botpress_message_id: botpressMessageId, replayed: false, error_code: null,
          // No timestamp: the backend stamps submitted_at, so a retry is an exact replay.
          delivery_attempt: deliveryAttempt, delivered_at: null,
        } }), { maxAttempts: 3 })
      } catch (error) {
        if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        safeLog('studyx.turn.delivery_acceptance_report_failed', {
          trace_id: input.trace_id, turn_id: owned.turn_id, outbound_id: outboundId, error_code: errorCode(error),
        })
      }
    }

    type Submission = { message: { id: string } } | { continuationOutcome: 'superseded' }
    type AuthorizationRetry = { authorizationRetry: { code: string; retryable: boolean } }
    const waitForNaturalWhatsAppReply = async (outboundId: string): Promise<void> => {
      if (
        input.channel !== 'whatsapp'
        || input.sandbox_provider === 'telegram_sandbox'
        || !Number.isFinite(latestInboundAtMs)
      ) return
      const targetMs = whatsappReplyTargetLatencyMs(input.external_message_id)
      const elapsedMs = Math.max(0, Date.now() - latestInboundAtMs)
      const remainingMs = Math.max(0, targetMs - elapsedMs)
      if (remainingMs === 0) return
      safeLog('studyx.turn.natural_reply_wait', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        outbound_id: outboundId,
        target_ms: targetMs,
        remaining_ms: remainingMs,
      })
      // Durable sleep only. On wake, submitWithOwnership synchronizes the
      // conversation and asks the backend again; a newer inbound supersedes
      // this outbound instead of allowing a stale reply through.
      await step.sleep(`natural-whatsapp-reply-${outboundId}`, remainingMs)
    }
    const submitWithOwnership = async (name: string, outbound: { id: string; delivery_attempt: number },
      send: () => Promise<{ message: { id: string } }>): Promise<Submission> => {
      for (let attempt = 0; ; attempt += 1) {
        const receipt: Submission | AuthorizationRetry = await step(attempt === 0 ? name : `${name}-authorization-retry-${attempt}`, async () => {
          let checked
          try {
            await synchronizeConversationInbound({ input, client })
            checked = await authorizeOutboundContinuation.execute({ client, input: {
              outbound_id: outbound.id, trace_id: input.trace_id, delivery_attempt: outbound.delivery_attempt,
            } })
          } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
            if (!(error instanceof Error)) throw error
            return { authorizationRetry: { code: errorCode(error),
              retryable: error instanceof StudyxHttpError && error.retryable } }
          }
          if (checked.outcome === 'superseded') return { continuationOutcome: 'superseded' as const }
          if (checked.reason === 'ALREADY_SUBMITTED' && checked.botpress_message_id) {
            return { message: { id: checked.botpress_message_id as string } }
          }
          if (checked.outcome !== 'authorized') {
            // A lost start response may already have moved reserved → started.
            // The backend marker prevents any provider attempt; preserve review
            // ownership visibly and retry the authority check slowly after repair.
            return { authorizationRetry: { code: checked.reason ?? 'OUTBOUND_NOT_OWNER', retryable: false } }
          }
          state.pendingDeliveryReport = null
          state.errorCode = null
          state.needsOperator = false
          // This call is NEVER inside an HTTP retry. Any exception becomes a
          // cached failed physical step and is held for review by the caller.
          return send()
        }, { maxAttempts: 1 })
        if (!('authorizationRetry' in receipt)) return receipt
        const failure = receipt.authorizationRetry
        const delayMs = failure.retryable ? Math.min(300_000, 15_000 * 2 ** Math.min(attempt, 5)) : 300_000
        markDeliveryRecoveryPending(outbound.id, null, { ...failure, attempt: attempt + 1, delayMs })
        await step(`${name}-authorization-keepalive-${attempt}`, async () => {
          await workflow.setTimeout({ in: '30m' })
        }, { maxAttempts: 1 })
        await step.sleep(`${name}-authorization-wait-${attempt}`, delayMs)
      }
    }

    const holdAmbiguousSubmission = async (outbound: { id: string; delivery_attempt: number }): Promise<{ message: { id: string } }> => {
      state.deliveryStatus = null
      const proof = await recoverDeliveryOperation(`review-ambiguous-submission-${outbound.id}`, outbound.id, null,
        async () => {
          try {
            const checked = await authorizeOutboundContinuation.execute({ client, input: {
              outbound_id: outbound.id, trace_id: input.trace_id, delivery_attempt: outbound.delivery_attempt,
            } })
            if (checked.reason === 'ALREADY_SUBMITTED' && checked.botpress_message_id) {
              return { message: { id: checked.botpress_message_id as string } }
            }
          } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
            if (!(error instanceof Error)) throw error
          }
          throw new StudyxHttpError('OUTBOUND_SUBMISSION_AMBIGUOUS', false)
        })
      return proof.output
    }

    // New backend capability: each model-authored part has its own durable
    // message, manifest, delivery lease and report. Older backends omit the
    // array and continue through the singular compatibility path below.
    if ((committed.outbounds?.length ?? 0) > 0) {
      const multiSendStartedAt = Date.now()
      let lastBotpressMessageId: string | null = null
      let submittedPartsThisRun = 0
      let lastSubmissionAcceptedAtMs: number | null = null

      // Owner order (2026-11-09): programme PDF, then the course image, then the text bubbles.
      // A document that is confirmed NOT sent never silences the reply: its text parts still go out.
      const mediaRank = (part: { document?: { media: 'file' | 'image' } }) => (part.document ? (part.document.media === 'file' ? 2 : 1) : 0)
      const orderedOutbounds = [...committed.outbounds].sort((a, b) => mediaRank(b) - mediaRank(a) || a.part_index - b.part_index)
      for (const outboundPart of orderedOutbounds) {
        // A replay may contain parts already acknowledged by Botpress. Their
        // durable delivery state is the fence: never submit those texts again;
        // continue from the first unfinished part only.
        if (outboundPart.status === 'submitted_to_botpress') {
          safeLog('studyx.turn.outbound_part_already_submitted', {
            trace_id: input.trace_id,
            turn_id: owned.turn_id,
            outbound_id: outboundPart.id,
            part_index: outboundPart.part_index,
          })
          continue
        }
        if (outboundPart.status === 'failed' && outboundPart.document) continue
        if (outboundPart.status === 'failed') {
          // Retry leasing belongs to the delivery reconciler. A workflow
          // replay has no new attempt token and therefore must not redeliver.
          state.deliveryStatus = 'failed'
          state.phase = 'retry_pending'
          state.errorCode = 'OUTBOUND_RETRY_PENDING'
          emitTimings()
          return finish()
        }
        const verification = await verifyAuthorizedEgressPortable({
          content: outboundPart.content,
          manifest: outboundPart.authorized_egress,
        }).catch((error: unknown) => {
          if (!(error instanceof Error)) throw error
          return { ok: false, reason: 'CRYPTO_UNAVAILABLE' } as const
        })

        if (!verification.ok) {
          state.deliveryStatus = 'failed'
          state.phase = 'paused_error'
          state.errorCode = `EGRESS_${verification.reason}`
          try {
            await step(
              `report-egress-verification-failure-part-${outboundPart.part_index}`,
              () => reportDelivery.execute({
                client,
                input: {
                  outbound_id: outboundPart.id,
                  trace_id: input.trace_id,
                  status: 'failed',
                  botpress_message_id: null,
                  replayed: false,
                  error_code: state.errorCode,
                  delivery_attempt: outboundPart.delivery_attempt,
                },
              }),
              { maxAttempts: 1 }
            )
          } catch (reportError) {
      if (isTurnEvidencePersistenceError(reportError)) throw reportError
            if (!(reportError instanceof Error)) throw reportError
            safeLog('studyx.turn.delivery_report_failed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              outbound_id: outboundPart.id,
              part_index: outboundPart.part_index,
              error_code: errorCode(reportError),
            })
          }
          emitTimings()
          return finish()
        }

        let delivery: Submission
        // createMessage threw: never treat that bubble as accepted by the channel.
        let heldAmbiguousPart = false
        try {
          if (outboundPart === orderedOutbounds[0]) {
            await waitForNaturalWhatsAppReply(outboundPart.id)
          }
          if (submittedPartsThisRun > 0) {
            await startWhatsAppTyping()
            const targetGapMs = interBubbleDelayMs(outboundPart.id)
            const elapsedSinceAcceptanceMs = lastSubmissionAcceptedAtMs === null
              ? 0
              : Math.max(0, Date.now() - lastSubmissionAcceptedAtMs)
            const remainingGapMs = Math.max(0, targetGapMs - elapsedSinceAcceptanceMs)
            if (remainingGapMs > 0) {
              await new Promise<void>(resolve => { setTimeout(resolve, remainingGapMs) })
            }
          }
          delivery = await submitWithOwnership(
            `submit-outbound-to-botpress-part-${outboundPart.part_index}`,
            outboundPart,
            async () => {
              if (input.channel === 'whatsapp' && input.sandbox_provider !== 'telegram_sandbox') {
                  const canary = evaluateWhatsAppCanarySend({
                    automationEnabled: configuration.automationEnabled,
                    whatsappPublicEnabled: configuration.whatsappPublicEnabled === true,
                    whatsappCanaryEnabled: configuration.whatsappCanaryEnabled === true,
                    allowlist: secrets.WHATSAPP_CANARY_PHONE_E164S,
                    phoneE164: input.phone_e164,
                    allowedBotPhoneNumberId: typeof configuration.whatsappAllowedBotPhoneNumberId === 'string'
                      ? configuration.whatsappAllowedBotPhoneNumberId
                      : undefined,
                    botPhoneNumberId: input.message.metadata.bot_phone_number_id as string | undefined,
                    log: (event) => console.info(JSON.stringify(event)),
                  })
                  if (!canary.allowed) {
                    const blocked = new Error(canary.reason)
                    blocked.name = canary.reason
                    throw blocked
                  }
                }
                await stopWhatsAppTyping()
                if (outboundPart.document && (!courseProgramChannelsV1(typeof process === 'undefined' ? {} : process.env).includes(input.channel)
                  || input.sandbox_provider === 'telegram_sandbox')) {
                  // Only the WhatsApp integration supports `file`: confirmed not sent.
                  const unsupported = new Error('COURSE_PROGRAM_CHANNEL_UNSUPPORTED')
                  unsupported.name = 'COURSE_PROGRAM_CHANNEL_UNSUPPORTED'
                  throw unsupported
                }
                return observedCreateMessage({
                  conversationId: input.botpress_conversation_id,
                  userId: context.get('botId'),
                  ...(outboundPart.document?.media === 'image'
                    ? { type: 'image', payload: { imageUrl: outboundPart.document.file_url, title: outboundPart.document.title } }
                    : outboundPart.document
                      ? { type: 'file', payload: { fileUrl: outboundPart.document.file_url,
                          title: outboundPart.document.title, filename: outboundPart.document.filename } }
                      : { type: 'text', payload: { text: outboundPart.content } }),
                  tags: {
                    studyxOutboundId: outboundPart.id,
                    studyxTraceId: input.trace_id,
                    studyxPartIndex: String(outboundPart.part_index),
                    studyxPartCount: String(outboundPart.part_count),
                  },
                }) as Promise<{ message: { id: string } }>
              },
            )
        } catch (error) {
      if (isTurnEvidencePersistenceError(error)) {
            state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return finish()
          }
          if (!(error instanceof Error)) throw error
          state.phase = 'paused_error'
          state.errorCode = errorCode(error)
          if (!isConfirmedPreSubmissionBlock(state.errorCode)) {
            // A provider error can happen after accepting the message. No ID
            // is not proof of no send; never publish a retry-authorizing failure.
            state.deliveryStatus = null
            state.errorCode = 'OUTBOUND_SUBMISSION_AMBIGUOUS'
            safeLog('studyx.turn.delivery_submission_ambiguous', {
              trace_id: input.trace_id, outbound_id: outboundPart.id, error_code: errorCode(error),
              provider_error: summarizeProviderError(error),
            })
            emitTimings()
            delivery = await holdAmbiguousSubmission(outboundPart)
            heldAmbiguousPart = true
          } else {
          state.deliveryStatus = 'failed'
          try {
            await step(
              `report-botpress-failure-part-${outboundPart.part_index}`,
              () => reportDelivery.execute({
                client,
                input: {
                  outbound_id: outboundPart.id,
                  trace_id: input.trace_id,
                  status: 'failed',
                  botpress_message_id: null,
                  replayed: false,
                  error_code: state.errorCode,
                  delivery_attempt: outboundPart.delivery_attempt,
                },
              }),
              { maxAttempts: 1 }
            )
          } catch (reportError) {
      if (isTurnEvidencePersistenceError(reportError)) throw reportError
            if (!(reportError instanceof Error)) throw reportError
            safeLog('studyx.turn.delivery_report_failed', {
              trace_id: input.trace_id,
              turn_id: owned.turn_id,
              outbound_id: outboundPart.id,
              part_index: outboundPart.part_index,
              error_code: errorCode(reportError),
            })
          }
          if (outboundPart.document) {
            // Failure is recorded (ledger -> failed); the remaining text still goes out.
            state.deliveryStatus = null
            state.errorCode = null
            state.phase = 'decision_committed'
            safeLog('studyx.turn.course_program_not_sent', { trace_id: input.trace_id, outbound_id: outboundPart.id })
            continue
          }
          emitTimings()
          return finish()
          }
        }

        if ('continuationOutcome' in delivery) {
          state.pendingDeliveryReport = null
          state.phase = 'absorbed'
          state.errorCode = 'OUTBOUND_SUPERSEDED'
          safeLog('studyx.turn.delivery_continuation_stopped', {
            trace_id: input.trace_id, outbound_id: outboundPart.id,
            outcome: delivery.continuationOutcome,
          })
          emitTimings()
          return finish()
        }
        lastSubmissionAcceptedAtMs = Date.now()

        // Report immediately. If this becomes ambiguous after createMessage
        // returned an id, stop before the next part; never resend this one.
        await recoverDeliveryOperation(
            `report-botpress-submission-part-${outboundPart.part_index}`,
            outboundPart.id, delivery.message.id,
            () => reportDelivery.execute({
              client,
              input: {
                outbound_id: outboundPart.id,
                trace_id: input.trace_id,
                status: 'submitted_to_botpress',
                botpress_message_id: delivery.message.id,
                replayed: false,
                error_code: null,
                delivery_attempt: outboundPart.delivery_attempt,
              },
            }),
          )
        if (!heldAmbiguousPart) await reportChannelAcceptance(`report-channel-acceptance-part-${outboundPart.part_index}`,
          outboundPart.id, delivery.message.id, outboundPart.delivery_attempt)
        lastBotpressMessageId = delivery.message.id
        submittedPartsThisRun += 1
      }

      timings.send_ms = Date.now() - multiSendStartedAt
      if (Number.isFinite(occurredAtMs)) {
        timings.event_to_visible_outbound_ms = Math.max(0, Date.now() - occurredAtMs)
        timings.event_to_visible_outbound_over_budget =
          timings.event_to_visible_outbound_ms >= VISIBLE_OUTBOUND_BUDGET_MS ? 1 : 0
      }
      state.deliveryStatus = 'submitted_to_botpress'
      await dispatchAcknowledgedCall()
      await scheduleCommercialFollowups(lastBotpressMessageId)
      try {
        await step(
          'flush-lead-projection-multi',
          () => flushLeadProjection.execute({ client, input: { trace_id: input.trace_id } }),
          { maxAttempts: 1 }
        )
      } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
        if (!(error instanceof Error)) throw error
        safeLog('studyx.turn.projection_flush_skipped', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: errorCode(error),
        })
      }
      state.phase = committed.next_state
      safeLog('studyx.turn.completed', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        batch_id: owned.batch.id,
        outbound_ids: committed.outbounds.map((part) => part.id),
        botpress_message_id: lastBotpressMessageId,
        botpress_message_replayed: false,
      })
      emitTimings({
        model: decisionModel,
        fast_path: commercialRoute.kind === 'deterministic',
      })
      return finish()
    }

    // ---- Última barrera antes del único envío físico ---------------------
    // The backend owns the capability; this edge only verifies that the exact
    // content received here is still the content it authorized. Any malformed
    // or altered value is a terminal failed attempt, never a send retry.
    const egressStartedAt = Date.now()
    const egressVerification = await verifyAuthorizedEgressPortable({
      content: committed.outbound.content,
      manifest: committed.outbound.authorized_egress,
    }).catch((error: unknown) => {
      if (!(error instanceof Error)) throw error
      return { ok: false, reason: 'CRYPTO_UNAVAILABLE' } as const
    })
    timings.egress_verify_ms = Date.now() - egressStartedAt
    if (!egressVerification.ok) {
      state.deliveryStatus = 'failed'
      state.phase = 'paused_error'
      state.errorCode = `EGRESS_${egressVerification.reason}`

      try {
        await step(
          'report-egress-verification-failure',
          () =>
            reportDelivery.execute({
              client,
              input: {
                outbound_id: committed.outbound!.id,
                trace_id: input.trace_id,
                status: 'failed',
                botpress_message_id: null,
                replayed: false,
                error_code: state.errorCode,
                delivery_attempt: committed.outbound!.delivery_attempt,
              },
            }),
          { maxAttempts: 1 }
        )
      } catch (reportError) {
      if (isTurnEvidencePersistenceError(reportError)) throw reportError
        if (!(reportError instanceof Error)) throw reportError
        safeLog('studyx.turn.delivery_report_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: errorCode(reportError),
        })
      }

      safeLog('studyx.turn.egress_blocked', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        outbound_id: committed.outbound.id,
        reason: egressVerification.reason,
      })
      emitTimings()
      return finish()
    }

    // ---- Paso 11: un único envío físico ----------------------------------
    let delivery: Submission
    let heldAmbiguousSingle = false
    const sendStartedAt = Date.now()
    try {
      await waitForNaturalWhatsAppReply(committed.outbound.id)
      delivery = await submitWithOwnership(
        'submit-outbound-to-botpress',
        committed.outbound,
        async () => {
          // The WhatsApp production canary applies only to real WhatsApp. The
          // Telegram sandbox is identified independently by its true channel
          // and `sandbox_provider=telegram_sandbox` safety marker.
          if (input.channel === 'whatsapp' && input.sandbox_provider !== 'telegram_sandbox') {
            const canary = evaluateWhatsAppCanarySend({
              automationEnabled: configuration.automationEnabled,
              whatsappPublicEnabled: configuration.whatsappPublicEnabled === true,
              whatsappCanaryEnabled: configuration.whatsappCanaryEnabled === true,
              allowlist: secrets.WHATSAPP_CANARY_PHONE_E164S,
              phoneE164: input.phone_e164,
              allowedBotPhoneNumberId: typeof configuration.whatsappAllowedBotPhoneNumberId === 'string'
                ? configuration.whatsappAllowedBotPhoneNumberId
                : undefined,
              botPhoneNumberId: input.message.metadata.bot_phone_number_id as string | undefined,
              log: (event) => console.info(JSON.stringify(event)),
            })
            if (!canary.allowed) {
              const blocked = new Error(canary.reason)
              blocked.name = canary.reason
              throw blocked
            }
          }
          await stopWhatsAppTyping()
          return observedCreateMessage({
            conversationId: input.botpress_conversation_id,
            // Un mensaje del bot se crea con el userId del BOT (así lo hace el
            // propio runtime en conversation.send). Con el userId del contacto
            // la API responde 403 "not authorized to create messages as an
            // integration" y la entrega falla (observado en prod).
            userId: context.get('botId'),
            type: 'text',
            payload: { text: committed.outbound!.content },
            tags: {
              studyxOutboundId: committed.outbound!.id,
              studyxTraceId: input.trace_id,
            },
          }) as Promise<{ message: { id: string } }>
        },
      )
      if ('continuationOutcome' in delivery) {
        state.pendingDeliveryReport = null
        state.phase = 'absorbed'
        state.errorCode = 'OUTBOUND_SUPERSEDED'
        emitTimings()
        return finish()
      }
      timings.send_ms = Date.now() - sendStartedAt
      if (Number.isFinite(occurredAtMs)) {
        // Returned createMessage is the first edge-owned proof that the
        // outbound is visible to the Botpress channel. Because the origin is
        // the inbound event timestamp, this includes the batching window.
        timings.event_to_visible_outbound_ms = Math.max(0, Date.now() - occurredAtMs)
        timings.event_to_visible_outbound_over_budget =
          timings.event_to_visible_outbound_ms >= VISIBLE_OUTBOUND_BUDGET_MS ? 1 : 0
      }
    } catch (error) {
      if (isTurnEvidencePersistenceError(error)) {
        state.phase = 'paused_error'; state.errorCode = 'TURN_EVIDENCE_UNAVAILABLE'; return finish()
      }
      if (!(error instanceof Error)) throw error
      timings.send_ms = Date.now() - sendStartedAt
      state.phase = 'paused_error'
      state.errorCode = errorCode(error)
      if (!isConfirmedPreSubmissionBlock(state.errorCode)) {
        state.deliveryStatus = null
        state.errorCode = 'OUTBOUND_SUBMISSION_AMBIGUOUS'
        safeLog('studyx.turn.delivery_submission_ambiguous', {
          trace_id: input.trace_id, outbound_id: committed.outbound.id, error_code: errorCode(error),
          provider_error: summarizeProviderError(error),
        })
        emitTimings()
        delivery = await holdAmbiguousSubmission(committed.outbound)
        heldAmbiguousSingle = true
      } else {
      state.deliveryStatus = 'failed'

      try {
        await step(
          'report-botpress-failure',
          () =>
            reportDelivery.execute({
              client,
              input: {
                outbound_id: committed.outbound!.id,
                trace_id: input.trace_id,
                status: 'failed',
                botpress_message_id: null,
                replayed: false,
                error_code: state.errorCode,
                delivery_attempt: committed.outbound!.delivery_attempt,
              },
            }),
          { maxAttempts: 1 }
        )
      } catch (reportError) {
      if (isTurnEvidencePersistenceError(reportError)) throw reportError
        if (!(reportError instanceof Error)) throw reportError
        safeLog('studyx.turn.delivery_report_failed', {
          trace_id: input.trace_id,
          turn_id: owned.turn_id,
          error_code: errorCode(reportError),
        })
      }

      safeLog('studyx.turn.delivery_failed', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        outbound_id: committed.outbound.id,
        error_code: state.errorCode,
      })
      emitTimings()
      return finish()
      }
    }

    // ---- Paso 12: reportar la entrega ------------------------------------
    state.deliveryStatus = 'submitted_to_botpress'
    const reportStartedAt = Date.now()
    await recoverDeliveryOperation(
        'report-botpress-submission',
        committed.outbound.id, delivery.message.id,
        () =>
          reportDelivery.execute({
            client,
            input: {
              outbound_id: committed.outbound!.id,
              trace_id: input.trace_id,
              status: 'submitted_to_botpress',
              botpress_message_id: delivery.message.id,
              replayed: false,
              error_code: null,
              delivery_attempt: committed.outbound!.delivery_attempt,
            },
          }),
      )
    if (!heldAmbiguousSingle) await reportChannelAcceptance('report-channel-acceptance', committed.outbound.id,
      delivery.message.id, committed.outbound.delivery_attempt)
      timings.delivery_report_ms = Date.now() - reportStartedAt

    await dispatchAcknowledgedCall()
    await scheduleCommercialFollowups(delivery.message.id)

    // ---- Opcional: adelantar el flush de Sheets ---------------------------
    // El backend ya encoló la proyección `payment_link_sent` (si corresponde)
    // dentro de `report-botpress-submission`. Este paso es puramente una
    // optimización de latencia percibida por el operador: pide drenar el
    // outbox unos segundos antes del próximo tick del cron. Nunca bloquea ni
    // afecta el resultado del turno — un fallo queda para el cron/runner
    // (spec §5).
    try {
      await step(
        'flush-lead-projection',
        () => flushLeadProjection.execute({ client, input: { trace_id: input.trace_id } }),
        { maxAttempts: 1 }
      )
    } catch (error) {
      if (isTurnEvidencePersistenceError(error)) throw error
      if (!(error instanceof Error)) throw error
      safeLog('studyx.turn.projection_flush_skipped', {
        trace_id: input.trace_id,
        turn_id: owned.turn_id,
        error_code: errorCode(error),
      })
    }

    state.phase = committed.next_state
    safeLog('studyx.turn.completed', {
      trace_id: input.trace_id,
      turn_id: owned.turn_id,
      batch_id: owned.batch.id,
      outbound_id: committed.outbound.id,
      botpress_message_id: delivery.message.id,
      botpress_message_replayed: false,
    })
    emitTimings({
      model: decisionModel,
      fast_path: commercialRoute.kind === 'deterministic',
    })
    return finish()
  },
})
