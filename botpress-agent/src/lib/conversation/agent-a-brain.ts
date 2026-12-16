import { DEFAULT_GEMINI_MULTIMODAL_MODEL, reportGeminiHttpError } from '../gemini-provider';
import { rejectedProfileValuesInReplyV1 } from './contact-profile-receipt-claims';
import { COURSE_MENTION_ROLES_V1 } from '../../../../src/shared/conversation/course-mentions';
import { PROACTIVE_CALL_OFFER_LIMIT_V1, messagesWithoutExactCallOfferV1 } from '../../../../src/shared/conversation/call-offer-format';
import { interpretsCall, canInterpretAvailability, matchesCurrentAvailabilityEvidence } from '../../../../src/shared/conversation/call-availability';
import { claimsImmediateCallDispatchV1 } from '../../../../src/shared/conversation/call-dispatch-claim';
import { SUPPORT_ISSUE_KINDS_V1 } from '../../../../src/shared/conversation/support-hold';
import type { ModelObservation } from '../observability/turn-evidence';
import { courseLogisticsInV1 } from '../../../../src/shared/conversation/course-logistics';
import { copyNamesCourseV1, inspectCourseBonusClaimsV1 } from '../../../../src/shared/conversation/course-bonus-claim';
import { eligibleContactRequestFieldsV1 } from './contact-profile-request-policy';
import { supportsChatPreferenceV1 } from './channel-preference-evidence';
import type { TurnRejectionV1 } from '../../schemas/turn-rejection'
import { hardClaimKindsInTextV1, splitClaimSentencesV1 } from '../../../../src/shared/conversation/hard-claims';
import {
  AgentATurnProposalV1Schema,
  TURN_REASONING_NEXT_STEPS_V1,
  ContactProfileUpdateV1Schema,
  ContactProfileRequestV1Schema,
  type AgentAContextV1,
  type AgentATurnProposalV1,
} from '../../schemas/agent-a-brain';
import {
  CONTACT_PROFILE_FIELDS_V1,
  CONTACT_PROFILE_OPERATIONS_V1,
  CONTACT_PROFILE_PURPOSES_V1,
  CONTACT_PROFILE_MAX_UPDATES_V1,
  CONTACT_PROFILE_MAX_REQUESTS_V1,
} from '../../../../src/shared/conversation/contact-profile-contract';
import {
  ComposedNarrativeV1Schema,
  ConversationMoveV1Schema,
  type ComposedNarrativeV1,
  type TurnPlanV1,
} from '../../schemas/conversation-pipeline';
import {
  buildAgentABrainInstructionsV1,
  buildAgentACommercialPlanInstructionsV1,
  hasDirectBonusContextV1,
} from '../../prompts/agent-a-brain-v1';
import {
  COMMERCIAL_TURN_PLAN_JSON_SCHEMA,
  CommercialTurnPlanV1Schema,
  type CommercialTurnPlanV1,
} from '../../schemas/agent-a-commercial-plan';
import { assertedCommercialClausesV1, assertedCommercialPricesV1 } from '../../../../src/features/orchestration/domain/commercial-truth-guard';
import { asksUnmetPaymentLinkRequirementV1 } from './payment-link-requirements';
import {
  extractProtectedFacts,
  extractUrlCandidates,
  isValueFreeNarrativePortable,
} from '../../utils/authorized-egress';
import {
  hasExplicitPurchaseDecline,
  hasTemporalPaymentDeferral,
} from '../../utils/payment-choice';
import {
  AGENT_A_DEEPSEEK_MODEL,
  resolveAgentADeepSeekModelV1,
} from '../../config/agent-a-model';

const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const DEEPSEEK_RESPONSES_URL = 'https://api.deepseek.com/responses';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const DEFAULT_AGENT_A_BRAIN_MODEL = 'openai/gpt-oss-120b';
export const DEFAULT_AGENT_A_BRAIN_OPENAI_MODEL = 'gpt-5.6-terra';
export const DEFAULT_AGENT_A_BRAIN_OPENAI_FALLBACK_MODEL = 'gpt-5.6-luna';
export const DEFAULT_AGENT_A_BRAIN_DEEPSEEK_MODEL = AGENT_A_DEEPSEEK_MODEL;
export const DEFAULT_AGENT_A_BRAIN_GEMINI_MODEL = DEFAULT_GEMINI_MULTIMODAL_MODEL;
export const AGENT_A_BRAIN_DEADLINE_MS = 4_500;
export const AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS = 15_000;
export const AGENT_A_BRAIN_OPENAI_DEADLINE_MS = 6_000;
export const AGENT_A_BRAIN_GEMINI_DEADLINE_MS = 8_000;

export class AgentABrainError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number | null = null,
    public readonly detail: string | null = null,
    public readonly retry_after_ms: number | null = null,
  ) {
    super(code);
    this.name = 'AgentABrainError';
  }
}

export interface GeneratedAgentATurnProposalV1 {
  readonly proposal: AgentATurnProposalV1;
  readonly provider: 'groq-direct' | 'google-ai-direct' | 'openai-direct' | 'deepseek-direct';
  readonly model: string;
  readonly latency_ms: number;
  readonly attempt_count: 1 | 2;
  readonly token_usage?: {
    readonly input_tokens: number;
    readonly cached_input_tokens: number;
    readonly output_tokens: number;
    readonly total_tokens: number;
  };
  /** Model-owned planning-pass reading used by the writer; repairs of the turn reuse it. */
  readonly commercial_plan?: CommercialTurnPlanV1;
  /** Physical planning requests made by this generation (0 or 1, never retried). */
  readonly planner_requests?: 0 | 1;
  readonly planner_status?: 'planned' | 'failed';
  readonly planner_failure_code?: string | null;
  readonly planner_latency_ms?: number;
}

function parseDeepSeekJsonContent(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```json[\t ]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
  return JSON.parse(fenced?.[1] ?? trimmed);
}

const DEEPSEEK_PROPOSAL_ROOT_FIELDS = new Set([
  'schema_version',
  'move',
  'secondary_moves',
  'vetoes',
  'course_reference',
  'area_reference',
  'payment_plan',
  'confidence',
  'response',
  'proposed_action',
  'chat_followup',
  'preserved_call_id',
  'call_destination',
  'course_mentions',
  'confirmed_phone',
  'profile_updates',
  'profile_requests',
  'support_issue',
  'used_fact_ids',
  'used_memory_ids',
  'memory_candidates',
  'repair_of',
  'turn_reasoning',
]);

function stripDeepSeekRootMetadata(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const root = Object.fromEntries(Object.entries(value).filter(([key]) => (
    DEEPSEEK_PROPOSAL_ROOT_FIELDS.has(key)
  )));
  if (typeof root.move !== 'string') return root;
  const {
    secondary_moves,
    vetoes,
    course_reference,
    area_reference,
    payment_plan,
    confidence,
    ...proposal
  } = root;
  return {
    ...proposal,
    move: {
      schema_version: root.schema_version,
      move: root.move,
      secondary_moves: Array.isArray(secondary_moves) ? secondary_moves : [],
      vetoes: Array.isArray(vetoes) ? vetoes : [],
      course_reference,
      area_reference,
      payment_plan,
      confidence: typeof confidence === 'number' ? confidence : 1,
    },
  };
}

type ProfileUpdates = NonNullable<AgentATurnProposalV1['profile_updates']>;

function validProfileUpdates(value: unknown): ProfileUpdates {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const updates = (value as Record<string, unknown>).profile_updates;
  if (!Array.isArray(updates) || updates.length > CONTACT_PROFILE_MAX_UPDATES_V1) return [];
  return updates.flatMap((update) => {
    const parsed = ContactProfileUpdateV1Schema.safeParse(update);
    return parsed.success ? [parsed.data] : [];
  });
}

function carryProfileInterpretation(value: unknown, prior: ProfileUpdates): unknown {
  if (prior.length === 0 || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  // A present array is the final semantic interpretation, including an
  // explicit empty array withdrawing a mistaken observation. Only legacy
  // omission can carry earlier valid structure into a shape-only repair.
  if (Object.hasOwn(value, 'profile_updates')) return value;
  return { ...value, profile_updates: prior };
}

function profileRepairEvidence(value: unknown, updates: ProfileUpdates): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const rawRequests = (value as Record<string, unknown>).profile_requests;
  const requests = Array.isArray(rawRequests) && rawRequests.length <= CONTACT_PROFILE_MAX_REQUESTS_V1
    ? rawRequests.flatMap((request) => {
      const parsed = ContactProfileRequestV1Schema.safeParse(request);
      return parsed.success ? [parsed.data] : [];
    }) : [];
  if (updates.length === 0 && requests.length === 0) return '';
  return `\nThe prior output contained these structurally valid contact observations: ${JSON.stringify(updates)}. Preserve their evidence unless you correct their interpretation. Prior question metadata: ${JSON.stringify(requests)}. Rebuild profile_requests against the final response.messages indexes; do not retain an index for a rewritten or removed question.`;
}

function extractResponsesTokenUsage(payload: unknown): GeneratedAgentATurnProposalV1['token_usage'] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const usage = (payload as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const values = usage as Record<string, unknown>;
  const inputTokens = values.input_tokens;
  const outputTokens = values.output_tokens;
  const totalTokens = values.total_tokens;
  if (
    !Number.isSafeInteger(inputTokens) || Number(inputTokens) < 0
    || !Number.isSafeInteger(outputTokens) || Number(outputTokens) < 0
    || !Number.isSafeInteger(totalTokens) || Number(totalTokens) < 0
  ) return undefined;
  const details = values.input_tokens_details;
  const cached = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).cached_tokens
    : 0;
  const cachedInputTokens = Number.isSafeInteger(cached) && Number(cached) >= 0
    ? Math.min(Number(inputTokens), Number(cached))
    : 0;
  return {
    input_tokens: Number(inputTokens),
    cached_input_tokens: cachedInputTokens,
    output_tokens: Number(outputTokens),
    total_tokens: Number(totalTokens),
  };
}

function addTokenUsage(
  left: GeneratedAgentATurnProposalV1['token_usage'],
  right: GeneratedAgentATurnProposalV1['token_usage'],
): GeneratedAgentATurnProposalV1['token_usage'] {
  if (!left) return right;
  if (!right) return left;
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    cached_input_tokens: left.cached_input_tokens + right.cached_input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
  };
}

export const AGENT_A_COMMERCIAL_PLAN_DEADLINE_MS = 6_000;

export interface CommercialTurnPlanResultV1 {
  readonly plan: CommercialTurnPlanV1 | null;
  readonly status: 'planned' | 'failed';
  readonly failure_code: string | null;
  readonly latency_ms: number;
  readonly token_usage?: GeneratedAgentATurnProposalV1['token_usage'];
}

/**
 * Planning pass (model-owned): one request, no retry, bounded deadline.
 * Never throws: any failure returns plan=null and the writer runs with the
 * original context, so a planner failure can never silence the turn.
 * The backend does not read or judge the plan; it authorizes nothing.
 */
export async function generateCommercialTurnPlanV1(input: {
  readonly context: AgentAContextV1;
  readonly apiKey: string;
  readonly signal: AbortSignal;
  readonly model?: string;
  readonly timeout_ms?: number;
  readonly observe?: (event: ModelObservation) => void;
}): Promise<CommercialTurnPlanResultV1> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const parentAbort = () => controller.abort();
  const timeout = setTimeout(() => controller.abort(), Math.min(
    AGENT_A_COMMERCIAL_PLAN_DEADLINE_MS,
    Math.max(1, input.timeout_ms ?? AGENT_A_COMMERCIAL_PLAN_DEADLINE_MS),
  ));
  input.signal.addEventListener('abort', parentAbort, { once: true });
  if (input.signal.aborted) controller.abort();
  let tokenUsage: GeneratedAgentATurnProposalV1['token_usage'];
  const finish = (plan: CommercialTurnPlanV1 | null, failureCode: string | null): CommercialTurnPlanResultV1 => {
    const result: CommercialTurnPlanResultV1 = {
      plan, status: plan ? 'planned' : 'failed', failure_code: failureCode,
      latency_ms: Date.now() - startedAt, ...(tokenUsage ? { token_usage: tokenUsage } : {}),
    };
    input.observe?.({ kind: 'commercial_plan', status: result.status, failure_code: failureCode,
      latency_ms: result.latency_ms, plan });
    return result;
  };
  try {
    const model = resolveAgentADeepSeekModelV1(input.model);
    let response: Response;
    try {
      response = await fetch(DEEPSEEK_RESPONSES_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${input.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          instructions: buildAgentACommercialPlanInstructionsV1(input.context),
          input: `Current customer messages: ${JSON.stringify(input.context.turn.batch_messages.map((message) => message.text))}\nReturn only the CommercialTurnPlanV1 JSON object.`,
          reasoning: { effort: 'none' },
          temperature: 0.2,
          stream: false,
          max_output_tokens: 900,
          text: { format: { type: 'json_schema', name: 'studyx_agent_a_commercial_turn_plan_v1', schema: commercialTurnPlanWireSchemaV1() } },
        }),
        signal: controller.signal,
      });
    } catch {
      return finish(null, controller.signal.aborted ? 'PLANNER_TIMEOUT' : 'PLANNER_NETWORK_ERROR');
    }
    if (!response.ok) return finish(null, `PLANNER_HTTP_${response.status}`);
    let payload: unknown;
    try { payload = await response.json(); } catch { return finish(null, 'PLANNER_INVALID_RESPONSE'); }
    tokenUsage = extractResponsesTokenUsage(payload);
    const content = extractResponsesContent(payload);
    if (content === null) return finish(null, 'PLANNER_EMPTY_RESPONSE');
    let decoded: unknown;
    try { decoded = parseDeepSeekJsonContent(content); } catch { return finish(null, 'PLANNER_INVALID_JSON'); }
    const parsed = CommercialTurnPlanV1Schema.safeParse(decoded);
    if (!parsed.success) return finish(null, 'PLANNER_INVALID_SCHEMA');
    // An unknown course code is not evidence of focus; keep the rest of the reading.
    const knownFocus = parsed.data.course_focus !== null
      && input.context.catalog.available_offerings.some(offering => offering.code === parsed.data.course_focus);
    return finish(knownFocus ? parsed.data : { ...parsed.data, course_focus: null }, null);
  } catch {
    return finish(null, 'PLANNER_UNKNOWN_ERROR');
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', parentAbort);
  }
}

/** The plan classifies the current message with the same move contract as the proposal. */
export function commercialTurnPlanWireSchemaV1() {
  const { current_move: _move, ...properties } = COMMERCIAL_TURN_PLAN_JSON_SCHEMA.properties;
  return {
    ...COMMERCIAL_TURN_PLAN_JSON_SCHEMA,
    properties: {
      current_move: { type: 'string', enum: [...MOVE_KINDS], description: MOVE_SEMANTICS },
      ...properties,
    },
  };
}


export async function generateDeepSeekAgentATurnProposalV1(input: {
  readonly observe?: (event: ModelObservation) => void;
  readonly context: AgentAContextV1;
  readonly apiKey: string;
  readonly signal: AbortSignal;
  readonly model?: string;
  readonly timeout_ms?: number;
  readonly conversation_only?: boolean;
  /** Rule B may authorize invitation copy while all physical actions stay fenced. */
  readonly on_provider_request?: () => void;
  /** Run the model-owned planning pass before the first draft of a turn. */
  readonly commercial_planning?: boolean;
}): Promise<GeneratedAgentATurnProposalV1> {
  const model = resolveAgentADeepSeekModelV1(input.model);
  // Planning runs once, for the first draft only. Repairs and continuations
  // reuse context.commercial_plan from that draft and never plan again.
  let plannerRequests: 0 | 1 = 0;
  let plannerTokenUsage: GeneratedAgentATurnProposalV1['token_usage'];
  let plannerOutcome: Pick<CommercialTurnPlanResultV1, 'status' | 'failure_code' | 'latency_ms'> | null = null;
  let writerContext = input.context;
  if (input.commercial_planning === true && input.conversation_only !== true
    && !input.context.turn_rejection && !input.context.commercial_plan) {
    plannerRequests = 1;
    const planned = await generateCommercialTurnPlanV1({
      context: input.context, apiKey: input.apiKey, signal: input.signal, model, observe: input.observe,
    });
    plannerTokenUsage = planned.token_usage;
    plannerOutcome = { status: planned.status, failure_code: planned.failure_code, latency_ms: planned.latency_ms };
    if (planned.plan) writerContext = { ...writerContext, commercial_plan: planned.plan };
  }
  const timeoutMs = Math.min(
    AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS,
    Math.max(1, input.timeout_ms ?? AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS),
  );
  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const parentAbort = () => controller.abort();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  input.signal.addEventListener('abort', parentAbort, { once: true });
  if (input.signal.aborted) controller.abort();

  try {
    let accumulatedTokenUsage: GeneratedAgentATurnProposalV1['token_usage'];
    let retryDiagnostic: string | null = null;
    let recoveredProfileUpdates: ProfileUpdates = [];
    let retryProfileEvidence = '';
    // Receipt for a payment-link request that was not executed: no link exists and the
    // request is still being processed. Instruction to the model, never customer text.
    const linkNotCreatedNote = (writerContext.turn_rejection?.rejections ?? []).some((reason) => (
      reason.subject === 'send_payment_link' || reason.subject.startsWith('payment_reservation:')
      || reason.code === 'PLAN_NOT_SELECTED' || reason.code === 'COURSE_NOT_RESOLVED'))
      ? '\nThe payment link was NOT created and the request is still being processed. Never say or imply that a link is being sent now, that it was sent, or that anything depends on a payment being credited. Keep the course and plan the customer chose.'
      : '';
    for (const attempt of [1, 2] as const) {
      input.on_provider_request?.();
      let response: Response;
      try {
        response = await fetch(DEEPSEEK_RESPONSES_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            instructions: buildAgentABrainInstructionsV1(writerContext)
              + (input.conversation_only ? `\nThe requested operation was not executed. This is a conversation-only continuation from the structured turn_rejection. Answer the customer in your own usual voice using the actual context and explain or ask for the relevant missing information. Do not claim an effect succeeded, repeat an action, invent a provider cause, or ask the customer to repeat a message that is already in context. Preserve the customer intent with the accurate structured move; never use unknown merely because the physical action is fenced. Use proposed_action none. Use no call_offer. These are internal effect boundaries, not wording instructions.${linkNotCreatedNote}` : ''),
            input: `Current customer messages: ${JSON.stringify(writerContext.turn.batch_messages.map((message) => message.text))}\nAnswer these messages and return only the single AgentATurnProposalV1 JSON object.${retryDiagnostic ? `\nThe previous output failed validation at ${retryDiagnostic}. Return a corrected full object. ${naturalnessRepairDirectiveV1(writerContext)}${retryProfileEvidence}` : ''}`,
            reasoning: { effort: 'none' },
            temperature: 0.2,
            stream: false,
            max_output_tokens: 1600,
            text: {
              format: {
                type: 'json_schema',
                name: 'studyx_agent_a_turn_proposal_v1',
                schema: proposalJsonSchema(writerContext, input.conversation_only),
              },
            },
          }),
          signal: controller.signal,
        });
      } catch {
        throw new AgentABrainError(
          timedOut ? 'BRAIN_DEEPSEEK_TIMEOUT' : 'BRAIN_DEEPSEEK_NETWORK_ERROR',
        );
      }
      if (!response.ok) {
        throw new AgentABrainError(
          response.status === 429
            ? 'BRAIN_DEEPSEEK_RATE_LIMITED'
            : `BRAIN_DEEPSEEK_HTTP_${response.status}`,
          response.status,
          null,
          retryAfterMs(response),
        );
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new AgentABrainError(
          timedOut ? 'BRAIN_DEEPSEEK_TIMEOUT' : 'BRAIN_DEEPSEEK_INVALID_RESPONSE',
          response.status,
        );
      }
      accumulatedTokenUsage = addTokenUsage(
        accumulatedTokenUsage,
        extractResponsesTokenUsage(payload),
      );
      const content = extractResponsesContent(payload);
      input.observe?.({ kind: 'model_raw', raw_content: content, provider: 'deepseek-direct', model, attempt: attempt, status: response.status });
      if (content === null) throw new AgentABrainError('BRAIN_DEEPSEEK_EMPTY_RESPONSE', response.status);
      let decoded: unknown;
      try {
        decoded = parseDeepSeekJsonContent(content);
      } catch {
        input.observe?.({ kind: 'model_schema_rejected', code: 'BRAIN_DEEPSEEK_INVALID_JSON', subject: 'root', attempt });
        if (attempt === 1 && !input.conversation_only && !controller.signal.aborted) { retryDiagnostic = 'root:invalid_json'; continue; }
        throw new AgentABrainError('BRAIN_DEEPSEEK_INVALID_JSON', response.status);
      }
      let proposal: AgentATurnProposalV1;
      try {
        proposal = parseAgentATurnProposalV1(
          carryProfileInterpretation(stripDeepSeekRootMetadata(decoded), recoveredProfileUpdates),
          writerContext,
        );
      } catch (error) {
        input.observe?.({ kind: 'model_schema_rejected', code: error instanceof AgentABrainError ? error.code : 'BRAIN_INVALID_SCHEMA',
          subject: error instanceof AgentABrainError ? error.detail : null, attempt });
        if (
          attempt === 1
          && !input.conversation_only
          && error instanceof AgentABrainError
          && error.code === 'BRAIN_INVALID_SCHEMA'
          && !controller.signal.aborted
        ) {
          retryDiagnostic = error.detail ?? 'root:invalid_schema';
          recoveredProfileUpdates = validProfileUpdates(decoded);
          retryProfileEvidence = profileRepairEvidence(decoded, recoveredProfileUpdates);
          continue;
        }
        throw error;
      }
      const tokenUsage = addTokenUsage(plannerTokenUsage, accumulatedTokenUsage);
      return {
        proposal,
        provider: 'deepseek-direct',
        model,
        latency_ms: Date.now() - startedAt,
        attempt_count: attempt,
        ...(tokenUsage
          ? { token_usage: tokenUsage }
          : {}),
        ...(writerContext.commercial_plan ? { commercial_plan: writerContext.commercial_plan } : {}),
        ...(plannerRequests === 1 ? { planner_requests: plannerRequests } : {}),
        ...(plannerOutcome ? { planner_status: plannerOutcome.status,
          planner_failure_code: plannerOutcome.failure_code, planner_latency_ms: plannerOutcome.latency_ms } : {}),
      };
    }
    throw new AgentABrainError('BRAIN_INVALID_SCHEMA');
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', parentAbort);
  }
}

function geminiRequestBody(context: AgentAContextV1): unknown {
  return {
    systemInstruction: { parts: [{ text: buildAgentABrainInstructionsV1(context) }] },
    contents: [{
      role: 'user',
      parts: [{ text: 'Return only the single AgentATurnProposalV1 JSON object.' }],
    }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
    },
  };
}

function extractGeminiContent(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const content = candidates[0] && typeof candidates[0] === 'object'
    ? (candidates[0] as { content?: unknown }).content
    : null;
  const parts = content && typeof content === 'object'
    ? (content as { parts?: unknown }).parts
    : null;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const text = parts[0] && typeof parts[0] === 'object'
    ? (parts[0] as { text?: unknown }).text
    : null;
  return typeof text === 'string' ? text : null;
}

export async function generateGeminiAgentATurnProposalV1(input: {
  readonly observe?: (event: ModelObservation) => void;
  readonly context: AgentAContextV1;
  readonly apiKey: string;
  readonly signal: AbortSignal;
  readonly model?: string;
  readonly timeout_ms?: number;
}): Promise<GeneratedAgentATurnProposalV1> {
  const model = input.model?.trim() || DEFAULT_AGENT_A_BRAIN_GEMINI_MODEL;
  const timeoutMs = Math.min(
    AGENT_A_BRAIN_GEMINI_DEADLINE_MS,
    Math.max(1, input.timeout_ms ?? AGENT_A_BRAIN_GEMINI_DEADLINE_MS),
  );
  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const parentAbort = () => controller.abort();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  input.signal.addEventListener('abort', parentAbort, { once: true });
  if (input.signal.aborted) controller.abort();

  try {
    let response: Response;
    try {
      response = await fetch(
        `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': input.apiKey },
          body: JSON.stringify(geminiRequestBody(input.context)),
          signal: controller.signal,
        },
      );
    } catch {
      throw new AgentABrainError(timedOut ? 'BRAIN_GEMINI_TIMEOUT' : 'BRAIN_GEMINI_NETWORK_ERROR');
    }
    if (!response.ok) {
      reportGeminiHttpError('brain', response.status);
      throw new AgentABrainError(`BRAIN_GEMINI_HTTP_${response.status}`, response.status);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AgentABrainError('BRAIN_GEMINI_INVALID_RESPONSE', response.status);
    }
    const content = extractGeminiContent(payload);
    input.observe?.({ kind: 'model_raw', raw_content: content, provider: 'google-ai-direct', model, attempt: 1, status: response.status });
    if (content === null) throw new AgentABrainError('BRAIN_GEMINI_EMPTY_RESPONSE', response.status);
    let decoded: unknown;
    try {
      decoded = JSON.parse(content);
    } catch {
      throw new AgentABrainError('BRAIN_GEMINI_INVALID_JSON', response.status);
    }
    return {
      proposal: parseAgentATurnProposalV1(decoded, input.context),
      provider: 'google-ai-direct',
      model,
      latency_ms: Date.now() - startedAt,
      attempt_count: 1,
    };
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', parentAbort);
  }
}

const MOVE_KINDS = [
  'greeting', 'browse_catalog', 'select_area', 'select_course', 'ask_course_information',
  'continue_by_chat', 'request_call', 'decline_call', 'ask_payment_options',
  'select_payment_plan', 'defer_payment', 'request_payment_link', 'report_payment',
  'ask_current_state', 'provide_contact_details', 'decline_purchase', 'price_objection',
  'explicit_promotion_request', 'request_course_program', 'unknown',
] as const;
const SECONDARY_MOVE_KINDS = MOVE_KINDS.filter(
  (kind) => kind !== 'greeting' && kind !== 'unknown',
);
const MEMORY_TYPES = [
  'study_goal', 'study_context', 'preference', 'constraint',
  'objection', 'timeline', 'contact_preference',
] as const;
const PAYMENT_PLANS = ['monthly_12', 'monthly_6', 'one_time'] as const;
const COURSE_REFERENCE_MOVES = new Set([
  'select_course', 'ask_course_information', 'request_call', 'ask_payment_options',
  'select_payment_plan', 'defer_payment', 'request_payment_link', 'decline_purchase',
  'request_course_program',
]);
const AREA_REFERENCE_MOVES = new Set(['browse_catalog', 'select_area']);
const PAYMENT_PLAN_MOVES = new Set(['select_payment_plan', 'defer_payment', 'request_payment_link']);
const MOVE_SEMANTICS = `Classify only the current customer message, using prior state solely to resolve short contextual replies. continue_by_chat and decline_call require an explicit channel preference or a refusal of a pending call offer; study goals and ordinary diagnostic replies are not channel choices. greeting is a current greeting or social opening. report_payment requires an explicit current-message claim that payment already happened; never use it for a greeting, a status question, a future intention, or merely because a link was sent earlier. ask_current_state is a question about what is already selected, sent, or recorded. provide_contact_details means the current message actually supplies identity details. select_course requires exactly one resolved canonical course_reference; use browse_catalog when you present several courses and ask the customer to choose. select_payment_plan records a chosen plan; request_payment_link requires an explicit request to receive or advance with the link; an enrollment or purchase signal ("dale, cómo me inscribo", "quiero pagar") advances with it even while contact data is still being collected, and ask_payment_options is only for presenting or choosing plans. Map postponement expressions such as "lo voy a pensar", "tengo que pensarlo", "no ahora" and "no me quiero inscribir todavía" to defer_payment. decline_purchase requires an explicit definitive refusal to purchase; postponement is not a definitive refusal. price_objection requires a price complaint in the current message (an earlier objection is not a new one). explicit_promotion_request requires the current message to ask for a better promotion or a specific bonus course; a clarification such as "me regalas otro curso?" or "dos por uno?" about the current offer is ask_course_information. request_course_program is a request for a course program or syllabus, including a yes to the advisor's offer to share it. ask_payment_options never triggers a promotion. unknown is only for meaning that remains unresolved after applying awaiting_reply.`;

function normalizedCurrentCustomerTextV1(context: AgentAContextV1): string {
  return context.turn.batch_messages
    .map((message) => message.text)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

function naturalnessRepairDirectiveV1(context: AgentAContextV1): string {
  void context;
  return 'Preserve the customer intent and the natural rhythm of the original answer. Use one or two short messages as needed, change only the rejected fact or action, and do not add unsupported claims.';
}

function closedObject(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function proposalJsonSchema(context: AgentAContextV1, conversationOnly = false): unknown {
  const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] };
  const profileFields = {
    type: 'array', minItems: 1, maxItems: 4, uniqueItems: true,
    items: { type: 'string', enum: [...CONTACT_PROFILE_FIELDS_V1] },
  };
  // The provider and the runtime must agree on which fields are missing.
  // A trusted channel phone is already canonical intake; allowing it in a
  // collect request made both generations ask for it and then fail locally.
  // Clarification remains available for an explicit correction/ambiguity.
  const collectableFields = eligibleContactRequestFieldsV1({
    values: context.customer.contact_intake, mode: 'collect', rejection: context.turn_rejection,
    collectable_confirmed_fields: (context.capabilities.call_contact_requirements ?? [])
      .filter(({ reason }) => reason === 'written_whatsapp_confirmation_required')
      .map(({ field }) => field),
  });
  const clarifiableFields = eligibleContactRequestFieldsV1({
    values: context.customer.contact_intake, mode: 'clarify', rejection: context.turn_rejection,
  });
  const profileRequest = (mode: 'collect' | 'clarify', fields: readonly string[]) => closedObject({
    message_index: { type: 'integer', minimum: 0 },
    fields: { ...profileFields, maxItems: fields.length,
      items: { type: 'string', enum: [...fields] } },
    purpose: { type: 'string', enum: [...CONTACT_PROFILE_PURPOSES_V1] },
    mode: { type: 'string', enum: [mode] },
  });
  const profileRequestAlternatives = [
    ...(collectableFields.length ? [profileRequest('collect', collectableFields)] : []),
    ...(clarifiableFields.length ? [profileRequest('clarify', clarifiableFields)] : []),
  ];
  const move = closedObject({
    schema_version: { type: 'integer', enum: [1] },
    move: { type: 'string', enum: [...MOVE_KINDS], description: MOVE_SEMANTICS },
    secondary_moves: {
      type: 'array',
      maxItems: 2,
      description: 'Additional distinct compatible intentions explicitly present in the current customer message. Never infer one and never include greeting or unknown.',
      items: { type: 'string', enum: [...SECONDARY_MOVE_KINDS] },
    },
    vetoes: {
      type: 'array',
      maxItems: 3,
      description: 'Include a veto only when the current customer message explicitly refuses that action: call, payment_link, or purchase. Otherwise return an empty array.',
      items: { type: 'string', enum: ['call', 'payment_link', 'purchase'] },
    },
    course_reference: {
      ...nullableString,
      description: 'Use null unless a course-scoped move applies. It is required whenever move or secondary_moves includes select_course: return the exact canonical code from catalog.available_offerings or catalog.candidate_offerings.',
    },
    area_reference: nullableString,
    payment_plan: { anyOf: [{ type: 'string', enum: [...PAYMENT_PLANS] }, { type: 'null' }] },
    confidence: { type: 'number' },
  });
  const courseBonus = context.capabilities.course_bonus;
  const eligibleDynamicBonusCodes = courseBonus?.enabled || courseBonus?.bonus_selection_mode === 'any_active_course'
    ? context.catalog.available_offerings
      .map((offering) => offering.code)
      .filter((code) => code !== courseBonus.interest_offering_code)
    : [];
  const promotionReviewAlternatives = courseBonus?.may_request_review
    ? courseBonus.bonus_selection_mode === 'any_active_course'
      ? eligibleDynamicBonusCodes.length > 0
        ? [closedObject({
          type: { type: 'string', enum: ['request_promotion_review'] },
          reason: { type: 'string', enum: ['persistent_price_objection'] },
          bonus_offering_code: { type: 'string', enum: eligibleDynamicBonusCodes },
        })]
        : []
      : [closedObject({
        type: { type: 'string', enum: ['request_promotion_review'] },
        reason: { type: 'string', enum: ['persistent_price_objection'] },
      })]
    : [];
  // The model chooses among the backend's authorized set (affinity row, bridges,
  // courses the customer named), plus the literal swap target when there is one.
  const authorizedDirectBonusCodes = courseBonus?.bonus_candidates
    ? new Set([...courseBonus.bonus_candidates.map(candidate => candidate.code),
      ...(courseBonus.rule_bonus ? [courseBonus.rule_bonus.bonus_offering_code] : [])]) : null;
  const directBonusCodes = eligibleDynamicBonusCodes.filter(code => !courseBonus?.bonus_offerings.some(o => o.code === code)
    && (authorizedDirectBonusCodes === null || authorizedDirectBonusCodes.has(code)));
  const directBonusAlternatives = courseBonus?.enabled && courseBonus.may_offer_bonus
    && courseBonus.interest_offering_code && directBonusCodes.length
    ? [closedObject({type:{type:'string',enum:['offer_course_bonus']},
      interest_offering_code:{type:'string',enum:[courseBonus.interest_offering_code]},
      bonus_offering_code:{type:'string',enum:directBonusCodes},
      motive:closedObject({kind:{type:'string',enum:['price_objection','promotion_rejection','better_promotion_request','purchase_decline']},
        quote:{type:'string',minLength:1,maxLength:2_048,description:'Verbatim text from the customer\'s CURRENT messages that motivates the bonus.'}})})] : [];
  const acceptanceAlternatives = courseBonus?.may_accept_offer
    ? hasDirectBonusContextV1(context)
      ? courseBonus.promotion_code && courseBonus.promotion_cycle_id && courseBonus.interest_offering_code && courseBonus.offer_version
        ? [closedObject({type:{type:'string',enum:['accept_promotion']},
          promotion_code:{type:'string',enum:[courseBonus.promotion_code]},
          promotion_cycle_id:{type:'string',enum:[courseBonus.promotion_cycle_id]},
          interest_offering_code:{type:'string',enum:[courseBonus.interest_offering_code]},
          offer_version:{type:'integer',enum:[courseBonus.offer_version]}})] : []
      : [closedObject({type:{type:'string',enum:['accept_promotion']}})] : [];
  const sendPaymentLinkProperties: Record<string, unknown> = {
    type: { type: 'string', enum: ['send_payment_link'] },
    offering_code: { type: 'string' },
    payment_plan: { type: 'string', enum: [...PAYMENT_PLANS] },
  };
  if (courseBonus?.may_send_promoted_payment && courseBonus.promotion_code) {
    sendPaymentLinkProperties.promotion_code = {
      type: 'string',
      enum: [courseBonus.promotion_code],
    };
  }
  const proposedAction = {
    anyOf: [
      closedObject({ type: { type: 'string', enum: ['none'] } }),
      closedObject({
        type: { type: 'string', enum: ['request_call_now'] },
        ...(interpretsCall(context.capabilities.call_execution?.next_step) ? {
          availability: closedObject({
            kind: {type:'string',enum:['availability_reply']},
            source_message_id: {type:'string',enum:context.turn.batch_messages.map(m=>m.id)},
            source_quote: {type:'string',minLength:1,maxLength:4096},
          }),
        } : {}),
        reason: { type: 'string', enum: ['direct_request', 'accepted_offer'] },
      }),
      ...(courseBonus?.may_schedule_checkin ? [closedObject({
        type: { type: 'string', enum: ['schedule_price_objection_checkin'] },
        reason: { type: 'string', enum: ['price_objection'] },
      })] : []),
      ...promotionReviewAlternatives,
      ...directBonusAlternatives,
      ...acceptanceAlternatives,
      ...sendableProgramCodesV1(context).length ? [closedObject({
        type: { type: 'string', enum: ['send_course_program'] },
        offering_code: { type: 'string', enum: sendableProgramCodesV1(context) },
      })] : [],
      closedObject(sendPaymentLinkProperties),
      closedObject({
        type: { type: 'string', enum: ['send_test_payment_link'] },
        offering_code: { type: 'string' },
      }),
    ],
  };
  if (conversationOnly) {
    proposedAction.anyOf = [closedObject({ type: { type: 'string', enum: ['none'] } })];
  }
  const chatEvidence = {
    source_message_id: { type: 'string', format: 'uuid' },
    source_quote: { type: 'string', minLength: 1, maxLength: 4096 },
  };
  const chatSlot = {
    scheduled_at: { type: 'string', format: 'date-time' },
    topic: { type: 'string', minLength: 1, maxLength: 280 },
  };
  const chatType = (type: string) => ({ type: 'string', enum: [type] });
  const chatFollowup = context.capabilities.chat_followup;
  return closedObject({
    schema_version: { type: 'integer', enum: [1] },
    move,
    ...(chatFollowup && !conversationOnly ? { chat_followup: { anyOf: [
      { type: 'null' },
      closedObject({ type: chatType('offer'), ...chatSlot,
        offer_message: { type: 'string', minLength: 1, maxLength: 2000 } }),
      ...(chatFollowup.pending_offer ? [closedObject({ type: chatType('accept'),
        offer_id: { type: 'string', enum: [chatFollowup.pending_offer.id] }, ...chatEvidence })] : []),
      closedObject({ type: chatType('request'), ...chatSlot, ...chatEvidence }),
      ...(chatFollowup.pending_offer || chatFollowup.scheduled_at
        ? [closedObject({ type: chatType('cancel'), ...chatEvidence })] : []),
    ] } } : {}),
    response: closedObject({
      messages: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: { type: 'string', maxLength: 2_000 },
        description: 'One coherent reply split into one or two messages only. Answer the complete logical customer intervention before advancing once.',
      },
      call_offer: {
        anyOf: conversationOnly ? [{ type: 'null' }] : [{ type: 'string', maxLength: 2_000 }, { type: 'null' }],
        description: 'Optional short and natural call invitation. Follow the call policy in the instructions; a natural question is allowed.',
      },
    }),
    proposed_action: proposedAction,
    ...(!conversationOnly && ['requested', 'dispatching'].includes(context.commercial_state.active_call?.status ?? '') ? {
      preserved_call_id: { anyOf: [
        { type: 'string', enum: [context.commercial_state.active_call!.call_id] }, { type: 'null' },
      ] },
    } : {}),
    call_destination: {
      anyOf: [
        closedObject({
          phone_e164: {
            type: 'string',
            pattern: '^\\+[1-9]\\d{7,14}$',
            description: 'Complete international number explicitly provided for this one line call.',
          },
          source_message_id: {
            type: 'string',
            format: 'uuid',
            description: 'Exact inbound message id that explicitly requested this call destination.',
          },
          source_quote: {
            type: 'string', minLength: 1, maxLength: 4_096,
            description: 'Verbatim excerpt from that inbound message containing the complete number.',
          },
        }),
        { type: 'null' },
      ],
      description: 'One-call PSTN destination evidence. Null unless the customer explicitly chose another number for this call. Never use it as a contact update.',
    },
    course_mentions: {
      type: 'array', maxItems: 50,
      description: 'Declare the actual role of every named canonical course, including names in response.call_offer. Empty only when no course is named. Metadata never authorizes a course, gift or action; do not relabel a free benefit as an alternative or separate paid purchase.',
      items: closedObject({
        offering_code: { type: 'string', description: 'Exact canonical offering code from the authorized catalog.' },
        role: { type: 'string', enum: [...COURSE_MENTION_ROLES_V1] },
      }),
    },
    confirmed_phone: { ...nullableString, description: "The complete phone the customer confirms from the immediately previous assistant turn; otherwise null. Never infer a country code without customer confirmation." },
    profile_updates: {
      type: 'array', maxItems: CONTACT_PROFILE_MAX_UPDATES_V1,
      description: 'Your interpretation of the customer\'s own contact data, with actual inbound source IDs and verbatim source quotes. Return an empty array when there is no supported update. A profile version is backend-owned and must never be generated.',
      items: closedObject({
        field: { type: 'string', enum: [...CONTACT_PROFILE_FIELDS_V1] },
        value: { anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }] },
        operation: { type: 'string', enum: [...CONTACT_PROFILE_OPERATIONS_V1] },
        source_message_id: { type: 'string', format: 'uuid', description: 'An actual customer.contact_profile.sources id or current inbound message id; never a logical history-turn id.' },
        source_quote: { type: 'string', minLength: 1, maxLength: 4_096, description: 'Verbatim source evidence. Prefer the exact value excerpt for set/correct; quote explicit retraction words for retract.' },
      }),
    },
    profile_requests: {
      type: 'array', maxItems: profileRequestAlternatives.length ? CONTACT_PROFILE_MAX_REQUESTS_V1 : 0,
      description: 'For each question collecting or clarifying contact data, identify the response.messages bubble and the fields it requests. Return an empty array when no data is requested.',
      items: profileRequestAlternatives.length ? { anyOf: profileRequestAlternatives }
        : profileRequest('clarify', CONTACT_PROFILE_FIELDS_V1),
    },
    support_issue: {
      anyOf: [
        closedObject({
          status: { type: 'string', enum: ['open', 'resolved'] },
          kind: { type: 'string', enum: [...SUPPORT_ISSUE_KINDS_V1] },
          source_message_id: { type: 'string', format: 'uuid', description: 'Exact current inbound message id that states the problem or its resolution.' },
          source_quote: { type: 'string', minLength: 1, maxLength: 4_096, description: 'Verbatim excerpt of that customer message.' },
        }),
        { type: 'null' },
      ],
      description: 'Null unless THIS message is a student reporting an open problem (access, campus, certificate, charge, course change, complaint) or saying it is resolved. A failed payment before buying is not a student problem. It never authorizes any action.',
    },
    // Structured observations come before the internal reasoning so they are not crowded out by it.
    memory_candidates: {
      type: 'array',
      maxItems: 10,
      description: 'Record your interpretation of explicit customer statements with a verbatim inbound source_quote. For a customer confirmation that price is the only barrier, use type constraint, key price_only_barrier, value confirmed; if the customer reports another barrier, use the same type/key with value other_barriers_reported. Omit this observation when unknown. For an explicit purchase decline use type objection, key purchase_decline. For an actual price objection use type objection, key price_objection; a budget limit ("no me alcanza", "estoy muy justo", "está caro") is a price_objection, not a custom constraint key. The source_quote must be verbatim customer text. These are recorded observations, not permissions or sales-step instructions.',
      items: closedObject({
        type: { type: 'string', enum: [...MEMORY_TYPES] },
        key: { type: 'string' },
        value: { type: 'string' },
        source_quote: { type: 'string' },
        confidence: { type: 'number' },
      }),
    },
    // The single repair must echo its actual rejection. Omitting this field
    // from a closed provider schema made every conforming repair fail the
    // resolver's correlation check, even when its rewritten text was valid.
    repair_of: context.turn_rejection
      ? closedObject({
        rejection_id: { type: 'string', enum: [context.turn_rejection.rejection_id] },
        attempt: { type: 'integer', enum: [1] },
      })
      : { type: 'null' },
    turn_reasoning: {
      ...closedObject({
        phase: { type: 'string', maxLength: 120 },
        customer_now: { type: 'string', maxLength: 400, description: 'What the customer wants or doubts right now.' },
        already_said: { type: 'string', maxLength: 400, description: 'Internal evidence of prior content and questions, including whether answered, declined or unanswered; not a conversation policy.' },
        customer_goal: { type: 'string', maxLength: 400 },
        next_step: { type: 'string', enum: [...TURN_REASONING_NEXT_STEPS_V1] },
      }),
      description: 'Internal short reasoning, filled before the reply. Never sent to the customer.',
    },
    used_fact_ids: { type: 'array', maxItems: 60, items: { type: 'string' } },
    used_memory_ids: { type: 'array', maxItems: 5, items: { type: 'string' } },
  });
}

function requestBody(
  context: AgentAContextV1,
  model: string,
  conversationOnly = false,
  responseMode: 'strict_schema' | 'json_object' = 'strict_schema',
): unknown {
  return {
    model,
    messages: [
      { role: 'system', content: buildAgentABrainInstructionsV1(context)
        + (conversationOnly ? '\nThe requested operation was not executed. Continue the conversation in your usual voice, use proposed_action none and call_offer null, and never claim that an effect succeeded.' : '')
        + (responseMode === 'json_object' ? '\nReturn one valid JSON object that conforms exactly to AgentATurnProposalV1. Do not wrap it in markdown or add prose.' : '') },
      { role: 'user', content: 'Return only the single AgentATurnProposalV1 JSON object.' },
    ],
    temperature: 0.2,
    reasoning_effort: 'low',
    stream: false,
    max_completion_tokens: 800,
    response_format: responseMode === 'strict_schema'
      ? {
        type: 'json_schema',
        json_schema: {
          name: 'studyx_agent_a_turn_proposal_v1',
          strict: true,
          schema: proposalJsonSchema(context, conversationOnly),
        },
      }
      : { type: 'json_object' },
  };
}

function extractContent(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!first || typeof first !== 'object') return null;
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== 'object') return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' ? content : null;
}

function extractResponsesContent(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.output_text === 'string') return record.output_text;
  if (!Array.isArray(record.output)) return null;
  const fragments: string[] = [];
  for (const output of record.output) {
    if (!output || typeof output !== 'object') continue;
    const content = (output as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Record<string, unknown>;
      if (candidate.type === 'output_text' && typeof candidate.text === 'string') {
        fragments.push(candidate.text);
      }
    }
  }
  return fragments.length > 0 ? fragments.join('') : null;
}

export async function generateOpenAIAgentATurnProposalV1(input: {
  readonly observe?: (event: ModelObservation) => void;
  readonly context: AgentAContextV1;
  readonly apiKey: string;
  readonly signal: AbortSignal;
  readonly model?: string;
  readonly timeout_ms?: number;
}): Promise<GeneratedAgentATurnProposalV1> {
  const model = input.model?.trim() || DEFAULT_AGENT_A_BRAIN_OPENAI_MODEL;
  const timeoutMs = Math.min(
    AGENT_A_BRAIN_OPENAI_DEADLINE_MS,
    Math.max(1, input.timeout_ms ?? AGENT_A_BRAIN_OPENAI_DEADLINE_MS),
  );
  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const parentAbort = () => controller.abort();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  input.signal.addEventListener('abort', parentAbort, { once: true });
  if (input.signal.aborted) controller.abort();

  try {
    let response: Response;
    try {
      response = await fetch(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          input: [
            {
              role: 'developer',
              content: [{ type: 'input_text', text: buildAgentABrainInstructionsV1(input.context) }],
            },
            {
              role: 'user',
              content: [{ type: 'input_text', text: 'Return only the single AgentATurnProposalV1 JSON object.' }],
            },
          ],
          reasoning: { effort: 'none' },
          store: false,
          max_output_tokens: 800,
          text: {
            format: {
              type: 'json_schema',
              name: 'studyx_agent_a_turn_proposal_v1',
              strict: true,
              schema: proposalJsonSchema(input.context),
            },
          },
        }),
        signal: controller.signal,
      });
    } catch {
      throw new AgentABrainError(
        timedOut ? 'BRAIN_OPENAI_TIMEOUT' : 'BRAIN_OPENAI_NETWORK_ERROR',
      );
    }
    if (!response.ok) {
      throw new AgentABrainError(
        response.status === 429 ? 'BRAIN_OPENAI_RATE_LIMITED' : `BRAIN_OPENAI_HTTP_${response.status}`,
        response.status,
        null,
        retryAfterMs(response),
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AgentABrainError('BRAIN_OPENAI_INVALID_RESPONSE', response.status);
    }
    const content = extractResponsesContent(payload);
    input.observe?.({ kind: 'model_raw', raw_content: content, provider: 'openai-direct', model, attempt: 1, status: response.status });
    if (content === null) throw new AgentABrainError('BRAIN_OPENAI_EMPTY_RESPONSE', response.status);
    let decoded: unknown;
    try {
      decoded = JSON.parse(content);
    } catch {
      throw new AgentABrainError('BRAIN_OPENAI_INVALID_JSON', response.status);
    }
    return {
      proposal: parseAgentATurnProposalV1(decoded, input.context),
      provider: 'openai-direct',
      model,
      latency_ms: Date.now() - startedAt,
      attempt_count: 1,
    };
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', parentAbort);
  }
}

/**
 * docs/authority/prompt-agente-a-studyx-v2.md:13 owns the customer's register.
 * Only :15 authorizes removing inverted opening punctuation; preserve every word.
 */
export function normalizeCustomerFacingSpanishV1(value: string): string {
  return value.replace(/[¿¡]/gu, '');
}

function normalizeStrictProposal(value: unknown, context: AgentAContextV1): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const proposal = value as Record<string, unknown>;
  const normalizedProposal = { ...proposal };
  if (!context.capabilities.chat_followup) delete normalizedProposal.chat_followup;
  else if (proposal.chat_followup && typeof proposal.chat_followup === 'object' && !Array.isArray(proposal.chat_followup)) {
    const followup = proposal.chat_followup as Record<string, unknown>;
    if (followup.type === 'offer' && typeof followup.offer_message === 'string') {
      normalizedProposal.chat_followup = { ...followup, offer_message: normalizeCustomerFacingSpanishV1(followup.offer_message) };
    }
  }
  if (typeof proposal.confirmed_phone === 'string') {
    // Presentation separators do not change the asserted number. Preserve
    // every digit and let the canonical schema reject local/ambiguous values.
    normalizedProposal.confirmed_phone = proposal.confirmed_phone.replace(/[\s()-]/gu, '');
  }
  // turn_reasoning is never allowed to fail a turn: clamp it or drop it.
  if ('turn_reasoning' in proposal) {
    const reasoning = proposal.turn_reasoning;
    const clamp = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');
    if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
      const raw = reasoning as Record<string, unknown>;
      normalizedProposal.turn_reasoning = {
        phase: clamp(raw.phase, 120), customer_now: clamp(raw.customer_now, 400),
        already_said: clamp(raw.already_said, 400), customer_goal: clamp(raw.customer_goal, 400),
        next_step: (TURN_REASONING_NEXT_STEPS_V1 as readonly unknown[]).includes(raw.next_step) ? raw.next_step : 'other',
      };
    } else delete normalizedProposal.turn_reasoning;
  }
  const response = proposal.response;
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const messages = (response as Record<string, unknown>).messages;
    if (Array.isArray(messages)) {
      const safeMessageIndexes = messages.flatMap((message, index) => (
        typeof message === 'string'
        && !/https?:\/\//iu.test(message)
        && !/\{\{[^}]+\}\}/u.test(message)
      ) ? [index] : []);
      const safeMessages = safeMessageIndexes.map((index) => normalizeCustomerFacingSpanishV1(messages[index] as string));
      if (Array.isArray(proposal.profile_requests)) {
        normalizedProposal.profile_requests = proposal.profile_requests.flatMap((request) => {
          const parsedRequest = ContactProfileRequestV1Schema.safeParse(request);
          if (!parsedRequest.success) return [request];
          const previousIndex = parsedRequest.data.message_index;
          // Keep an invalid original index invalid rather than hiding a
          // provider contract violation; only remap actual retained bubbles.
          if (previousIndex >= messages.length) return [request];
          const nextIndex = safeMessageIndexes.indexOf(previousIndex);
          return nextIndex < 0 ? [] : [{ ...parsedRequest.data, message_index: nextIndex }];
        });
      }
      const rawMove = typeof proposal.move === 'string'
        ? proposal.move
        : proposal.move && typeof proposal.move === 'object' && !Array.isArray(proposal.move)
          ? (proposal.move as Record<string, unknown>).move
          : null;
      const actionType = proposal.proposed_action
        && typeof proposal.proposed_action === 'object'
        && !Array.isArray(proposal.proposed_action)
        ? (proposal.proposed_action as Record<string, unknown>).type
        : null;
      const normalizedMessages = safeMessages.length === 0
        && messages.length > 0
        && context.capabilities.may_send_payment_link
        && (rawMove === 'request_payment_link' || actionType === 'send_payment_link')
        ? ['Perfecto, te comparto el enlace autorizado para continuar.']
        : safeMessages;
      const rawCallOffer = (response as Record<string, unknown>).call_offer;
      normalizedProposal.response = {
        ...(response as Record<string, unknown>),
        messages: normalizedMessages,
        ...(typeof rawCallOffer === 'string'
          ? { call_offer: normalizeCustomerFacingSpanishV1(rawCallOffer) }
          : {}),
      };
    }
  }
  let move = proposal.move;
  if (typeof move === 'string' && (MOVE_KINDS as readonly string[]).includes(move)) {
    move = {
      schema_version: 1,
      move,
      secondary_moves: [],
      vetoes: [],
      confidence: 1,
    };
  }
  if (!move || typeof move !== 'object' || Array.isArray(move)) return value;
  const normalizedMove = { ...(move as Record<string, unknown>) };
  for (const key of ['course_reference', 'area_reference', 'payment_plan']) {
    if (normalizedMove[key] === null || normalizedMove[key] === '') delete normalizedMove[key];
  }
  if (Array.isArray(normalizedMove.secondary_moves)) {
    normalizedMove.secondary_moves = [...new Set(normalizedMove.secondary_moves)]
      .filter((kind) => (
        typeof kind === 'string'
        && (SECONDARY_MOVE_KINDS as readonly string[]).includes(kind)
        && kind !== normalizedMove.move
      ))
      .slice(0, 2);
  }
  if (Array.isArray(normalizedMove.vetoes)) {
    normalizedMove.vetoes = [...new Set(normalizedMove.vetoes)];
  }
  const moveKinds = new Set([
    normalizedMove.move,
    ...(Array.isArray(normalizedMove.secondary_moves) ? normalizedMove.secondary_moves : []),
  ].filter((item): item is string => typeof item === 'string'));
  if (![...moveKinds].some((kind) => COURSE_REFERENCE_MOVES.has(kind))) {
    delete normalizedMove.course_reference;
  }
  if (typeof normalizedMove.course_reference === 'string') {
    const referenceKey = (reference: string) => reference
      .trim()
      .toLocaleLowerCase('es')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/gu, '')
      .replace(/\s+/gu, ' ');
    const visibleOfferings = [
      ...(context.catalog.selected_offering ? [{
        code: context.catalog.selected_offering.code,
        display_name: context.catalog.selected_offering.display_name,
      }] : []),
      ...context.catalog.candidate_offerings,
      ...context.catalog.available_offerings,
    ];
    const key = referenceKey(normalizedMove.course_reference);
    const matches = [...new Map(visibleOfferings.map((offering) => [offering.code, offering])).values()]
      .filter((offering) => (
        referenceKey(offering.code) === key
        || referenceKey(offering.display_name) === key
      ));
    if (matches.length !== 1) {
      // Retain an unresolved selection as evidence for effect authorization.
      // Erasing it would make an explicit tool request reuse the old course.
      // Safe model-authored prose remains available to the advisory boundary.
      if (!moveKinds.has('select_course')) delete normalizedMove.course_reference;
    } else {
      normalizedMove.course_reference = matches[0].code;
    }
  }
  if (![...moveKinds].some((kind) => AREA_REFERENCE_MOVES.has(kind))) {
    delete normalizedMove.area_reference;
  }
  if (![...moveKinds].some((kind) => PAYMENT_PLAN_MOVES.has(kind))) {
    delete normalizedMove.payment_plan;
  }
  // Preserve the model-authored content and bubble boundaries. The only copy
  // normalization above is the configured neutral-Spanish register.
  return { ...normalizedProposal, move: normalizedMove };
}

function authorizedFactIds(context: AgentAContextV1): Set<string> {
  const ids = new Set(context.catalog.selected_offering?.facts.map((fact) => fact.id) ?? []);
  for (const area of context.catalog.areas) ids.add(area.fact_id);
  for (const offering of context.catalog.available_offerings) ids.add(offering.fact_id);
  for (const offering of context.catalog.candidate_offerings) {
    ids.add(offering.fact_id);
    for (const fact of offering.facts ?? []) ids.add(fact.id);
  }
  for (const candidate of context.catalog.bonus_candidate_fichas ?? []) ids.add(candidate.fact.id);
  for (const fact of context.catalog.general_facts ?? []) ids.add(fact.id);
  for (const plan of context.catalog.payment_plans) ids.add(plan.fact_id);
  for (const option of context.catalog.test_payment_options ?? []) ids.add(option.fact_id);
  return ids;
}

function schemaIssueDiagnostic(issue: {
  readonly code: string;
  readonly path: readonly PropertyKey[];
  readonly errors?: readonly (readonly {
    readonly code: string;
    readonly path: readonly PropertyKey[];
    readonly errors?: readonly unknown[];
  }[])[];
}, parentPath: readonly PropertyKey[] = []): string {
  const path = [...parentPath, ...issue.path];
  const nested = issue.errors?.[0]?.[0];
  if (nested) {
    return schemaIssueDiagnostic(
      nested as Parameters<typeof schemaIssueDiagnostic>[0],
      path,
    );
  }
  const suffix = path
    .map((segment) => typeof segment === 'string' && /^[a-z][a-z0-9_]*$/u.test(segment)
      ? segment
      : 'item')
    .join('.');
  return `${suffix || 'root'}:${issue.code}`;
}

export function parseAgentATurnProposalV1(raw: unknown, context: AgentAContextV1): AgentATurnProposalV1 {
  const normalized = normalizeStrictProposal(raw, context);
  const normalizedMove = normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>).move
    : undefined;
  const parsedMove = ConversationMoveV1Schema.safeParse(normalizedMove);
  if (!parsedMove.success) {
    const first = parsedMove.error.issues[0];
    const suffix = first?.path
      .map((segment) => typeof segment === 'string' && /^[a-z][a-z0-9_]*$/u.test(segment)
        ? segment
        : 'item')
      .join('.') || '';
    throw new AgentABrainError(
      'BRAIN_INVALID_SCHEMA',
      null,
      `${suffix ? `move.${suffix}` : 'move'}:${first?.code ?? 'invalid'}`,
    );
  }
  const parsed = AgentATurnProposalV1Schema.safeParse(normalized);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new AgentABrainError(
      'BRAIN_INVALID_SCHEMA',
      null,
      first ? schemaIssueDiagnostic(first).slice(0, 160) : null,
    );
  }
  const facts = authorizedFactIds(context);
  const memories = new Set(context.customer.memories.map((memory) => memory.id));
  const usedFactIds = parsed.data.used_fact_ids.filter((id) => facts.has(id));
  const usedMemoryIds = parsed.data.used_memory_ids.filter((id) => memories.has(id));
  if (
    usedFactIds.length === parsed.data.used_fact_ids.length
    && usedMemoryIds.length === parsed.data.used_memory_ids.length
  ) return parsed.data;
  // Invalid audit references cannot grant authority, so discard the reference
  // while retaining the answer. Commercial values and effects are still
  // independently checked by the ADK and backend.
  return { ...parsed.data, used_fact_ids: usedFactIds, used_memory_ids: usedMemoryIds };
}

function commercialValuesByFactId(context: AgentAContextV1): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const fact of context.catalog.selected_offering?.facts ?? []) values.set(fact.id, fact.value);
  for (const area of context.catalog.areas) values.set(area.fact_id, area.display_name);
  for (const offering of context.catalog.available_offerings) {
    values.set(offering.fact_id, offering.display_name);
  }
  for (const offering of context.catalog.candidate_offerings) {
    values.set(offering.fact_id, offering.display_name);
    for (const fact of offering.facts ?? []) values.set(fact.id, fact.value);
  }
  for (const candidate of context.catalog.bonus_candidate_fichas ?? []) values.set(candidate.fact.id, candidate.fact.value);
  for (const fact of context.catalog.general_facts ?? []) values.set(fact.id, fact.value);
  for (const plan of context.catalog.payment_plans) values.set(plan.fact_id, plan.label);
  for (const option of context.catalog.test_payment_options ?? []) {
    values.set(option.fact_id, option.label);
  }
  return values;
}

function canonicalPrerequisiteStatement(
  facts: ReadonlyMap<string, NonNullable<AgentAContextV1['catalog']['selected_offering']>['facts'][number]>,
  plannedIds: ReadonlySet<string>,
): { readonly factId: string; readonly message: string } | null {
  for (const [factId, fact] of facts) {
    if (!['offering_description', 'offering_syllabus'].includes(fact.kind) || !plannedIds.has(factId)) continue;
    const value = fact.value.replace(/\s+/gu, ' ').trim();
    if (/\bno requiere conocimientos previos\b/iu.test(value)) {
      return { factId, message: 'No requiere conocimientos previos.' };
    }
    if (/\b(?:sin importar (?:su |tu |la )?|no (?:se )?(?:necesita|requiere) )experiencia previa\b/iu.test(value)) {
      return { factId, message: 'No requiere experiencia previa.' };
    }
    if (/\b(?:diseñad[oa]|disenad[oa]) para empezar desde cero\b/iu.test(value)) {
      return { factId, message: 'Está diseñado para empezar desde cero.' };
    }
    if (/\b(?:apuntad[oa]|pensad[oa]|dise[nñ]ad[oa])\b[^.!?]{0,80}\b(?:conocer|aprender|empezar|arrancar)\b[^.!?]{0,32}\bdesde cero\b/iu.test(value)) {
      return { factId, message: 'Está pensado para aprender desde cero.' };
    }
  }
  return null;
}

/**
 * Course-scoped prerequisite authorization shared by validation and salvage.
 * The claim remains tied to an exact fact selected/cited for this turn; a
 * generic prompt example or a fact from another course never authorizes it.
 */
export function hasAuthorizedPrerequisiteStatementV1(input: {
  readonly context: AgentAContextV1;
  readonly fact_ids: readonly string[];
}): boolean {
  const courseFacts = input.context.catalog.selected_offering?.facts
    ?? input.context.catalog.candidate_offerings.flatMap((offering) => offering.facts ?? []);
  const facts = new Map(
    courseFacts.map((fact) => [fact.id, fact]),
  );
  return canonicalPrerequisiteStatement(facts, new Set(input.fact_ids)) !== null;
}

export function removeUnsupportedCourseLogisticsAssertionsV1(
  message: string,
  authorizedValues: readonly string[],
): string[] {
  const authorized = new Set(authorizedValues.flatMap(courseLogisticsInV1));
  return message
    // The model often joins a verified duration to an invented logistics
    // promise with “, así que…”. Split that dependent clause so the factual
    // answer survives while only the unsupported assertion is removed.
    .split(/(?<=[.!?\n])|,\s+(?=(?:as[ií]\s+que)\b)|\s+(?=y\s+(?:pod[eé]s|vas\s+a\s+poder)\b)/iu)
    .map((sentence) => sentence.trim())
    .filter((sentence) => courseLogisticsInV1(sentence)
      .every((fact) => authorized.has(fact)));
}

/**
 * The model owns the wording. Canonical values are allowed in that wording
 * only when the proposal cites their fact IDs and the authoritative planner
 * independently selected the same IDs. Invented facts and URLs remain blocked.
 */
export function buildSafeAgentABrainCompositionV1(input: {
  readonly proposal: AgentATurnProposalV1;
  readonly context: AgentAContextV1;
  readonly response_goal: TurnPlanV1['response_goal'];
  readonly planned_fact_ids: readonly string[];
}): ComposedNarrativeV1 {
  const compactMessage = (message: string) => message
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, 'tu correo')
    .replace(/\s+/gu, ' ')
    .trim();
  const currentCustomerText = input.context.turn.batch_messages
    .map((message) => message.text)
    .join(' ');
  const asksAboutUnspecifiedPrerequisites = /\b(?:requisitos?|prerrequisitos?|conocimientos?\s+previos?|experiencia\s+previa|qu[eé]\s+necesito\s+saber\s+antes)\b/iu
    .test(currentCustomerText);
  const asksAboutDuration = /\b(?:cu[aá]ntas?\s+clases|cu[aá]nto\s+dura|duraci[oó]n)\b/iu
    .test(currentCustomerText);
  const asksAboutDescription = /\b(?:qu[eé]\s+(?:me\s+)?aporta|qu[eé]\s+aprendo|qu[eé]\s+incluye|programa|temario)\b/iu
    .test(currentCustomerText);
  const plannedIds = new Set(input.planned_fact_ids);
  const selectedFactsById = new Map(
    input.context.catalog.selected_offering?.facts.map((fact) => [fact.id, fact]) ?? [],
  );
  const prerequisiteStatement = asksAboutUnspecifiedPrerequisites
    ? canonicalPrerequisiteStatement(selectedFactsById, plannedIds)
    : null;
  const citedIds = new Set(input.proposal.used_fact_ids.filter((id) => {
    if (!plannedIds.has(id)) return false;
    const kind = selectedFactsById.get(id)?.kind;
    if (asksAboutUnspecifiedPrerequisites) {
      return id === prerequisiteStatement?.factId
        || (asksAboutDuration && (kind === 'offering_name' || kind === 'offering_duration'));
    }
    const selectedCode = input.context.catalog.selected_offering?.code ?? null;
    const changesCourse = selectedCode !== null
      && selectedCode !== input.context.commercial_state.selected_offering_code;
    if (changesCourse && !asksAboutDuration && !asksAboutDescription) {
      return kind === 'offering_name';
    }
    return true;
  }));
  if (asksAboutDuration || asksAboutDescription) {
    for (const [id, fact] of selectedFactsById) {
      if (!plannedIds.has(id)) continue;
      if (
        fact.kind === 'offering_name'
        || (asksAboutDuration && fact.kind === 'offering_duration')
        || (asksAboutDescription && fact.kind === 'offering_description')
      ) citedIds.add(id);
    }
  }
  if (prerequisiteStatement) citedIds.add(prerequisiteStatement.factId);
  const valuesById = commercialValuesByFactId(input.context);
  const unauthorizedValues = [...valuesById]
    .filter(([id]) => !citedIds.has(id))
    .map(([, value]) => value.normalize('NFKC').trim().toLocaleLowerCase('es'))
    .filter((value) => value.length >= 3);
  const citedValues = [...valuesById]
    .filter(([id]) => citedIds.has(id))
    .map(([, value]) => value);
  const unsupportedPrerequisiteClaim = /\b(?:no\s+(?:necesit[aá]s?|hace\s+falta|requiere)|(?:requisitos?|prerrequisitos?|conocimientos?\s+previos?|experiencia\s+previa)\s+(?:no\s+)?(?:son|es|est[aá]n|se\s+requieren?))\b/iu;
  const safeMessages = input.proposal.response.messages.map(compactMessage).filter((message) => {
    const normalized = message.normalize('NFKC').toLocaleLowerCase('es');
    // This layer owns composition, not business truth. The structured parser
    // already blocks URLs and unknown evidence IDs; the backend sees the exact
    // text next and validates every protected commercial assertion against its
    // canonical snapshot. Filtering by sales vocabulary here caused valid
    // natural language (for example "tenemos opciones") to be replaced by a
    // canned fallback before the authority boundary could inspect it.
    return !unauthorizedValues.some((value) => normalized.includes(value))
      && citesOnlyAuthorizedValues(message, citedValues)
      && (!asksAboutUnspecifiedPrerequisites || !unsupportedPrerequisiteClaim.test(message));
  });
  // A transactional goal constrains which FACTS may appear, never who writes
  // the sentence. `safeMessages` has already dropped anything carrying an
  // uncited commercial value, so what survives is the model's own wording of
  // an authorized turn: keep it, and fall back to the fixed phrasing only when
  // nothing survived. Substituting it unconditionally is what made the agent
  // answer every payment question with the same sentence.
  const messages = asksAboutUnspecifiedPrerequisites
    ? [prerequisiteStatement?.message
      ?? 'Los requisitos previos no están especificados en la información confirmada.']
    : safeMessages.length > 0
      ? safeMessages
      : [transactionalFallback(input.response_goal)
        ?? safeContextualOpening(input.response_goal, input.context.commercial_state.call_offer_count)];

  return ComposedNarrativeV1Schema.parse({
    schema_version: 1,
    narrative: {
      opening: messages[0],
      explanation: messages[1] ?? null,
      next_question: messages[2] ?? null,
    },
    call_offer: input.proposal.response.call_offer
      && isValueFreeNarrativePortable(input.proposal.response.call_offer)
      ? compactMessage(input.proposal.response.call_offer)
      : null,
    used_fact_ids: [...citedIds],
  });
}

/**
 * Regla de composición para un turno de pago.
 *
 * Antes se descartaba el mensaje entero si contenía cualquier hecho protegido
 * (`isValueFreeNarrativePortable`). Como toda respuesta de pago menciona un
 * precio, el mensaje del modelo se caía siempre y disparaba la frase fija: por
 * eso dos consultas de precio devolvían texto idéntico.
 *
 * Ahora el modelo aporta la narrativa y la referencia estructurada —cita el
 * `fact_id` del plan— y sólo puede pronunciar los HECHOS que esa referencia
 * autoriza. La comparación es hecho contra hecho, no cadena contra cadena:
 * DeepSeek acorta "6 pagos mensuales de USD 60" a "6 pagos de USD 60", y el
 * precio sigue siendo el mismo hecho canónico. Un precio inventado, un plan no
 * citado o una URL propia siguen cayendo. El backend materializa igual los hechos canónicos y el
 * egress guard revalida el texto final: acá no se afloja nada, se deja de
 * destruir la redacción.
 */
function citesOnlyAuthorizedValues(
  message: string,
  citedValues: readonly string[],
): boolean {
  if (extractUrlCandidates(message).length > 0) return false;
  const authorized = new Set(citedValues.flatMap(
    (value) => extractProtectedFacts(value).map((fact) => `${fact.kind}\u0000${fact.value}`),
  ));
  return extractProtectedFacts(message).every(
    (fact) => fact.kind === 'offering'
      || authorized.has(`${fact.kind}\u0000${fact.value}`),
  );
}

function transactionalFallback(responseGoal: TurnPlanV1['response_goal']): string | null {
  switch (responseGoal) {
    case 'confirm_selected_plan':
      return 'Queda registrada tu elección. Avísame cuando quieras avanzar.';
    // `confirm_payment_link` tenía acá una cadena que pedía tres campos
    // fuera del contrato comercial y fusionaba nombre con apellido. Quién
    // pide los datos es el modelo; cuáles faltan lo dice `intake_missing`,
    // no una cadena fija del backend. Sin fallback cae en
    // safeContextualOpening, que no nombra ningún campo.
    case 'acknowledge_payment_deferral':
      return 'De acuerdo, lo dejamos para más adelante.';
    default:
      return null;
  }
}

function safeContextualOpening(
  responseGoal: TurnPlanV1['response_goal'],
  callOfferCount: 0 | 1 | 2,
): string {
  switch (responseGoal) {
    case 'greet_and_discover':
      return '¿Ya tienes un curso en mente o quieres que veamos opciones por área?';
    case 'guide_area_choice':
      return 'Cuéntame qué área te interesa y te ayudo a ordenar las opciones.';
    case 'guide_course_choice':
      return 'Elegí una de las opciones disponibles y seguimos desde ahí.';
    case 'explain_selected_course':
      return [
        'Te comparto la información confirmada para que conozcas esta opción.',
        'Amplío la información confirmada para que puedas evaluarla.',
        'Seguimos con los datos confirmados de la formación elegida.',
      ][callOfferCount]!;
    case 'continue_course_advice':
      return 'Seguimos por chat con la información que necesitas.';
    case 'offer_call_or_chat':
      return 'Puedes elegir cómo prefieres continuar.';
    case 'acknowledge_chat_preference':
      return 'Perfecto, seguimos por chat.';
    case 'acknowledge_call_decline':
      return 'Entendido, continuamos por este medio.';
    case 'confirm_call_availability':
      return 'Perfecto. Te viene bien que te llamemos ahora?';
    case 'confirm_call_request':
      return 'Perfecto, queda registrada tu solicitud.';
    case 'present_payment_options':
      return 'Estas son las opciones disponibles para que elijas cómo avanzar.';
    case 'confirm_selected_plan':
      return 'Queda registrada tu elección. Avísame cuando quieras avanzar.';
    case 'acknowledge_payment_deferral':
      return 'De acuerdo, lo dejamos para más adelante.';
    case 'confirm_payment_link':
      return 'Listo, te comparto el paso autorizado para continuar.';
    case 'request_contact_details':
      return 'Para dejarlo listo necesito unos datos tuyos.';
    case 'acknowledge_payment_report':
      return 'Gracias por avisar. Queda registrado para que una persona lo revise.';
    case 'confirm_current_state':
      return 'Te confirmo en qué punto quedamos.';
    case 'acknowledge_purchase_decline':
      return 'Entendido. Si quieres, podemos seguir revisando tus opciones.';
    case 'catalog_temporarily_unavailable':
      return 'Ahora no puedo consultar las opciones confirmadas. Podemos retomar tu objetivo apenas estén disponibles.';
    case 'clarify_current_step':
      return 'Dime cómo prefieres continuar y te acompaño desde este punto.';
  }
}

function retryAfterMs(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (raw === null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

export async function generateAgentATurnProposalV1(input: {
  readonly observe?: (event: ModelObservation) => void;
  readonly context: AgentAContextV1;
  readonly apiKey: string;
  readonly signal: AbortSignal;
  readonly model?: string;
  readonly timeout_ms?: number;
  readonly conversation_only?: boolean;
  readonly on_provider_request?: () => void;
}): Promise<GeneratedAgentATurnProposalV1> {
  const model = input.model ?? DEFAULT_AGENT_A_BRAIN_MODEL;
  const budgetMs = Math.min(AGENT_A_BRAIN_DEADLINE_MS, Math.max(1, input.timeout_ms ?? AGENT_A_BRAIN_DEADLINE_MS));
  const startedAt = Date.now();
  const deadlineAt = startedAt + budgetMs;
  const controller = new AbortController();
  let timedOut = false;
  const parentAbort = () => controller.abort();
  input.signal.addEventListener('abort', parentAbort, { once: true });
  if (input.signal.aborted) controller.abort();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budgetMs);

  try {
    let responseMode: 'strict_schema' | 'json_object' = 'strict_schema';
    for (const attempt of [1, 2] as const) {
      input.on_provider_request?.();
      let response: Response;
      try {
        response = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${input.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(requestBody(
            input.context,
            model,
            input.conversation_only,
            responseMode,
          )),
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted) {
          throw new AgentABrainError(timedOut ? 'BRAIN_TIMEOUT' : 'BRAIN_ABORTED');
        }
        throw new AgentABrainError('BRAIN_NETWORK_ERROR');
      }

      if (!response.ok) {
        if (attempt === 1 && (response.status === 400 || response.status === 413)) {
          // Groq can reject a valid but complex strict schema before model
          // execution, either during validation (400) or because the schema
          // makes the request too large (413). JSON object mode preserves
          // syntactic JSON while the same local Zod, policy and backend gates
          // still validate every field and side effect before anything
          // customer-facing occurs.
          responseMode = 'json_object';
          continue;
        }
        const retryable = response.status === 429 || (response.status >= 500 && response.status <= 599);
        const delayMs = retryAfterMs(response);
        if (attempt === 1 && retryable && delayMs !== null && Date.now() + delayMs < deadlineAt) {
          await wait(delayMs, controller.signal);
          continue;
        }
        throw new AgentABrainError(
          response.status === 429 ? 'BRAIN_RATE_LIMITED' : `BRAIN_HTTP_${response.status}`,
          response.status,
          null,
          delayMs,
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new AgentABrainError('BRAIN_INVALID_RESPONSE', response.status);
      }
      const content = extractContent(payload);
      input.observe?.({ kind: 'model_raw', raw_content: content, provider: 'groq-direct', model, attempt: attempt, status: response.status });
      if (content === null) throw new AgentABrainError('BRAIN_EMPTY_RESPONSE', response.status);
      let decoded: unknown;
      try {
        decoded = JSON.parse(content);
      } catch {
        throw new AgentABrainError('BRAIN_INVALID_JSON', response.status);
      }
      return {
        proposal: parseAgentATurnProposalV1(decoded, input.context),
        provider: 'groq-direct',
        model,
        latency_ms: Date.now() - startedAt,
        attempt_count: attempt,
      };
    }
    throw new AgentABrainError('BRAIN_RETRY_EXHAUSTED');
  } catch (error) {
    if (error instanceof AgentABrainError) throw error;
    if (controller.signal.aborted) {
      throw new AgentABrainError(timedOut ? 'BRAIN_TIMEOUT' : 'BRAIN_ABORTED');
    }
    throw new AgentABrainError('BRAIN_UNKNOWN_ERROR');
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener('abort', parentAbort);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// V1–V7 · Validación con motivo estructurado (§ 05).
//
// `buildSafeAgentABrainCompositionV1` sigue existiendo y sigue podando. Lo que
// cambia es que la poda deja de ser la ÚNICA respuesta posible a un rechazo.
//
// Antes, una propuesta con una acción no autorizada se degradaba a una frase
// fija: el modelo nunca se enteraba de por qué, y el cliente recibía la misma
// oración enlatada cada vez. Ahora el rechazo puede volver al modelo con los
// códigos y las alternativas, y darle una oportunidad de reescribir.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Devuelve `null` si la propuesta es válida, o el motivo estructurado si no.
 * Los motivos se ACUMULAN: devolver sólo el primero obligaría al modelo a
 * reparar de a uno por vez, y sólo hay una reparación.
 */
/**
 * Compara lo que el cliente realmente lee. El espaciado no cambia el mensaje,
 * así que dos borradores que sólo difieren en blancos son el mismo turno.
 */
function sameVisibleText(messages: readonly string[], previous: string): boolean {
  const normalize = (value: string): string => value.replace(/\s+/gu, ' ').trim();
  const draft = normalize(messages.join(' '));
  return draft.length > 0 && draft === normalize(previous);
}

const CUSTOMER_REQUESTS_REPEAT = /\b(?:rep(?:et|[ií]t)|otra\s+vez|no\s+entend|de\s+nuevo)\w*/iu;
const UNSUPPORTED_PREREQUISITE_ASSERTION = /(?:\bno\s+(?:necesit\w*|hace\s+falta|se\s+requiere|tienen)\b[^.!?\n]{0,80}\b(?:experiencia|conocimientos?|requisitos?)\b|\bsin\s+(?:experiencia|conocimientos?\s+previos?)\b|\b(?:pod[eé]s|puedes|empez[aá]s?|part[ií]s?)\b[^.!?\n]{0,32}\bdesde\s+cero\b|\b(?:pensad[oa]|dise[nñ]ad[oa])\w*\b[^.!?\n]{0,80}\b(?:(?:empe\w*)\s+)?(?:desde\s+(?:cero|la\s+base|lo\s+b[aá]sico)|paso\s+a\s+paso)\b)/iu;
const REMOVABLE_UNSUPPORTED_PREREQUISITE_CLAUSE = /\s*,?\s*para\s+(?:quienes|personas?\s+que)\s+no\s+tienen\s+conocimientos?\s+previos\b/iu;

/**
 * Preguntar por los conocimientos previos no es afirmar que no hacen falta.
 *
 * El guard existe para que el modelo no deduzca «no necesitás experiencia» de
 * un ejemplo del comportamiento canónico cuando el catálogo no lo confirma. Esa
 * parte se conserva entera.
 *
 * Lo que no puede seguir haciendo es rechazar la pregunta que el propio prompt
 * canónico PRESCRIBE en la Fase 2 —«¿Tenés conocimientos previos o partís desde
 * cero?»—, que el patrón matchea por la rama `partís desde cero`. El agente
 * quedaba rechazado por obedecer: en la corrida `v13iter2` eso produjo 4
 * reparaciones sobre 26 turnos, 15,4% contra un gate de 5%, tres de ellas en el
 * mismo caso y todas por esta regla.
 *
 * Se evalúa oración por oración y se saltean las interrogativas. Una afirmación
 * no se salva por venir en el mismo mensaje que una pregunta: la oración que
 * afirma sigue disparando el rechazo.
 */
export function assertsUnsupportedPrerequisitesV1(message: string): boolean {
  return message
    .split(/(?<=[.!?\n])/u)
    .filter((sentence) => !sentence.includes('?'))
    .some((sentence) => UNSUPPORTED_PREREQUISITE_ASSERTION.test(sentence));
}

/**
 * Preserve the independently supported part of a sentence when an unsupported
 * prerequisite claim appears as a removable subordinate clause.  Otherwise
 * drop the whole assertion: a partial sentence must never turn an unconfirmed
 * course requirement into customer-facing copy.
 */
/** Never-contingency salvage (2026-11-02 live): drop only the clause that
 * asserts an unsupported prerequisite ("pensadas para que construyas la base
 * desde cero"), keeping the model's factual answer around it. A sentence that
 * still asserts it after clause removal is dropped whole. */
export function withoutUnsupportedPrerequisiteClausesV1(message: string): string {
  return splitClaimSentencesV1(message).map((sentence) => {
    if (!assertsUnsupportedPrerequisitesV1(sentence)) return sentence;
    const ending = /[.!?\n]\s*$/u.exec(sentence)?.[0] ?? '';
    const body = sentence.slice(0, sentence.length - ending.length);
    const kept = body.split(/[,:]\s+/u).filter((clause) => !assertsUnsupportedPrerequisitesV1(clause));
    const rebuilt = kept.join(', ').trim();
    return rebuilt && !assertsUnsupportedPrerequisitesV1(rebuilt) ? `${sentence.match(/^\s*/u)![0]}${rebuilt}${ending}` : '';
  }).join('').replace(/\s{2,}/gu, ' ').trim();
}

export function removeUnsupportedPrerequisiteAssertionsV1(message: string): string[] {
  return message
    .split(/(?<=[.!?\n])/u)
    .flatMap((sentence) => {
      if (!assertsUnsupportedPrerequisitesV1(sentence)) return [sentence];
      const stripped = sentence
        .replace(REMOVABLE_UNSUPPORTED_PREREQUISITE_CLAUSE, '')
        .replace(/\s+([,.!?])/gu, '$1')
        .trim();
      return stripped.length > 0 && !assertsUnsupportedPrerequisitesV1(stripped)
        ? [stripped]
        : [];
    });
}

export function mentionsMissingIntakeField(messages: readonly string[], missing: readonly string[]): boolean {
  const text = messages.join(' ').normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLocaleLowerCase('es');
  const requested = new Set<string>();
  for (const clause of text.split(/[.;!?]+/u)) {
    const cue = clause.match(/\b(?:faltan?|necesito|necesitamos|pasame|decime|dime|indicame|confirmame|comparti(?:me)?|comparte|enviame|dame|me\s+(?:das|pasas|compartis|confirmas)|cual|a\s+que)\b|¿/u);
    if (!cue) continue;
    // «Ya tengo tu nombre» no es una petición. Sólo los campos posteriores
    // al pedido deben coincidir con el intake pendiente de este turno.
    const request = clause.slice(cue.index);
    for (const [field, pattern] of [
      ['nombre', /\bnombre\b/u], ['apellido', /\bapellido\b/u],
      ['correo', /\b(?:correo|email|e mail)\b/u],
      ['telefono', /\b(?:telefono|celular|numero)\b/u],
    ] as const) {
      if (pattern.test(request)) requested.add(field);
    }
  }
  return requested.size > 0 && [...requested].every((field) => missing.includes(field));
}

/** Únicos géneros que el ADK sigue bloqueando por su cuenta. */
const ADK_BLOCKING_FACT_KINDS = new Set(['price', 'promise']);

const COMMON_INFERRED_COURSE_DETAILS = [
  ['decision_making', /\btoma de decisiones\b/u],
  ['people_management', /\bgestion de personas\b/u],
] as const;

const EMPLOYMENT_OUTCOME_CLAIMS = [
  [
    'work_during_first_stage',
    /\b(?:trabaj\w*|resolver\s+trabajos?)\b[^.!?\n]{0,80}\b(?:desde\s+el\s+primer|primer\s+tramo)\b/u,
  ],
  [
    'fast_income',
    /\bgenerar\s+ingresos?\b[^.!?\n]{0,32}\b(?:rapido|rapidamente|cuanto\s+antes)\b/u,
  ],
  [
    'job_experience_requirement',
    /\b(?:suele(?:n)?\s+)?(?:pedirse|pedir|requerirse|requerir|exigirse|exigir)\b[^.!?\n]{0,48}\bexperiencia\s+previa\b/u,
  ],
] as const;

function inferredCourseDetailsInV1(value: string): Set<string> {
  const normalized = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ');
  return new Set(COMMON_INFERRED_COURSE_DETAILS
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([key]) => key));
}

function employmentOutcomeClaimsInV1(value: string): Set<string> {
  const normalized = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ');
  return new Set(EMPLOYMENT_OUTCOME_CLAIMS
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([key]) => key));
}

function assertsUnverifiedCandidateCourseDetailV1(
  messages: readonly string[],
  context: AgentAContextV1,
  plannedFactIds: ReadonlySet<string>,
  proposedCourseReference: string | null = null,
): boolean {
  if (
    context.catalog.selected_offering !== null
    || context.catalog.candidate_offerings.length < 2
  ) return false;
  // The snapshot describes the state before this turn. When the current move
  // resolves exactly one of those candidates, its cited description is no
  // longer an unsupported comparison: it is the canonical fact that justifies
  // the model's explanation of the newly selected course.
  const newlyResolvedCandidate = proposedCourseReference === null
    ? null
    : context.catalog.candidate_offerings.find((offering) => (
        offering.code === proposedCourseReference
      )) ?? null;
  if (newlyResolvedCandidate?.facts?.some((fact) => (
    fact.kind === 'offering_description' && plannedFactIds.has(fact.id)
  ))) return false;
  // A comparison backed by every candidate's cited canonical description is
  // not an inference from names alone. The specific protected claims below
  // (prerequisites, logistics, outcomes, money) remain independently checked.
  if (context.catalog.candidate_offerings.every((offering) =>
    offering.facts?.some((fact) =>
      fact.kind === 'offering_description' && plannedFactIds.has(fact.id)))) return false;
  const candidateNames = context.catalog.candidate_offerings.map((offering) => offering.display_name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase());
  const descriptivePredicate = /\b(?:es|son|va|van|apunta\w*|orienta\w*|encaja\w*|sirve\w*|permite\w*|pued\w*|incluye\w*|abarca\w*|tiene\w*|ofrece\w*|iria)\b/u;
  const comparativeReferent = /\b(?:ambos?|los\s+dos|las\s+dos|uno|una|otro|otra)\b/u;
  return messages
    .flatMap((message) => message.split(/(?<=[.!?\n])/u))
    .filter((sentence) => !sentence.includes('?'))
    .map((sentence) => sentence
      .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase())
    .some((sentence) => (
      (candidateNames.some((name) => sentence.includes(name))
        || comparativeReferent.test(sentence))
      && descriptivePredicate.test(sentence)
    ));
}

/**
 * Removes only ungrounded descriptive assertions about unresolved candidates.
 * Names, bullet lists and diagnostic questions survive, so a useful catalog
 * answer is not replaced by a technical fallback when one comparison was too
 * speculative.
 */
export function removeUnverifiedCandidateCourseDetailAssertionsV1(
  messages: readonly string[],
  context: AgentAContextV1,
  plannedFactIds: ReadonlySet<string>,
  proposedCourseReference: string | null = null,
): string[] {
  return messages
    .flatMap((message) => message.split(/(?<=[.!?\n])/u))
    .filter((sentence) => !assertsUnverifiedCandidateCourseDetailV1(
      [sentence], context, plannedFactIds, proposedCourseReference,
    ))
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function omitsCustomerNamedCandidateV1(
  messages: readonly string[],
  context: AgentAContextV1,
): boolean {
  if (
    context.catalog.selected_offering !== null
    || context.catalog.candidate_offerings.length < 2
  ) return false;
  const normalizeCandidateText = (value: string) => value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
  const currentCustomerText = normalizeCandidateText(
    context.turn.batch_messages.map((message) => message.text).join('\n'),
  );
  const customerNamedCandidates = context.catalog.candidate_offerings
    .map((offering) => normalizeCandidateText(offering.display_name))
    .filter((name) => currentCustomerText.includes(name));
  if (customerNamedCandidates.length < 2) return false;
  const priorAssistantText = normalizeCandidateText(context.turn.recent_turns
    .filter((turn) => turn.direction === 'outbound')
    .map((turn) => turn.content)
    .join('\n'));
  if (customerNamedCandidates.every((name) => priorAssistantText.includes(name))) return false;
  const currentAssistantText = normalizeCandidateText(messages.join('\n'));
  return customerNamedCandidates.some((name) => !currentAssistantText.includes(name));
}

function comparableProtectedFact(fact: ReturnType<typeof extractProtectedFacts>[number]): string {
  // Decimal punctuation is a representation, not another commercial price.
  // Complete raw tokens are checked separately below, so the portable
  // extractor cannot authorize a truncated three-place amount.
  const value = fact.kind === 'price'
    ? fact.value
      .replace(/^(?:cuesta|sale|vale)\s+/u, '')
      .replace(/(\d),(\d{1,2})(?!\d)/gu, '$1.$2')
      .replace(/(\d)\.0{1,2}(?!\d)/gu, '$1')
    : fact.value;
  return `${fact.kind}\u0000${value}`;
}

/**
 * The paid course this turn is validated against. It mirrors the backend
 * authority (`agent-turn-policy-v2`): an explicit canonical `select_course`
 * becomes the paid course; otherwise the durable selection; otherwise the
 * course of the existing package. The conversational focus never is: asking
 * about another course does not replace the sale (incident A, 2026-11-10).
 */
export function authorizedPaidOfferingCodeV1(
  context: AgentAContextV1,
  proposal: Pick<AgentATurnProposalV1, 'move'>,
): string | null {
  const reference = proposal.move.course_reference ?? null;
  const selects = proposal.move.move === 'select_course' || proposal.move.secondary_moves.includes('select_course');
  if (selects && reference !== null
    && context.catalog.available_offerings.some(offering => offering.code === reference)) return reference;
  return context.commercial_state.selected_offering_code
    ?? context.capabilities.course_bonus?.interest_offering_code
    ?? context.catalog.selected_offering?.code
    ?? null;
}

export function validateAgentATurnProposalV1(input: {
  readonly proposal: AgentATurnProposalV1;
  readonly context: AgentAContextV1;
  readonly planned_fact_ids: readonly string[];
  readonly rejection_id: string;
}): TurnRejectionV1 | null {
  const rejections: Array<{ code: TurnRejectionV1['rejections'][number]['code']; subject: string }> = [];
  const planned = new Set(input.planned_fact_ids);
  const cited = new Set(input.proposal.used_fact_ids);

  // V8 — el borrador es, palabra por palabra, el mensaje anterior del agente.
  //
  // Dos turnos seguidos pueden recibir el mismo trío (move, objetivo, hechos):
  // cuando el material autorizado no cambia, repetir es la salida más probable
  // del modelo, y quien repregunta recibe de vuelta el párrafo que ya leyó.
  //
  // El backend no reescribe la copia —eso sería redactar por el modelo— pero
  // sí puede rechazar y abrir la única reparación. No se piden hechos nuevos ni
  // se autoriza nada: la alternativa autorizada es exactamente la misma.
  // Al retomar una conversación el modelo puede repetir una respuesta anterior
  // que no es la última: se compara contra todas las respuestas recientes del
  // agente (chequeo factual de duplicado, no de calidad comercial).
  const previousReplies = input.context.turn.recent_turns
    .filter((turn) => turn.direction === 'outbound' && turn.content.trim().length > 0)
    .map((turn) => turn.content);
  const currentCustomerText = input.context.turn.batch_messages.map((message) => message.text).join('\n');
  const customerRequestsRepeat = CUSTOMER_REQUESTS_REPEAT.test(currentCustomerText);
  if (!customerRequestsRepeat && previousReplies.some((reply) => sameVisibleText(input.proposal.response.messages, reply))) {
    rejections.push({ code: 'REPEATED_AGENT_REPLY', subject: 'previous_agent_reply' });
  }
  const authorizedBonusOffer = input.context.capabilities.course_bonus?.status === 'offer_available'
    || input.context.capabilities.course_bonus?.status === 'accepted';
  const directBonusCapability = input.context.capabilities.course_bonus;
  const directAction = input.proposal.proposed_action;
  const directOffering = directAction.type === 'offer_course_bonus'
    && directBonusCapability?.enabled && directBonusCapability.may_offer_bonus
    && directAction.interest_offering_code === directBonusCapability.interest_offering_code
    && directAction.bonus_offering_code !== directBonusCapability.interest_offering_code
    && !directBonusCapability.bonus_offerings.some(o => o.code === directAction.bonus_offering_code)
    ? input.context.catalog.available_offerings.find(o => o.code === directAction.bonus_offering_code) : null;
  // The offer_course_bonus effect is real only if the visible copy names the
  // bonus course; one repair chance, otherwise the backend rejects the effect.
  if (directOffering && !copyNamesCourseV1([...input.proposal.response.messages,
    ...(input.proposal.response.call_offer ? [input.proposal.response.call_offer] : [])].join('\n'),
  directOffering.display_name)) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'bonus_not_named' });
  }
  const paidOfferingCode = authorizedPaidOfferingCodeV1(input.context, input.proposal);
  // A delivered package is current only for its own paid course and while its
  // cycle is open or accepted. A switched course or a cancelled cycle does not
  // inherit those gifts.
  const deliveredPackageIsCurrent = directBonusCapability?.interest_offering_code === paidOfferingCode
    && !['cancelled', 'expired'].includes(directBonusCapability?.package_status ?? '');
  const authorizedBonusOfferingNames = directBonusCapability?.paid_snapshot && deliveredPackageIsCurrent
    ? (directBonusCapability.delivered_bonus_offerings ?? []).map(o => o.display_name)
    : hasDirectBonusContextV1(input.context)
    ? [...(deliveredPackageIsCurrent ? directBonusCapability?.delivered_bonus_offerings ?? [] : []).flatMap(o => {
      const active = input.context.catalog.available_offerings.find(offering => offering.code === o.code);
      return active ? [active.display_name] : [];
    }),
      ...(directOffering ? [directOffering.display_name] : [])]
    : authorizedBonusOffer
    ? input.context.capabilities.course_bonus?.bonus_offerings.map((offering) => offering.display_name) ?? []
    : [];
  const paidOffering = input.context.catalog.available_offerings.find(offering => offering.code === paidOfferingCode)
    ?? (input.context.catalog.selected_offering?.code === paidOfferingCode ? input.context.catalog.selected_offering : undefined);
  const paidOfferingNames = paidOffering ? [paidOffering.display_name] : [];
  if (inspectCourseBonusClaimsV1({content:[...input.proposal.response.messages,
    ...(input.proposal.response.call_offer ? [input.proposal.response.call_offer] : [])].join('\n'),
    authorized_bonus_names:authorizedBonusOfferingNames,
    known_offering_names:input.context.catalog.available_offerings.map(offering => offering.display_name),
    paid_offering_names:paidOfferingNames}).has_unauthorized_claim) {
    rejections.push({code:'FACT_VALUE_MISMATCH',subject:'forbidden_promise'});
  }
  // V2 — cada hecho citado existe en el registro materializado del turno.
  for (const factId of input.proposal.used_fact_ids) {
    if (!planned.has(factId)) {
      rejections.push({ code: 'FACT_NOT_AUTHORIZED', subject: factId })
    }
  }

  // V3 — omitir la cita no puede convertir una afirmación comercial en
  // narrativa libre. El egress final ya hace esta comprobación, pero esperar
  // hasta el commit transformaba un borrador reparable en el fallback técnico
  // visible. Acá se comparan los hechos detectados con los valores que el
  // planner materializó para este turno y se abre la única reescritura N2.
  const authorizedProtectedFacts = new Set(
    [...commercialValuesByFactId(input.context)]
      .filter(([factId]) => planned.has(factId))
      .flatMap(([, value]) => extractProtectedFacts(value))
      .map(comparableProtectedFact),
  );
  const unauthorizedKinds = new Set<string>();
  const authorizedRawPrices = new Set([...commercialValuesByFactId(input.context)]
    .filter(([factId]) => planned.has(factId)).flatMap(([, value]) => assertedCommercialPricesV1(value)));
  const authoredNarrative = [
    ...input.proposal.response.messages,
    ...(input.proposal.response.call_offer ? [input.proposal.response.call_offer] : []),
  ];
  const selectedFactsById = new Map(
    [
      ...(input.context.catalog.selected_offering?.facts ?? []),
      ...input.context.catalog.candidate_offerings.flatMap((offering) => offering.facts ?? []),
    ].map((fact) => [fact.id, fact]),
  );
  // A prerequisite claim is backed only by facts of the course the turn is
  // about: its canonical reference, else the course in focus, else the paid one.
  const referencedCourse = input.proposal.move.course_reference ?? null;
  const prerequisiteCourse = referencedCourse !== null
    && input.context.catalog.available_offerings.some(offering => offering.code === referencedCourse)
    ? referencedCourse : input.context.catalog.selected_offering?.code ?? paidOfferingCode;
  const prerequisiteCourseFacts = prerequisiteCourse === null ? null : [
    ...(input.context.catalog.selected_offering?.code === prerequisiteCourse ? input.context.catalog.selected_offering.facts : []),
    ...input.context.catalog.candidate_offerings
      .filter(offering => offering.code === prerequisiteCourse).flatMap(offering => offering.facts ?? []),
  ];
  const prerequisiteFactsById = prerequisiteCourseFacts === null
    ? selectedFactsById
    : new Map(prerequisiteCourseFacts.map((fact) => [fact.id, fact]));
  if (
    canonicalPrerequisiteStatement(prerequisiteFactsById, planned) === null
    && authoredNarrative.some(assertsUnsupportedPrerequisitesV1)
  ) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'prerequisites' });
  }
  const authorizedCourseLogistics = new Set([
    ...[...selectedFactsById]
      .filter(([factId]) => planned.has(factId))
      .flatMap(([, fact]) => courseLogisticsInV1(fact.value)),
    // General facts are always in context; citing them is not required.
    ...(input.context.catalog.general_facts ?? []).flatMap((fact) => courseLogisticsInV1(fact.value)),
  ]);
  const unsupportedLogistics = [...new Set(authoredNarrative.flatMap(courseLogisticsInV1)
    .filter((fact) => !authorizedCourseLogistics.has(fact)))];
  if (unsupportedLogistics.length > 0) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics' });
    for (const fact of unsupportedLogistics) {
      rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: `course_logistics.${fact}` });
    }
  }
  const authorizedCourseDetails = new Set(
    [...selectedFactsById]
      .filter(([factId]) => planned.has(factId))
      .flatMap(([, fact]) => [...inferredCourseDetailsInV1(fact.value)]),
  );
  if (authoredNarrative.flatMap((message) => [...inferredCourseDetailsInV1(message)])
    .some((detail) => !authorizedCourseDetails.has(detail))) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'inferred_course_detail' });
  }
  const authorizedEmploymentOutcomes = new Set(
    [...commercialValuesByFactId(input.context)]
      .filter(([factId]) => planned.has(factId))
      .flatMap(([, value]) => [...employmentOutcomeClaimsInV1(value)]),
  );
  if (authoredNarrative.flatMap((message) => [...employmentOutcomeClaimsInV1(message)])
    .some((claim) => !authorizedEmploymentOutcomes.has(claim))) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'employment_outcome' });
  }
  if (assertsUnverifiedCandidateCourseDetailV1(
    input.proposal.response.messages,
    input.context,
    cited,
    input.proposal.move.course_reference ?? null,
  )) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'candidate_course_detail' });
  }
  if (omitsCustomerNamedCandidateV1(input.proposal.response.messages, input.context)) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'candidate_course_names' });
  }
  // Dinero y promesa siguen siendo frontera acá: el error es caro y conviene
  // abrir la reparación antes del commit. El resto de los sustantivos
  // comerciales —modalidad, certificación, duración, nombre de curso— los
  // verifica el backend por VALOR contra el registro canónico
  // (`commercial-truth-guard`). Exigir además una CITA por cada uno convertía
  // cualquier frase natural en un rechazo y, con la reparación apagada, en el
  // piso técnico: era la causa raíz de que el modelo no pudiera conversar.
  for (const message of authoredNarrative) {
    // The customer's own amount may be denied ("el plan de USD 25 no existe"), never affirmed.
    const customerAmountScope = { customer_text: currentCustomerText };
    if (assertedCommercialPricesV1(message, customerAmountScope).some(price => !authorizedRawPrices.has(price))) {
      unauthorizedKinds.add('price');
    }
    const assertedPrices = assertedCommercialClausesV1(message, customerAmountScope).flatMap(clause => extractProtectedFacts(clause))
      .filter(fact => fact.kind === 'price');
    if (assertedPrices.some(fact => !authorizedProtectedFacts.has(comparableProtectedFact(fact)))) {
      unauthorizedKinds.add('price');
    }
    for (const fact of extractProtectedFacts(message)) {
      if (fact.kind === 'price') {
        // Denying an unavailable option is valid; denying an authorized
        // canonical price would still contradict the supplied facts.
        const positiveValue = fact.value.replace(/^no\s+(?:cuesta|sale|vale)\s+/iu, '');
        if (positiveValue !== fact.value
          && authorizedProtectedFacts.has(comparableProtectedFact({ ...fact, value: positiveValue }))) {
          unauthorizedKinds.add('price');
        }
        continue;
      }
      if (!ADK_BLOCKING_FACT_KINDS.has(fact.kind)) continue;
      if (!authorizedProtectedFacts.has(comparableProtectedFact(fact))) {
        unauthorizedKinds.add(fact.kind);
      }
    }
  }
  for (const kind of unauthorizedKinds) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: kind });
  }
  // Hard factual controls: official title, guaranteed work/income, state
  // license, invented quota/discount/deadline, 699, beca. Claim validation only.
  for (const kind of new Set(authoredNarrative.flatMap(message => hardClaimKindsInTextV1(message, {
    promoExpiresAt: input.context.capabilities.course_bonus?.sales_flow?.promo_expires_at })))) {
    rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: `hard_claim.${kind}` });
  }

  // V4 — la acción y sus precondiciones.
  const missingIntakeFields = new Set<string>(input.context.capabilities.intake_missing ?? []);
  // The proposal may confirm the phone in this same transaction. Its receipt
  // can be worded now: the backend proves delivery/provenance and persists the
  // number before authorizing any outbound. This grants no call/payment action
  // and does not cover other missing identity fields.
  if (input.proposal.confirmed_phone) missingIntakeFields.delete('telefono');
  const claimsIncompleteIntakeAsRecorded = missingIntakeFields.size > 0
    && input.proposal.response.messages.some((message) => {
      const normalized = message.normalize('NFD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLocaleLowerCase('es');
      return normalized.split(/[.!?\n]+/u).some((clause) => {
        // «Para dejarlo registrado necesito…» describes the purpose of the
        // request. It is not evidence that any field was already persisted.
        // Remove only that prospective phrase so a later, real assertion in
        // the same sentence (for example «ya tengo tu correo») is still seen.
        const assertiveClause = clause.replace(
          /\bpara\s+(?:poder\s+)?(?:dejar(?:lo|la|te|los|las)?|que\s+quede(?:n)?|quedar)(?:\s+(?:tus?\s+)?datos?)?\s+registrad[oa]s?\b/gu,
          '',
        );
        // "registro" is also a noun for an incomplete process. It is not
        // evidence of a completed write; actual receipt claims use a verb
        // or result (registré, quedó registrado, ya tengo).
        const claim = /(?:\b(?:quedo|registre|registrado|registrada|guarde|guardo|guardado|guardada|tengo|tenemos)\w*\b[^.!?]{0,60}\b(?:datos|nombre|apellido|correo|email|telefono|todo)\b|\b(?:datos|nombre|apellido|correo|email|telefono)\b[^.!?]{0,60}\b(?:queda|quedo)(?:\s+como)?\b)/u;
        const negatedClaim = /\b(?:no|aun\s+no|todavia\s+no)\b[^.!?]{0,24}\b(?:quedo|registre|registro|registrado|registrada|guarde|guardo|guardado|guardada|tengo|tenemos)\w*\b/u;
        const explicitlyNotRecorded = /\b(?:no\s+(?:lo|la)\s+)?(?:pude|pudimos|pudieron)\s+(?:tomar|guardar|registrar|cargar|anotar)(?:lo|la)?\b|\bno\s+(?:quedo|se\s+guardo|se\s+registro)\b/u;
        if (!claim.test(assertiveClause) || negatedClaim.test(assertiveClause)
          || explicitlyNotRecorded.test(assertiveClause)) return false;

        // Validar por campo, no como un bloque todo-o-nada. Si nombre y
        // teléfono ya son durables, el agente puede confirmarlos aunque aún
        // falte el correo. "Tus datos" sí afirma completitud y conserva el
        // cierre estricto mientras exista cualquier campo faltante.
        if (/\b(?:todos?\s+(?:tus?\s+)?datos|tus?\s+datos|los\s+datos)\b/u.test(assertiveClause)) {
          return true;
        }
        const assertedFields = new Set<string>();
        if (/\bnombre\b/u.test(assertiveClause)) assertedFields.add('nombre');
        if (/\bapellido\b/u.test(assertiveClause)) assertedFields.add('apellido');
        if (/\b(?:correo|email)\b/u.test(assertiveClause)) assertedFields.add('correo');
        if (/\btelefono\b/u.test(assertiveClause)) assertedFields.add('telefono');
        return [...assertedFields].some((field) => missingIntakeFields.has(field));
      });
    });
  if (claimsIncompleteIntakeAsRecorded) {
    rejections.push({ code: 'UNSUPPORTED_OPERATIONAL_CLAIM', subject: 'contact_details' });
  }
  // The profile receipt refused these values: the reply must not present
  // them as recorded or as the agent's own correction (2026-11-05).
  for (const update of rejectedProfileValuesInReplyV1({ proposal: input.proposal, context: input.context })) {
    rejections.push({ code: 'UNSUPPORTED_OPERATIONAL_CLAIM', subject: `contact_profile_rejected:${update.field}` });
  }

  // A known field is evidence, not a conversational suggestion. Return a
  // redundant request to Agent A so it can rewrite its own words; never let
  // the orchestrator publish the false "me falta" claim or rewrite it.
  for (const request of input.proposal.profile_requests ?? []) {
    const eligible = new Set(eligibleContactRequestFieldsV1({
      values: input.context.customer.contact_intake,
      mode: request.mode,
      rejection: input.context.turn_rejection,
      collectable_confirmed_fields: request.purpose === 'call'
        ? (input.context.capabilities.call_contact_requirements ?? [])
          .filter(({ reason }) => reason === 'written_whatsapp_confirmation_required')
          .map(({ field }) => field)
        : [],
    }));
    for (const field of request.fields) {
      if (!eligible.has(field)) {
        rejections.push({
          code: 'ACTION_NOT_AUTHORIZED',
          subject: `contact_profile.already_confirmed.${field}`,
        });
      }
    }
  }

  const action = input.proposal.proposed_action
  // Live 2026-11-10: mirrors the backend policy (`purchaseStepWithoutCourse`,
  // `linkRequestFillsMissingPlan`). With NO persisted course, a link action may
  // name an exact catalog course only if the model declares it as the paid
  // course; the backend policy re-checks it against durable facts.
  // Owner 2026-11-18: a code taken from the family the customer named, without a level chosen
  // (select_course naming that exact code), is a guess, not a recovered selection.
  const unchosenFamilyLevel = action.type === 'send_payment_link'
    && (input.context.capabilities.action_requirements ?? []).some((requirement) => (
      requirement.action === 'send_payment_link' && requirement.missing.includes('course_selection')
        && requirement.options.course_selection.some((option) => option.code === action.offering_code)))
    && !((input.proposal.move.move === 'select_course' || input.proposal.move.secondary_moves.includes('select_course'))
      && input.proposal.move.course_reference === action.offering_code)
  const recoversCourseNow = input.context.commercial_state.selected_offering_code === null
    && action.type === 'send_payment_link'
    && !unchosenFamilyLevel
    && input.context.catalog.available_offerings.some((offering) => offering.code === action.offering_code)
    && (input.proposal.course_mentions ?? []).some((mention) => (
      mention.offering_code === action.offering_code && mention.role === 'paid'
    ))
  const requestsPaymentLink = input.proposal.move.move === 'request_payment_link'
    || input.proposal.move.secondary_moves.includes('request_payment_link')
  const selectsPlanMove = input.proposal.move.move === 'select_payment_plan'
    || input.proposal.move.secondary_moves.includes('select_payment_plan')
  const carriesCanonicalPlan = input.proposal.move.payment_plan !== undefined
    && input.context.catalog.payment_plans.some((plan) => plan.code === input.proposal.move.payment_plan)
  // A persisted plan still wins; a link request only fills a missing one.
  const linkRequestFillsMissingPlan = requestsPaymentLink && !selectsPlanMove
    && input.context.commercial_state.selected_payment_plan === null && carriesCanonicalPlan
  const selectsCanonicalPlanNow = (selectsPlanMove || linkRequestFillsMissingPlan)
    && carriesCanonicalPlan
    && action.type === 'send_payment_link'
    && action.payment_plan === input.proposal.move.payment_plan
    && (recoversCourseNow
      || (action.offering_code === input.context.commercial_state.selected_offering_code
        && action.offering_code === input.context.catalog.selected_offering?.code))
  const selectsKnownPlanNow = (selectsPlanMove || linkRequestFillsMissingPlan) && carriesCanonicalPlan
  if (action.type === 'none' && requestsPaymentLink
    && input.context.commercial_state.selected_payment_plan === null
    && !selectsKnownPlanNow
    && !asksUnmetPaymentLinkRequirementV1({ proposal: input.proposal, context: input.context })
    && (input.context.capabilities.intake_missing ?? []).length === 0) {
    rejections.push({ code: 'PLAN_NOT_SELECTED', subject: 'payment_plan' })
  }
  if (action.type === 'send_payment_link') {
    if (!input.context.capabilities.may_send_payment_link) {
      rejections.push({ code: 'ACTION_NOT_AUTHORIZED', subject: 'send_payment_link' })
    }
    if (input.context.commercial_state.selected_offering_code === null && !recoversCourseNow) {
      rejections.push({ code: 'COURSE_NOT_RESOLVED', subject: 'course_selection' })
    }
    if (input.context.commercial_state.selected_payment_plan === null && !selectsCanonicalPlanNow) {
      rejections.push({ code: 'PLAN_NOT_SELECTED', subject: 'payment_plan' })
    }
    // `?? []`: un contexto construido a mano —tests, replay— no pasó por el
    // default del schema. El validador no puede asumir que Zod ya corrió.
    for (const field of input.context.capabilities.intake_missing ?? []) {
      rejections.push({ code: 'MISSING_INTAKE', subject: field })
    }
  }
  const resendsProgramWithoutRequest = action.type === 'send_course_program'
    && input.context.capabilities.course_programs?.sent_offering_codes.includes(action.offering_code) === true
    && ![input.proposal.move.move, ...input.proposal.move.secondary_moves].includes('request_course_program');
  if (action.type === 'send_course_program'
    && (!sendableProgramCodesV1(input.context).includes(action.offering_code) || resendsProgramWithoutRequest)) {
    rejections.push({ code: 'ACTION_NOT_AUTHORIZED', subject: 'send_course_program' })
  }
  // An explicit request for the programme of the course in focus comes with
  // its material in the same turn. Explaining the course is not a request
  // (owner 2026-11-11: advise first, the ficha is not thrown on first mention).
  {
    const focus = input.context.catalog.selected_offering
    const turnMoves = new Set([input.proposal.move.move, ...input.proposal.move.secondary_moves])
    const asksContents = turnMoves.has('request_course_program')
    const commercialTurn = ['price_objection', 'ask_payment_options', 'select_payment_plan', 'request_payment_link',
      'explicit_promotion_request', 'decline_purchase', 'request_call', 'provide_contact_details'].some((move) => turnMoves.has(move as never))
    if (focus && action.type === 'none' && asksContents && !commercialTurn
      && sendableProgramCodesV1(input.context).includes(focus.code)) {
      rejections.push({ code: 'PROGRAM_SEND_REQUIRED', subject: `send_course_program:${focus.code}` })
    }
  }
  if (action.type === 'send_test_payment_link') {
    for (const field of input.context.capabilities.intake_missing ?? []) {
      rejections.push({ code: 'MISSING_INTAKE', subject: field })
    }
  }
  const callAuthorized = input.context.capabilities.may_request_call_now || (
    action.type === 'request_call_now' && interpretsCall(input.context.capabilities.call_execution?.next_step)
    && input.proposal.move.move === 'request_call' && canInterpretAvailability(input.context.turn_rejection)
    && action.availability?.kind !== 'immediate_request'
    && input.context.capabilities.call_execution?.next_step === 'interpret_availability'
    && matchesCurrentAvailabilityEvidence(input.context.turn.batch_messages, action.availability));
  if (action.type === 'request_call_now' && !callAuthorized) {
    rejections.push({ code: 'ACTION_NOT_AUTHORIZED', subject: 'request_call_now' })
  }

  const moves = new Set([
    input.proposal.move.move,
    ...input.proposal.move.secondary_moves,
  ]);
  const missingIntake = input.context.capabilities.intake_missing ?? [];
  const missingCallIntake = input.context.capabilities.required_contact_fields?.call
    ?? (['nombre', 'apellido', 'correo', 'telefono'] as const)
      .filter((field) => missingIntakeFields.has(field));
  const needsIntakeForRequestedCall = moves.has('request_call')
    && missingCallIntake.length > 0
    && !input.context.capabilities.may_request_call_now
    && input.proposal.proposed_action.type === 'none';
  if (
    needsIntakeForRequestedCall
    && !mentionsMissingIntakeField(input.proposal.response.messages, missingCallIntake)
  ) {
    for (const field of missingCallIntake) {
      rejections.push({ code: 'MISSING_INTAKE', subject: field });
    }
  }
  const currentPaymentDeferral = hasTemporalPaymentDeferral(
    input.context.turn.batch_messages.map((message) => ({ content: message.text })),
    input.context.commercial_state.awaiting_reply === 'payment_confirmation'
      || input.context.commercial_state.awaiting_reply === 'contact_details',
  );
  const currentPurchaseDecline = hasExplicitPurchaseDecline(
    input.context.turn.batch_messages.map((message) => ({ content: message.text })),
  );
  const paymentDeferred = (moves.has('decline_purchase') && currentPurchaseDecline) || (
    currentPaymentDeferral && (
      moves.has('defer_payment')
      || input.proposal.move.vetoes.includes('payment_link')
      || input.proposal.move.vetoes.includes('purchase')
    )
  );
  // A bonus the capability does not allow (checkout, no candidates) is pruned by the backend, so it
  // cannot own the turn: the copy must still ask for the missing data.
  const promotionEffectOwnsThisTurn = (input.proposal.proposed_action.type === 'offer_course_bonus'
      && input.context.capabilities.course_bonus?.may_offer_bonus === true)
    || input.proposal.proposed_action.type === 'accept_promotion';
  const mustGuideIntake = missingIntake.length > 0
    && !paymentDeferred
    && !promotionEffectOwnsThisTurn
    && (
    input.context.commercial_state.awaiting_reply === 'contact_details'
    || moves.has('request_payment_link')
  );
  if (
    mustGuideIntake
    && !mentionsMissingIntakeField(input.proposal.response.messages, missingIntake)
    && !rejections.some((reason) => reason.code === 'MISSING_INTAKE')
  ) {
    rejections.push({ code: 'MISSING_INTAKE', subject: missingIntake[0]! });
  }

  // V6 — ofertas visibles <= ledger, tope dos. Una oferta que el modelo
  // escribe dentro de su propia narrativa cuenta igual que la del campo.
  const declaredCallOffer = input.proposal.response.call_offer;
  const resumesAcceptedCall = input.context.commercial_state.call_preference === 'call'
    && input.context.commercial_state.call_offer_status === 'accepted';
  const channelChoice = moves.has('continue_by_chat') || moves.has('decline_call');
  const currentTurnRejectsCall = channelChoice || supportsChatPreferenceV1(
    currentCustomerText,
    input.context.commercial_state.awaiting_reply === 'call_or_chat',
  );
  const callRequestSupported = !currentTurnRejectsCall
    && !input.proposal.move.vetoes.includes('call')
    && (moves.has('request_call') || resumesAcceptedCall);
  const requestedCallNow = moves.has('request_call') && input.proposal.proposed_action.type === 'request_call_now'
    && callAuthorized && callRequestSupported
    && !input.proposal.move.vetoes.includes('call');
  const claimsCallDispatchWithoutAction = input.proposal.proposed_action.type !== 'request_call_now'
    && [...input.proposal.response.messages, typeof declaredCallOffer === 'string' ? declaredCallOffer : '']
      .some(message => claimsImmediateCallDispatchV1(message, input.context.commercial_state.active_call?.status));
  if (claimsCallDispatchWithoutAction) {
    rejections.push({ code: 'UNSUPPORTED_OPERATIONAL_CLAIM', subject: 'call_confirmation' });
  }
  // A declaration that also claims an enrolment already exists is removed by
  // the backend's state guard, so it cannot count as the required visible offer.
  const unsupportedDeclaredOffer = typeof declaredCallOffer === 'string'
    && /\b(?:inscripci[oó]n|matr[ií]cula|preinscripci[oó]n)\b[^.!?]{0,48}\b(?:confirmad|cargad|completad|realizad|registrad)\w*/iu.test(declaredCallOffer);
  if (unsupportedDeclaredOffer) {
    rejections.push({ code: 'UNSUPPORTED_OPERATIONAL_CLAIM', subject: 'call_offer' });
  }
  const offersACall = !unsupportedDeclaredOffer && typeof declaredCallOffer === 'string'
    && solicitsACallV1(declaredCallOffer, true)
    || !requestedCallNow && input.proposal.response.messages.some((message) => solicitsACallV1(message))
  if (offersACall && !callRequestSupported && (!input.context.capabilities.may_offer_call
    || input.context.commercial_state.call_offer_count >= PROACTIVE_CALL_OFFER_LIMIT_V1)) {
    rejections.push({ code: 'CALL_BUDGET_EXHAUSTED', subject: 'call_offer' })
  }

  if (input.proposal.move.vetoes.includes('call') && !channelChoice) rejections.push({ code: 'CHANNEL_PREFERENCE_NOT_SUPPORTED', subject: 'call_preference' });
  if (channelChoice && offersACall) rejections.push({ code: 'CHANNEL_PREFERENCE_NOT_SUPPORTED', subject: 'call_offer' });
  if ((input.proposal.proposed_action.type === 'request_call_now' || (
    moves.has('request_call') && !callRequestSupported
  )) && !requestedCallNow
      && !rejections.some((reason) => reason.code === 'ACTION_NOT_AUTHORIZED' && reason.subject === 'request_call_now')) {
    rejections.push({ code: 'ACTION_NOT_AUTHORIZED', subject: 'request_call_now' });
  }
  const state = input.context.commercial_state;
  const duplicatesDeclaredCallOffer = typeof declaredCallOffer === 'string'
    && solicitsACallV1(declaredCallOffer, true)
    && messagesWithoutExactCallOfferV1(input.proposal.response).some((message) => solicitsACallV1(message));
  if (duplicatesDeclaredCallOffer) {
    // This is transport deduplication, not conversational planning: preserve
    // the dedicated invitation and remove only a second invitation authored
    // in response.messages. An embedded invitation without call_offer remains
    // valid model-owned copy.
    rejections.push({ code: 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID', subject: 'call_offer' });
  }
  const selectedCourseReferenceIsCanonical = [
    ...(input.context.catalog.selected_offering ? [input.context.catalog.selected_offering] : []),
    ...input.context.catalog.candidate_offerings,
    ...input.context.catalog.available_offerings,
  ].some((offering) => offering.code === input.proposal.move.course_reference);
  const missingCourseSubject = moves.has('select_course')
    && !selectedCourseReferenceIsCanonical
    ? 'course_reference'
    : null;
  if (missingCourseSubject !== null) {
    rejections.push({ code: 'COURSE_NOT_RESOLVED', subject: missingCourseSubject });
  }
  // V7 — ninguna URL escrita por el modelo. El link lo inserta el backend.
  for (const message of input.proposal.response.messages) {
    if (extractUrlCandidates(message).length > 0) {
      rejections.push({ code: 'FACT_VALUE_MISMATCH', subject: 'model_authored_url' })
      break
    }
  }

  if (rejections.length === 0) return null

  return {
    schema_version: 1,
    rejection_id: input.rejection_id,
    attempt: 1,
    rejections,
    authorized_alternatives: {
      fact_ids: [...planned],
      actions: authorizedActionsV1(input.context),
      missing_information: [
        ...(input.context.capabilities.intake_missing ?? []),
        ...(rejections.some((reason) => reason.code === 'PLAN_NOT_SELECTED') ? ['payment_plan'] : []),
      ],
    },
  }
}

/**
 * Programme PDFs that can be proposed: every available one. A code already
 * delivered is proposable only when the customer asks for it again
 * (request_course_program in the turn); the validator enforces that.
 */
export function sendableProgramCodesV1(context: AgentAContextV1): string[] {
  const programs = context.capabilities.course_programs
  if (!programs) return []
  return [...programs.available_offering_codes]
}

function authorizedActionsV1(context: AgentAContextV1): string[] {
  const actions: string[] = ['none']
  if (sendableProgramCodesV1(context).length > 0) actions.push('send_course_program')
  if (context.capabilities.may_send_payment_link) actions.push('send_payment_link')
  if ((context.catalog.test_payment_options?.length ?? 0) > 0) actions.push('send_test_payment_link')
  if (context.capabilities.may_request_call_now || interpretsCall(context.capabilities.call_execution?.next_step)) actions.push('request_call_now')
  // A pure wording/fact rejection must not strip an effect the capability still allows: the repair
  // of valid copy would otherwise be conversation-only and discard the model's authorized bonus.
  const bonus = context.capabilities.course_bonus
  if (bonus?.enabled === true && bonus.may_offer_bonus === true) actions.push('offer_course_bonus')
  if (bonus?.may_accept_offer) actions.push('accept_promotion')
  return actions
}

/**
 * Solicitud de llamada dentro de la narrativa del modelo. Mencionar una
 * llamada no es ofrecerla: confirmar una que el cliente pidió, o reconocer que
 * la rechazó, habla de llamadas sin gastar presupuesto.
 */
const CALL_SOLICITATION_V1 = /\b(?:te\s+llamo|te\s+llamamos|(?:puedo|podemos)\s+llamar(?:te|los?|las?|le|les|nos)?|una\s+llamada|coordinamos\s+una\s+llamada|prefer[íi]s\s+que\s+te\s+llame)\b/iu
const NOT_AN_OFFER_V1 = /\b(?:ya\s+(?:qued|registr|solicit)|no\s+te\s+llam|sin\s+llamada)/iu
const DECLARED_CALL_CHANNEL_V1 = /\b(?:llam|videollam)|\btel[eé]fono\b|\btelef[oó]nic(?:a|o|as|os)\b|\bvoz\b|\bcontact(?:arte|emos)\b/iu
export { claimsImmediateCallDispatchV1 }

export function solicitsACallV1(message: string, declaredOffer = false): boolean {
  if (declaredOffer) {
    return message.split(/[.;!?…¿¡,]|\s+(?:y|pero|aunque|sin embargo)\s+/iu)
      .some(clause => DECLARED_CALL_CHANNEL_V1.test(clause) && !NOT_AN_OFFER_V1.test(clause))
  }
  return CALL_SOLICITATION_V1.test(message)
    && !NOT_AN_OFFER_V1.test(message)
}

/**
 * Escalera de reparación (§ 07). Se baja un escalón sólo cuando el anterior no
 * alcanza, y el tercero es un piso, no una opción.
 *
 * N1 se acepta sólo si conserva contenido. Antes, podar hasta dejar la nada se
 * resolvía con una frase fija: el cliente recibía una oración que no contestaba
 * lo que había preguntado, y el modelo nunca se enteraba.
 */
export type RepairLevelV1 =
  | { readonly level: 'N1'; readonly messages: readonly string[] }
  | { readonly level: 'N2'; readonly messages: readonly [] }
  | { readonly level: 'N3'; readonly messages: readonly [] }

export function decideRepairLevelV1(input: {
  readonly rejection: TurnRejectionV1
  readonly pruned_messages: readonly string[]
  readonly repair_enabled: boolean
  readonly already_repaired?: boolean
  /** Último mensaje del agente, para no resolver podando hacia él. */
  readonly previous_agent_reply?: string | null
}): RepairLevelV1 {
  const survives = input.pruned_messages.some((message) => message.trim().length > 0)

  // Un rechazo de acción no es podable: no hay oración que quitar que vuelva
  // válida una acción sin precondición. Una repetición tampoco: quitar
  // oraciones sólo puede acercar el borrador al turno anterior, nunca alejarlo.
  const prunable = !input.rejection.rejections.some((reason) => (
    reason.code === 'ACTION_NOT_AUTHORIZED'
    || reason.code === 'CALL_BUDGET_EXHAUSTED'
    || reason.code === 'MISSING_INTAKE'
    || reason.code === 'REPEATED_AGENT_REPLY'
    || reason.code === 'CALL_OFFER_MESSAGE_BOUNDARY_INVALID'
    || reason.code === 'CHANNEL_PREFERENCE_NOT_SUPPORTED'
  ))

  // La repetición puede aparecer recién al podar: el borrador traía además
  // algo no autorizado, se le quitó, y lo que quedó es el mensaje anterior.
  // Entregarlo sería contestar con el turno previo, así que la poda deja de
  // ser una resolución válida.
  const prunesIntoRepeat = input.previous_agent_reply !== null
    && input.previous_agent_reply !== undefined
    && sameVisibleText(input.pruned_messages, input.previous_agent_reply)

  if (prunable && survives && !prunesIntoRepeat) {
    return { level: 'N1', messages: input.pruned_messages }
  }
  // A5: tope duro. Una reparación ya intentada no abre otra, o un rechazo
  // determinista produciría un lazo.
  if (input.repair_enabled && input.already_repaired !== true) {
    return { level: 'N2', messages: [] }
  }
  // R2: apagar el flag cae a N3, nunca a silencio.
  return { level: 'N3', messages: [] }
}
