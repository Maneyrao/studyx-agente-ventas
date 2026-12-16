import { ChatFollowupCapabilitySchema, ContactProfileContextV1Schema, SupportHoldContextV1Schema, RecordedNegotiationFactsV1Schema, CourseBonusLadderV1Schema, SalesProfileMemoriesV1Schema, ClaimFichaV1Schema } from './agent-a-brain'
import { z } from '@bpinternal/zui'
import { ConversationPipelineCommitV1Schema } from './conversation-pipeline'
import { AgentATurnCommitV2Schema } from './agent-turn-v2'
import { TurnRejectionCodeSchema } from './turn-rejection'

export const SourceSchema = z.literal('botpress')
export const ChannelSchema = z.enum(['emulator', 'whatsapp', 'telegram'])
export const MessageTypeSchema = z.enum(['text', 'audio', 'image', 'unsupported'])

export const AudioReferenceSchema = z.object({
  provider_file_id: z.string().min(1).max(512),
  mime_type: z.string().min(1).max(128),
  duration_seconds: z.number().int().nonnegative().nullable().default(null),
  transcription_status: z.enum(['ok', 'failed', 'skipped']),
  transcription_provider: z.string().min(1).max(64).nullable().default(null),
}).strict()

export const MessageMetadataSchema = z.record(
  z.string().max(64),
  z.union([z.string().max(512), z.number(), z.boolean()])
)

export const MessageSchema = z.object({
  type: MessageTypeSchema,
  text: z.string().min(1).max(4096),
  occurred_at: z.string().min(1),
  reply_to_external_message_id: z.string().min(1).max(512).nullable().default(null),
  audio_reference: AudioReferenceSchema.nullable().default(null),
  metadata: MessageMetadataSchema.default({}),
})

export const SandboxProviderSchema = z.enum(['telegram_sandbox'])

export const InboundEnvelopeSchema = z.object({
  schema_version: z.literal(1),
  source: SourceSchema,
  identity_owner: z.literal('agent_a_v1').optional(),
  channel: ChannelSchema,
  integration_id: z.string().min(1).max(512),
  external_message_id: z.string().min(1).max(512),
  provider_message_id: z.string().min(1).max(512).optional(),
  external_conversation_id: z.string().min(1).max(512),
  external_user_id: z.string().min(1).max(512),
  phone_e164: z.string().min(8).max(16).optional(),
  trace_id: z.string().uuid(),
  botpress_conversation_id: z.string().min(1).max(512).optional(),
  botpress_user_id: z.string().min(1).max(512).optional(),
  message: MessageSchema,
  // When set, the backend treats this envelope as belonging to a sandbox provider
  // for idempotency (channel_events/channel_threads UNIQUE(provider, ...)) and for
  // the real-side-effect lock. The transport channel remains truthful: Telegram
  // is `telegram`; the sandbox marker controls safety independently.
  sandbox_provider: SandboxProviderSchema.nullable().default(null),
})

export type AudioReference = z.infer<typeof AudioReferenceSchema>
export type MessageMetadata = z.infer<typeof MessageMetadataSchema>
export type InboundMessage = z.infer<typeof MessageSchema>
export type InboundEnvelope = z.infer<typeof InboundEnvelopeSchema>

export const ResponseTypeSchema = z.enum([
  'social_reply',
  'commercial_reply',
  'clarification',
  'complaint_ack',
  'automation_only',
  'opt_out_ack',
  'out_of_scope',
  'technical_fallback',
])

export const MEMORY_CANDIDATE_TYPES = [
  'study_goal',
  'study_context',
  'preference',
  'constraint',
  'objection',
  'timeline',
  'contact_preference',
] as const

export const MemoryCandidateSchema = z.object({
  type: z.enum(MEMORY_CANDIDATE_TYPES),
  key: z.string().min(1).max(128),
  value: z.string().min(1).max(4096),
  source_quote: z.string().min(1).max(4096),
  confidence: z.number().min(0).max(1),
}).strict()

export const IntentSchema = z.enum([
  'social',
  'commercial',
  'commercial_decline',
  'complaint',
  'human_request',
  'opt_out',
  'out_of_scope',
  'unknown',
])

/**
 * Business actions the backend will accept. `mark_hot_lead` and `log_objection`
 * are purely observational — nothing outside the database changes when one is
 * recorded, so a replay can never double-promise anything.
 *
 * `escalate_to_human` is intentionally absent from the producer schema: there
 * is no human queue in this product, so the agent must never be able to emit
 * one. Next.js refuses it too; this is the local half of a rule validated on
 * both sides, with the backend holding final authority.
 */
export const BusinessActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mark_hot_lead'), score: z.number().min(0).max(1) }).strict(),
  z.object({
    type: z.literal('log_objection'),
    objection_key: z.string().min(1).max(128),
    quote: z.string().min(1).max(1024),
  }).strict(),
])

export const RetrievalUsedSchema = z.object({
  kb: z.boolean(),
  long_term_memory: z.boolean(),
  summary_version: z.number().int().nonnegative().nullable(),
}).strict()

/**
 * Decision v4 call protocol, additive over v3. `call_offer` proposes a call
 * and waits; `call_confirmation` + `request_call_now` asks the backend for
 * one. The action never carries contact identity, call/provider IDs or
 * consent evidence. The sole phone-shaped exception is an evidence-backed
 * destination for this PSTN call; it never updates the contact profile.
 */
export const RequestCallNowActionSchema = z.object({
  type: z.literal('request_call_now'),
  reason: z.enum(['direct_request', 'accepted_offer']),
  course_of_interest: z.string().min(1).max(128).optional(),
  call_destination: z.object({
    phone_e164: z.string().regex(/^\+[1-9]\d{7,14}$/u),
    source_message_id: z.string().uuid(),
    source_quote: z.string().trim().min(1).max(4_096),
  }).strict().optional(),
}).strict()

/**
 * The typed payment-link action (spec §4). `offering_sku` is a canonical sku
 * string or null — never a URL or an amount. The producer side enforces the
 * same shape rule as `.strict()` gives request_call_now: an unknown key is
 * exactly where a URL or an amount would be smuggled in under another name.
 * The link itself never rides in this action; the backend resolves it from
 * configuration only, after revalidating plan_code against the customer's
 * explicit choice in the current batch.
 */
export const SendPaymentLinkActionSchema = z.object({
  type: z.literal('send_payment_link'),
  plan_code: z.enum(['monthly_12', 'monthly_6', 'one_time']),
  offering_sku: z.string().min(1).max(128)
    .refine((value) => !/https?:\/\//i.test(value), 'OFFERING_SKU_LOOKS_LIKE_URL')
    .refine((value) => !/\d[.,]\d{2}|\busd\b|\bars\b|[$€£]/i.test(value), 'OFFERING_SKU_LOOKS_LIKE_AMOUNT')
    .nullable(),
  promotion_code: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
}).strict()

export const SchedulePriceObjectionCheckinActionSchema = z.object({
  type: z.literal('schedule_price_objection_checkin'),
  reason: z.literal('price_objection'),
}).strict()

export const RequestPromotionReviewActionSchema = z.object({
  type: z.literal('request_promotion_review'),
  reason: z.literal('persistent_price_objection'),
  bonus_offering_code: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/).optional(),
}).strict()

export const SendCourseProgramActionSchema = z.object({
  type: z.literal('send_course_program'),
  offering_code: z.string().trim().min(1).max(160),
}).strict()

export const OfferCourseBonusActionSchema = z.object({
  type: z.literal('offer_course_bonus'),
  bonus_offering_code: z.string().trim().min(1).max(160),
  interest_offering_code: z.string().trim().min(1).max(160),
}).strict()

// Keep the unrefined object inside Zod 3's discriminated union.
const AcceptPromotionActionObjectSchema = z.object({
  type: z.literal('accept_promotion'),
  promotion_code: z.string().trim().min(1).max(160).optional(),
  interest_offering_code: z.string().trim().min(1).max(160).optional(),
  promotion_cycle_id: z.string().trim().min(1).max(160).optional(),
  offer_version: z.number().int().min(1).optional(),
}).strict()

function hasCompletePromotionAcceptance(action: {
  type: string; promotion_code?: string; interest_offering_code?: string;
  promotion_cycle_id?: string; offer_version?: number;
}): boolean {
  if (action.type !== 'accept_promotion') return true
  const fields = [action.promotion_code, action.interest_offering_code, action.promotion_cycle_id, action.offer_version]
  return fields.every((field) => field === undefined) || fields.every((field) => field !== undefined)
}

export const AcceptPromotionActionSchema = AcceptPromotionActionObjectSchema
  .refine(hasCompletePromotionAcceptance, 'DIRECT_PROMOTION_ACCEPTANCE_FIELDS_REQUIRED')

export const DecisionBusinessActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mark_hot_lead'), score: z.number().min(0).max(1) }).strict(),
  z.object({
    type: z.literal('log_objection'),
    objection_key: z.string().min(1).max(128),
    quote: z.string().min(1).max(1024),
  }).strict(),
  RequestCallNowActionSchema,
  SendPaymentLinkActionSchema,
  SendPaymentLinkActionSchema.extend({ type: z.literal('send_zelle_instructions'), plan_code: z.literal('one_time'),
    offering_sku: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    channel_selection: z.object({ source_message_id: z.string().uuid(), source_quote: z.string().trim().min(1).max(2048) }).strict(),
  }).strict(),
  SchedulePriceObjectionCheckinActionSchema,
  RequestPromotionReviewActionSchema,
  AcceptPromotionActionObjectSchema,
  OfferCourseBonusActionSchema,
  SendCourseProgramActionSchema,
]).refine(hasCompletePromotionAcceptance, 'DIRECT_PROMOTION_ACCEPTANCE_FIELDS_REQUIRED')

export const DecisionResponseTypeSchema = z.enum([
  'social_reply',
  'commercial_reply',
  'clarification',
  'complaint_ack',
  'automation_only',
  'opt_out_ack',
  'out_of_scope',
  'technical_fallback',
  'call_offer',
  'call_confirmation',
])

export const DecisionSchema = z.object({
  schema_version: z.union([z.literal(3), z.literal(4)]),
  intent: IntentSchema,
  kind: z.enum(['reply', 'clarify', 'suppress']),
  response: z.string().min(1).max(4096).nullable(),
  response_type: DecisionResponseTypeSchema.nullable(),
  confidence: z.number().min(0).max(1),
  reason_code: z.string().min(1).max(128),
  business_action: DecisionBusinessActionSchema.nullable(),
  memory_candidates: z.array(MemoryCandidateSchema).max(10),
  missing_information: z.array(z.string().min(1).max(128)).max(20),
  next_state: z.enum(['completed', 'waiting_user']),
  retrieval_used: RetrievalUsedSchema.nullable(),
}).strict().superRefine((decision, context) => {
  if (
    decision.kind === 'suppress'
    && (
      decision.response !== null
      || decision.response_type !== null
      || decision.business_action !== null
      || decision.memory_candidates.length > 0
      || decision.missing_information.length > 0
    )
  ) {
    context.addIssue({ code: 'custom', message: 'SUPPRESS_HAS_SIDE_EFFECT' })
  }
  if (
    decision.kind === 'clarify'
    && (
      decision.response === null
      || decision.response_type === null
      || decision.missing_information.length === 0
      || decision.next_state !== 'waiting_user'
    )
  ) {
    context.addIssue({ code: 'custom', message: 'INVALID_CLARIFICATION' })
  }
  if (decision.kind === 'reply' && (decision.response === null || decision.response_type === null)) {
    context.addIssue({ code: 'custom', message: 'REPLY_REQUIRES_RESPONSE' })
  }
  if (
    decision.intent === 'opt_out'
    && (
      decision.response_type !== 'opt_out_ack'
      || decision.memory_candidates.length > 0
      || decision.next_state !== 'completed'
    )
  ) {
    context.addIssue({ code: 'custom', message: 'INVALID_OPT_OUT' })
  }
  // Un pedido de humano se responde, no se deriva: no hay humano al que derivar.
  if (
    decision.intent === 'human_request'
    && (decision.response_type !== 'automation_only' || decision.next_state !== 'waiting_user')
  ) {
    context.addIssue({ code: 'custom', message: 'INVALID_HUMAN_REQUEST' })
  }
  // Reglas v4: el protocolo de llamada no existe por debajo de schema 4.
  const requestsCall = decision.business_action?.type === 'request_call_now'
  const isCallResponse = decision.response_type === 'call_offer' || decision.response_type === 'call_confirmation'
  if (decision.schema_version !== 4 && (requestsCall || isCallResponse)) {
    context.addIssue({ code: 'custom', message: 'CALL_PROTOCOL_REQUIRES_V4' })
  }
  if (
    decision.response_type === 'call_offer'
    && (decision.business_action !== null || decision.kind !== 'reply' || decision.next_state !== 'waiting_user')
  ) {
    context.addIssue({ code: 'custom', message: 'INVALID_CALL_OFFER' })
  }
  if (requestsCall !== (decision.response_type === 'call_confirmation')) {
    context.addIssue({ code: 'custom', message: 'INVALID_CALL_REQUEST' })
  }
})

export type Decision = z.infer<typeof DecisionSchema>

export const RecentTurnSchema = z.object({
  id: z.string().uuid().optional(),
  direction: z.enum(['inbound', 'outbound']),
  content: z.string(),
  created_at: z.string(),
  // Causal links are projection metadata only. They let the brain collapse
  // physical rows into customer/agent interventions without changing storage
  // or the message-delivery contract.
  batch_id: z.string().uuid().nullable().optional(),
  in_reply_to: z.string().uuid().nullable().optional(),
})

export const MemoryItemSchema = z.object({
  content: z.string(),
  similarity: z.number(),
  created_at: z.string(),
})

export const PolicySchema = z.object({
  may_respond: z.boolean(),
  allowed_response_types: z.array(ResponseTypeSchema),
  reason: z.string().nullable().default(null),
})

export const ContactContextSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  name: z.string().nullable().default(null),
  blocked: z.boolean(),
  consent_status: z.enum(['allowed', 'revoked', 'unknown']),
})

export const ExistingResultSchema = z
  .object({
    decision_id: z.string().uuid().nullable().default(null),
    outbound_id: z.string().uuid().nullable().default(null),
    delivery_status: z.string().nullable().default(null),
    next_state: z.enum(['completed', 'waiting_user']),
  })
  .nullable()
  .default(null)

/**
 * The durable window this inbound joined. The workflow sleeps until `due_at`
 * and then claims; it never decides on its own that a turn is ready, which is
 * what makes three fast messages produce one answer instead of three.
 */
export const BatchWindowSchema = z.object({
  id: z.string().uuid(),
  state: z.enum(['waiting', 'claimed', 'completed', 'abandoned']),
  joined_existing: z.boolean(),
  due_at: z.string().min(1),
  hard_deadline_at: z.string().min(1),
  conversation_seq: z.number().int(),
  message_count: z.number().int(),
})

/**
 * Ingest is now persistence only. It carries no context: building one before
 * knowing who owns the turn meant a five-message burst paid five times for a
 * single answer. The context arrives with the claim.
 */
export const IngestResponseSchema = z.object({
  status: z.enum(['accepted', 'duplicate', 'suppressed']),
  replayed: z.boolean(),
  trace_id: z.string().uuid(),
  turn_id: z.string().uuid(),
  conversation_id: z.string().uuid(),
  batch: BatchWindowSchema,
  policy: PolicySchema,
  contact: ContactContextSchema,
  existing_result: ExistingResultSchema,
})

export type IngestResponse = z.infer<typeof IngestResponseSchema>

export const BatchMessageSchema = z.object({
  id: z.string().uuid(),
  conversation_seq: z.number().int(),
  content: z.string(),
  created_at: z.string(),
  occurred_at: z.string().optional(),
  message_type: z.string(),
  opt_out_ack_eligible: z.boolean().optional(),
})

export const SelectedMemorySchema = z.object({
  memory_id: z.string(),
  type: z.string(),
  key: z.string(),
  value: z.string(),
  source_quote: z.string(),
  similarity: z.number(),
  recorded_at: z.string(),
})

export const KnowledgeItemSchema = z.object({
  source_uri: z.string(),
  title: z.string(),
  content: z.string(),
  similarity: z.number(),
  offering_code: z.string().min(1).max(160).optional(),
})

/**
 * The bounded sales/call context handed to Agent A on every claimed turn.
 * Never carries phone, provider credentials, a transcript or unbounded call
 * analysis — only what the deterministic call-offer policy allows and the
 * facts that produced it.
 */
export const SalesContextSchema = z.object({
  mode: z.enum(['advising', 'awaiting_call_consent', 'call_pending', 'in_call', 'post_call']),
  stage: z.enum([
    'exploring', 'qualified', 'course_selected', 'plan_selected',
    'payment_link_sent', 'handoff', 'closed',
  ]).default('exploring'),
  course_of_interest: z.string().nullable(),
  offering_code: z.string().nullable().default(null),
  selected_payment_plan: z.enum(['monthly_12', 'monthly_6', 'one_time']).nullable().default(null),
  open_call_offer: z
    .object({
      decision_id: z.string().uuid(),
      expires_at: z.string(),
    })
    .nullable(),
  accepted_call_offer: z
    .object({
      decision_id: z.string().uuid(),
      expires_at: z.string(),
    })
    .nullable()
    .default(null),
  active_call: z
    .object({
      call_id: z.string().uuid(),
      status: z.string(),
    })
    .nullable(),
  allowed_actions: z.array(z.enum(['offer_call', 'request_call_now'])),
  last_call_result: z
    .object({
      call_id: z.string().uuid(),
      result: z.string().nullable(),
      ended_at: z.string(),
      announced_to_customer: z.boolean().optional(),
    })
    .nullable(),
})

/**
 * The controlled context, delivered only to the workflow that won the claim.
 *
 * `knowledge_base` is declared here on purpose: Next.js has been returning it
 * for a while and this schema was the reason the agent could not use it. The
 * `*_available` flags are what let a degraded turn stay a valid turn — an
 * empty list because pgvector is down must never read as "nothing relevant".
 */
/**
 * Bounded commercial facts for the configured workspace. Everything here is
 * backend-derived and rides inside the untrusted-context fence like retrieval:
 * the model reads it, it never chooses the workspace or amends a price.
 */
export const BusinessOfferingSchema = z.object({
  code: z.string(),
  display_name: z.string(),
  aliases: z.array(z.string().min(1).max(128)).max(12).default([]),
  // Owner-authored commercial grouping. The nullable default keeps the
  // Botpress revision compatible with snapshots created before academy was
  // projected by the backend.
  academy: z.string().nullable().default(null),
  offering_type: z.enum(['service', 'course', 'product', 'subscription']),
  description: z.string().nullable().default(null),
  value_proposition: z.string().nullable().default(null),
  price_type: z.enum(['fixed', 'quote', 'free']),
  price: z.object({ amount: z.string(), currency: z.string() }).nullable().default(null),
  price_assertable: z.boolean(),
  billing_interval: z.string().nullable().default(null),
  modality: z.string().nullable().default(null),
  schedules: z
    .array(
      z.object({
        days: z.array(z.string()).default([]),
        start: z.string().nullable().default(null),
        end: z.string().nullable().default(null),
        timezone: z.string().nullable().default(null),
      })
    )
    .default([]),
  certification: z.boolean().nullable().default(null),
  hours_per_month: z.number().nullable().default(null),
  classes: z.number().nullable().default(null),
  modules: z.number().nullable().default(null),
  includes: z.array(z.string()).default([]),
  syllabus_published: z.boolean().nullable().default(null),
  language: z.string().nullable().default(null),
  min_age: z.number().nullable().default(null),
  policies: z.object({
    allowed_promise: z.string().nullable().default(null),
    forbidden_promises: z.array(z.string()).default([]),
    price_message: z.string().nullable().default(null),
  }),
})

export const BusinessContextSchema = z.object({
  // Transitional defaults let a new Botpress revision consume the previous
  // backend snapshot shape. Missing freshness evidence must never make prices
  // assertable, so legacy snapshots degrade closed instead of failing the turn.
  as_of: z.string().min(1).nullable().default(null),
  prices_assertable: z.boolean().default(false),
  workspace: z.object({
    slug: z.string(),
    display_name: z.string(),
    environment: z.enum(['sandbox', 'staging', 'production']),
    default_locale: z.string(),
    timezone: z.string(),
    payment_options: z.array(z.object({
      code: z.enum(['monthly_12', 'monthly_6', 'one_time']),
      label: z.string(),
      total: z.object({ amount: z.literal('360.00'), currency: z.literal('USD') }),
      installments: z.number().int().positive(),
      installment_amount: z.enum(['30.00', '60.00', '360.00']),
      payment_link: z.string().url(),
    }).strict()).default([]),
  }),
  offerings: z.array(BusinessOfferingSchema),
  qualification_fields: z.array(
    z.object({
      code: z.string(),
      prompt: z.string(),
      response_type: z.enum(['boolean', 'single_select', 'multi_select', 'text', 'number']),
      options: z.array(z.string()).default([]),
      is_required: z.boolean(),
      position: z.number().int(),
    })
  ),
  injection_suspected_count: z.number().int().default(0),
  offerings_truncated: z.number().int().nonnegative().default(0),
})

export type BusinessContext = z.infer<typeof BusinessContextSchema>

export const CatalogResolutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('no_catalog_intent') }).strict(),
  z.object({
    kind: z.literal('exact'),
    offeringCode: z.string().min(1),
    displayName: z.string().min(1),
    academy: z.string().nullable(),
    match: z.enum(['canonical', 'unique_typo']),
  }).strict(),
  z.object({
    kind: z.literal('ambiguous'),
    requestedText: z.string(),
    // The backend can conservatively classify a mixed/elliptical request as
    // ambiguous while only one literal candidate is proven. The complete
    // compact catalog still travels with the claim so the brain can clarify;
    // rejecting this shape here turned a valid customer turn into silence.
    candidateCodes: z.array(z.string().min(1)).min(1).max(3),
    clarification: z.enum(['choose_offering', 'choose_area']),
  }).strict(),
  z.object({
    kind: z.literal('not_found'),
    requestedText: z.string(),
    requestedArea: z.string().nullable(),
    alternativeCodes: z.array(z.string().min(1)).max(3),
  }).strict(),
  z.object({
    kind: z.literal('unavailable'),
    reason: z.enum(['snapshot_missing', 'snapshot_truncated', 'snapshot_invalid']),
  }).strict(),
])

/** Complete identity-only catalog; detailed facts stay in business_context. */
export const CatalogIndexSchema = z.object({
  as_of: z.string().min(1),
  offerings_total: z.number().int().nonnegative(),
  offerings: z.array(z.object({
    code: z.string().min(1),
    display_name: z.string().min(1),
    academy: z.string().nullable(),
    aliases: z.array(z.string().min(1).max(128)).max(12).default([]),
  }).strict()),
  injection_suspected_count: z.number().int().nonnegative().default(0),
}).strict().nullable().default(null)

// Claim transport compatibility for a bot-first rollout: earlier backends sent
// a count-based ladder, then an evidence ladder (eligible/price_evidence/...).
// Neither carries permission any more: a persisted price objection no longer
// authorizes a bonus (motive comes from the current message). Both collapse to
// the persisted facts that remain. A malformed ladder falls through to the strict parser.
const LegacyClaimCourseBonusLadderV1Schema = z.object({
  eligible: z.boolean(),
  observed_price_objection_count: z.number().int().nonnegative().optional(),
  required_price_objection_count: z.union([z.literal(2), z.literal(3)]).optional(),
  call_invitation_status: z.enum(['not_offered', 'offered', 'accepted', 'declined']).optional(),
  call_offer_count: z.number().int().nonnegative().optional(),
  may_offer_call: z.boolean().optional(),
  missing_steps: z.array(z.enum(['recorded_price_objections', 'call_invitation', 'price_evidence'])),
  price_evidence: z.boolean().optional(),
  retention_decline: z.boolean().optional(),
  retention_used: z.boolean().optional(),
  price_only_barrier_confirmed: z.boolean().optional(),
  current_turn_price_objection: z.boolean().optional(),
  instant_trigger: z.boolean().optional(),
}).strict()

const IncomingClaimCourseBonusLadderV1Schema = z.preprocess((raw) => {
  const legacy = LegacyClaimCourseBonusLadderV1Schema.safeParse(raw)
  if (!legacy.success) return raw
  return { retention_used: legacy.data.retention_used ?? false, previous_turn_asked_price_question: false }
}, CourseBonusLadderV1Schema)

/** A durable checkout of the chat's sale family. Informational only: carries no URL and authorizes nothing. */
const OpenPurchaseV1Schema = z.object({
  offering_code: z.string().min(1).max(160),
  offering_name: z.string().min(1).max(240),
  plan_code: z.enum(['monthly_12', 'monthly_6', 'one_time']).nullable(),
  status: z.enum(['reserved', 'creating_checkout', 'creation_ambiguous', 'pending', 'paid']),
  environment: z.enum(['test', 'live']),
  link_delivered_at: z.string().nullable(),
  paid_at: z.string().nullable(),
  fulfillment: z.object({
    enrollment_status: z.enum(['active', 'already_enrolled']),
    access_message_status: z.enum([
      'pending', 'dispatched', 'processing', 'sent', 'ambiguous', 'dead_letter', 'cancelled',
    ]).nullable(),
    access_sent_at: z.string().nullable(),
  }).strict().optional(),
}).strict()

const ActionRequirementV1Schema = z.object({
  action: z.enum(['send_payment_link', 'send_test_payment_link']),
  ready: z.boolean(),
  missing: z.array(z.enum(['course_selection', 'payment_plan'])),
  options: z.object({
    course_selection_kind: z.enum(['levels', 'courses']).default('levels'),
    course_selection: z.array(z.object({ code: z.string().min(1), display_name: z.string().min(1) })),
    payment_plan: z.array(z.string().min(1)),
  }),
})

export const ClaimedTurnSchema = z.object({
  outcome: z.literal('claimed'),
  trace_id: z.string().uuid(),
  batch: z.object({
    id: z.string().uuid(),
    claim_token: z.string().uuid(),
    conversation_id: z.string().uuid(),
    contact_id: z.string().uuid(),
    lease_until: z.string(),
    hard_deadline_at: z.string(),
    message_count: z.number().int(),
    stolen: z.boolean(),
  }),
  turn_id: z.string().uuid(),
  policy: PolicySchema,
  contact: ContactContextSchema.extend({ opted_in_at: z.string() }),
  // Qué falta del intake de cuatro campos.
  contact_intake_missing: z
    .array(z.enum(['nombre', 'apellido', 'correo', 'telefono']))
    .default([]),
  contact_intake: z.object({
    nombre: z.string().nullable(),
    apellido: z.string().nullable(),
    correo: z.string().nullable(),
    telefono: z.string().nullable(),
  }).strict().optional(),
  zelle_payment_enabled: z.boolean().optional(),
  call_intake_readiness: z.object({
    status: z.enum(['ready', 'needs_input', 'unknown']),
    requirements: z.array(z.object({
      field: z.enum(['nombre', 'apellido', 'correo', 'telefono']),
      reason: z.enum(['missing', 'written_whatsapp_confirmation_required']),
    }).strict()),
    payment_requirements: z.array(z.object({
      field: z.enum(['nombre', 'apellido', 'correo', 'telefono']),
      reason: z.enum(['missing', 'written_whatsapp_email_required', 'reconfirmation_required']),
    }).strict()).optional(),
  }).strict().optional(),
  contact_profile: ContactProfileContextV1Schema.nullable().optional(),
  support_hold: SupportHoldContextV1Schema.nullable().optional(),
  payment_verification: z.object({
    unpaid_link_for_call: z.literal(true).optional(),
    status: z.enum([
      'reserved', 'creating_checkout', 'creation_ambiguous', 'pending',
      'paid', 'failed', 'expired', 'refunded',
    ]),
    offering_code: z.string().min(1),
    plan_code: z.enum(['monthly_12', 'monthly_6', 'one_time']).nullable(),
    paid_at: z.string().nullable(),
    fulfillment: z.object({
      enrollment_status: z.enum(['active', 'already_enrolled']),
      access_message_status: z.enum([
        'pending', 'dispatched', 'processing', 'sent', 'ambiguous',
        'dead_letter', 'cancelled',
      ]).nullable(),
      access_sent_at: z.string().nullable(),
    }).strict().nullable().optional(),
  }).strict().nullable().optional(),
  open_purchases: z.array(OpenPurchaseV1Schema).max(3).optional(),
  negotiation_facts: RecordedNegotiationFactsV1Schema.nullable().optional(),
  sales_profile: SalesProfileMemoriesV1Schema.nullable().optional(),
  /** Top-level and additive: what a payment-link action still lacks (owner 2026-11-18). Never nest in strict objects. */
  action_requirements: z.array(ActionRequirementV1Schema).optional(),
  continuity: z.object({ prior_already_said: z.array(z.string().max(200)).max(5) }).strict().optional(),
  sale_continuity: z.object({
    status: z.enum(['none', 'single', 'ambiguous']),
    candidate_offering_codes: z.array(z.string()).max(10).optional(),
  }).strict().optional(),
  catalog_fichas: z.array(ClaimFichaV1Schema).max(9).optional(),
  chat_followup: ChatFollowupCapabilitySchema.optional(),
  course_programs: z.object({
    available_offering_codes: z.array(z.string().min(1).max(160)).max(60),
    sent_offering_codes: z.array(z.string().min(1).max(160)).max(60),
    materials: z.array(z.object({
      offering_code: z.string().min(1).max(160), has_program_pdf: z.boolean(), has_ficha_pdf: z.boolean(), has_image: z.boolean(),
    }).strict()).max(60).optional(),
  }).strict().optional(),
  course_bonus_capability: z.object({
    ladder: IncomingClaimCourseBonusLadderV1Schema.optional(),
    enabled: z.boolean().optional(),
    may_offer_bonus: z.boolean().optional(),
      may_reopen_negotiation: z.boolean().optional(),
    promotion_cycle_id: z.string().uuid().nullable().optional(),
    offer_version: z.number().int().min(0).optional(),
    accepted_at: z.string().nullable().optional(),
    paid_snapshot: z.literal(true).optional(),
    package_status: z.enum(['pending_review','offered','accepted','cancelled','expired','attached']).nullable().optional(),
    delivered_bonus_offerings: z.array(z.object({code:z.string().trim().min(1),display_name:z.string().trim().min(1).max(240),position:z.number().int().min(1).max(3)}).strict()).max(3).optional(),
    // Compat with a pre-model-owned backend during the bot/backend rollout: the retired probes are accepted here and dropped when the context is built.
    sales_flow: z.object({retention_used:z.boolean(),promo_expires_at:z.string().nullable(),
      price_probe:z.unknown().optional(),gift_request_pending_probe:z.unknown().optional()}).strict().optional(),
    bonus_candidates: z.array(z.object({code:z.string().trim().min(1),display_name:z.string().trim().min(1).max(240)}).strict()).max(60).optional(),
    rule_bonus: z.object({paid_offering_code:z.string().trim().min(1),paid_display_name:z.string().trim().min(1).max(240),bonus_offering_code:z.string().trim().min(1),display_name:z.string().trim().min(1).max(240),position:z.number().int().min(1).max(3),source:z.literal('customer_request').optional(),replaces_offering_code:z.string().trim().min(1).optional(),replaces_display_name:z.string().trim().min(1).max(240).optional()}).strict().nullable().optional(),
    max_bonus_courses: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    status: z.enum([
      'unavailable', 'needs_interest', 'not_eligible', 'checkin_available',
      'review_available', 'review_pending', 'offer_available', 'accepted',
    ]),
    may_schedule_checkin: z.boolean(),
    may_request_review: z.boolean(),
    may_accept_offer: z.boolean(),
    may_send_promoted_payment: z.boolean(),
    promotion_code: z.string().min(1).max(160).nullable(),
    bonus_selection_mode: z.enum(['configured', 'any_active_course']).optional(),
    interest_offering_code: z.string().min(1).max(160).nullable().optional(),
    bonus_offerings: z.array(z.object({
      offered_at: z.string().optional(),
      code: z.string().min(1).max(160),
      display_name: z.string().min(1).max(240),
      position: z.number().int().min(1).max(3),
    }).strict()).max(3),
  }).strict().nullable().optional(),
  context: z.object({
    batch_messages: z.array(BatchMessageSchema),
    recent_turns: z.array(RecentTurnSchema),
    // Added independently from the legacy physical history so an older
    // backend remains compatible during rollout.
    logical_recent_turns: z.array(RecentTurnSchema).optional(),
    prior_lead_replies: z.number().int().min(0).max(3).optional(),
    /** Real (non-fallback) agent replies already delivered in this conversation, capped at 3. */
    prior_agent_replies: z.number().int().min(0).max(3).optional(),
    silence_offer_reserved: z.boolean().optional(),
    summary: z.object({
      text: z.string().nullable().default(null),
      version: z.number().int(),
      updated_at: z.string().nullable().default(null),
    }),
    selected_memories: z.array(SelectedMemorySchema),
    long_term_memory_available: z.boolean(),
    knowledge_base: z.array(KnowledgeItemSchema),
    knowledge_base_available: z.boolean(),
    knowledge_base_dropped: z.number().int().default(0),
    injection_suspected_count: z.number().int().default(0),
  }),
  sales_context: SalesContextSchema,
  features: z.object({
    agent_loop_v3_mode: z.enum(['off', 'shadow', 'authoritative']).default('off'),
    conversation_pipeline_v1_enabled: z.boolean().default(false),
    agent_a_brain_v1_enabled: z.boolean().optional(),
    agent_a_brain_v1_shadow: z.boolean().optional(),
    agent_a_context_scoping: z.boolean().optional(),
    agent_a_repair_enabled: z.boolean().optional(),
    agent_a_state_assertions: z.boolean().optional(),
    agent_a_single_route: z.boolean().optional(),
  }).strict().optional(),
  conversation_state_v1: z.object({
    selected_offering_code: z.string().min(1).nullable(),
    selected_payment_plan: z.enum(['monthly_12', 'monthly_6', 'one_time']).nullable(),
    stage: z.enum([
      'exploring', 'qualified', 'course_selected', 'plan_selected',
      'payment_link_sent', 'handoff', 'closed',
    ]),
    call_preference: z.enum(['unknown', 'call', 'chat', 'declined']),
    call_offer_status: z.enum(['not_offered', 'offered', 'accepted', 'declined']),
    call_offer_count: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    awaiting_reply: z.enum([
      'none', 'area_choice', 'course_choice', 'call_or_chat',
      'payment_plan', 'payment_confirmation', 'contact_details',
    ]),
    payment_link_request: z.object({
      status: z.enum(['pending', 'withdrawn', 'consumed']),
      offering_code: z.string().min(1),
      payment_plan: z.enum(['monthly_12', 'monthly_6', 'one_time']),
      requested_by_turn_id: z.string().uuid().nullable(),
      resolved_by_decision_id: z.string().uuid().nullable(),
    }).strict().nullable().optional(),
    payment_reported: z.boolean().optional(),
    version: z.number().int().nonnegative(),
  }).strict().nullable().optional(),
  catalog_resolution: CatalogResolutionSchema.default({
    kind: 'unavailable',
    reason: 'snapshot_missing',
  }),
  catalog_index: CatalogIndexSchema,
  deterministic_route: z.enum([
    'greeting',
    'call_direct_request',
    'call_accepted_offer',
    'call_phone_required',
    'call_already_active',
    'call_acceptance_clarification',
  ]).nullable().default(null),
  diagnostics: z.object({
    timings: z.object({
      claim_total_ms: z.number().nonnegative(),
      core_db_ms: z.number().nonnegative(),
      shared_embedding_ms: z.number().nonnegative(),
      memory_search_ms: z.number().nonnegative(),
      knowledge_search_ms: z.number().nonnegative(),
      business_snapshot_ms: z.number().nonnegative(),
    }).passthrough(),
    counters: z.object({
      embedding_calls: z.number().int().nonnegative(),
      memory_search_calls: z.number().int().nonnegative(),
      knowledge_search_calls: z.number().int().nonnegative(),
      business_snapshot_calls: z.number().int().nonnegative(),
      catalog_calls: z.number().int().nonnegative(),
    }).passthrough(),
  }).passthrough().default({
    timings: {
      claim_total_ms: 0,
      core_db_ms: 0,
      shared_embedding_ms: 0,
      memory_search_ms: 0,
      knowledge_search_ms: 0,
      business_snapshot_ms: 0,
    },
    counters: {
      embedding_calls: 0,
      memory_search_calls: 0,
      knowledge_search_calls: 0,
      business_snapshot_calls: 0,
      catalog_calls: 0,
    },
  }),
  business_context: BusinessContextSchema.nullable().default(null),
  business_context_available: z.boolean().default(false),
  existing_result: ExistingResultSchema,
})

export const UnclaimedTurnSchema = z.object({
  outcome: z.enum(['waiting', 'absorbed', 'completed', 'abandoned', 'not_found']),
  trace_id: z.string().uuid(),
  batch_id: z.string().uuid(),
  retry_after_ms: z.number().int().nonnegative(),
})

export const ClaimResponseSchema = z.union([ClaimedTurnSchema, UnclaimedTurnSchema])

export type ClaimedTurn = z.infer<typeof ClaimedTurnSchema>
export type ClaimResponse = z.infer<typeof ClaimResponseSchema>

export const ClaimBatchInputSchema = z.object({
  batch_id: z.string().uuid(),
  trace_id: z.string().uuid(),
  claimed_by: z.string().min(1).max(128),
})

/**
 * Read-only projection of the catalog. There is no write counterpart anywhere
 * in this agent: prices are read, never proposed.
 *
 * `prices_assertable: false` is the signal that the agent must decline to
 * quote. An empty or unavailable catalog has to produce a refusal, not an
 * improvisation.
 */
export const CatalogItemSchema = z.object({
  sku: z.string(),
  name: z.string(),
  description: z.string().nullable().default(null),
  offering_type: z.enum(['service', 'course', 'product', 'subscription']),
  modality: z.string().nullable().default(null),
  billing_interval: z.string().nullable().default(null),
  /**
   * Canonical price columns, verbatim. `null` means the backend refused to
   * provide an amount (quote/free): there is no field an invented price
   * could ride in, and `price_assertable` says so explicitly.
   */
  price: z.object({ amount: z.string(), currency: z.string() }).nullable().default(null),
  price_type: z.enum(['fixed', 'quote', 'free']),
  price_assertable: z.boolean(),
})

export const CatalogResponseSchema = z.object({
  items: z.array(CatalogItemSchema),
  count: z.number().int(),
  dropped: z.number().int().default(0),
  stale_promotions_dropped: z.number().int().default(0),
  injection_suspected_count: z.number().int().default(0),
  as_of: z.string(),
  prices_assertable: z.boolean(),
})

export type CatalogResponse = z.infer<typeof CatalogResponseSchema>

const AuthorizedHttpUrlSchema = z.string().min(1).refine((value) => {
  if (/\s/u.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}, 'AUTHORIZED_EGRESS_URL_MUST_BE_HTTP')

export const ProtectedFactRefSchema = z.object({
  kind: z.enum(['price', 'duration', 'modality', 'certification', 'offering', 'promise']),
  value: z.string().trim().min(1),
}).strict()

/** Exact wire mirror of the backend-owned v1 egress capability. */
export const AuthorizedEgressSchema = z.object({
  schema_version: z.literal(1),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/u),
  authorized_urls: z.array(AuthorizedHttpUrlSchema),
  protected_facts: z.array(ProtectedFactRefSchema),
}).strict()

export type AuthorizedEgress = z.infer<typeof AuthorizedEgressSchema>

export const TurnDiagnosticsV1Schema = z.object({
  schema_version: z.literal(1),
  generation_attempts: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  failure_stage: z.enum([
    'none',
    'provider_generation',
    'proposal_validation',
    'action_authorization',
    'backend_commit',
  ]),
  failure_codes: z.array(
    z.string().trim().min(1).max(128).regex(/^[A-Z0-9_:.-]+$/iu),
  ).max(8),
  action_status: z.enum(['none', 'authorized', 'needs_input', 'rejected']),
}).strict()

export type TurnDiagnosticsV1 = z.infer<typeof TurnDiagnosticsV1Schema>

export const CommitDecisionInputSchema = z.object({
  turn_id: z.string().uuid(),
  trace_id: z.string().uuid(),
  // Claim-time canonical identity (`sales_context.offering_code`) for the
  // course this turn talks about. Only a lookup hint: the backend re-resolves
  // it in its own live workspace snapshot before authorizing a single fact,
  // so a stale or wrong code fails closed instead of authorizing anything.
  authorized_offering_code: z.string().min(1).max(128).nullable().default(null),
  authorized_payment_plan: z.enum(['monthly_12', 'monthly_6', 'one_time']).nullable().default(null),
  conversation_pipeline_v1: ConversationPipelineCommitV1Schema.nullable().default(null),
  agent_turn_v2: AgentATurnCommitV2Schema.nullable().default(null),
  supports_multi_outbound: z.boolean().default(false),
  supports_send_fencing: z.boolean().default(false),
  supports_turn_supersession: z.boolean().default(false),
  turn_diagnostics: TurnDiagnosticsV1Schema.nullable().default(null),
  decision: DecisionSchema,
  model: z.object({
    provider: z.enum(['botpress', 'google-ai-direct', 'groq-direct', 'openai-direct', 'deepseek-direct']),
    model: z.string().min(1),
    prompt_version: z.string().min(1),
  }),
})

const CommittedOutboundSchema = z.object({
  id: z.string().uuid(),
  content: z.string().min(1).max(4096),
  status: z.enum(['pending', 'submitted_to_botpress', 'failed']),
  delivery_attempt: z.number().int().min(1),
  authorized_egress: AuthorizedEgressSchema,
})

export const CommitDecisionResponseSchema = z.object({
  status: z.enum(['committed', 'duplicate', 'rejected']),
  replayed: z.boolean(),
  trace_id: z.string().uuid(),
  turn_id: z.string().uuid(),
  decision_id: z.string().uuid(),
  next_state: z.enum(['completed', 'waiting_user']),
  outbound: CommittedOutboundSchema
    .nullable()
    .default(null),
  outbounds: z.array(CommittedOutboundSchema.extend({
    // Up to two authored text bubbles with the course image and the official-programme PDF (0-4).
    part_index: z.number().int().min(0).max(4),
    part_count: z.number().int().min(1).max(5),
    document: z.object({
      kind: z.literal('course_program'),
      media: z.enum(['file', 'image']),
      offering_code: z.string().min(1).max(160),
      file_url: z.string().url().refine(value => new URL(value).protocol === 'https:'),
      filename: z.string().min(1).max(200),
      title: z.string().min(1).max(200),
    }).strict().optional(),
  })).max(5).default([]),
  // Presente exactamente cuando la decisión reservó una llamada. En replay
  // trae el mismo call_id de la primera reserva; el workflow despacha por
  // call_id y nunca conoce el teléfono.
  call_request: z
    .object({
      call_id: z.string().uuid(),
      status: z.literal('requested'),
    })
    .nullable()
    .default(null),
  commercial_followups: z.array(z.object({
    id: z.string().uuid(),
    kind: z.enum(['price_objection_checkin', 'promotion_review']),
    due_at: z.string().datetime(),
  }).strict()).max(1).default([]),
  conversation_effects: z.object({
    technical_fallback_reason: z.enum([
      'EGRESS_UNAUTHORIZED_PROTECTED_FACT_SUPPRESSED',
      'EGRESS_PARTIAL_VETO_TRANSITION_REFUSED',
    ]),
    human_review_requested: z.boolean(),
    partial_veto_refused_authority: z
      .enum(['agent_turn_v2', 'conversation_pipeline_v1'])
      .optional(),
  }).strict().optional(),
  // Passthrough only, from commit-claimed-decision.ts's best-effort batch
  // close (spec §8). Optional: an older backend, or a commit with no claimed
  // batch to close (batch_id/claim_token absent), simply omits it. Never
  // gates anything on the Botpress side — it exists so the workflow can log
  // whether the batch actually reached `completed`.
  batch_completion: z
    .enum(['completed', 'duplicate', 'stale_claim', 'not_found', 'skipped', 'error'])
    .optional(),
})

export type CommitDecisionResponse = z.infer<typeof CommitDecisionResponseSchema>

export const DeliveryStatusSchema = z.enum(['submitted_to_botpress', 'delivered', 'failed'])

export const DeliveryReportInputSchema = z.object({
  outbound_id: z.string().uuid(),
  trace_id: z.string().uuid(),
  status: DeliveryStatusSchema,
  delivered_at: z.string().datetime().nullable().optional(),
  botpress_message_id: z.string().min(1).max(512).nullable().default(null),
  replayed: z.boolean().default(false),
  error_code: z.string().min(1).max(128).nullable().default(null),
  delivery_attempt: z.number().int().min(1).nullable().default(null),
})

export const DeliveryReportResponseSchema = z.object({
  // `stale_ignored`: el reporte llegó de un intento que ya no corre. Queda
  // como evidencia pero no mueve la entrega.
  status: z.enum(['recorded', 'duplicate', 'stale_ignored']),
  replayed: z.boolean(),
  outbound_id: z.string().uuid(),
  delivery_status: DeliveryStatusSchema,
})

// Botpress serializes every Workflow input through JSON Schema while loading
// the project. Zod transforms such as `.trim()` are valid domain validation,
// but ADK 2.0.5 cannot represent them and silently omits the whole workflow.
// Keep this durable, internal transport envelope transform-free; the domain
// rejection schema remains the canonical parser at its business boundaries.
const WorkflowTurnRejectionV1Schema = z.object({
  schema_version: z.literal(1),
  rejection_id: z.string().uuid(),
  attempt: z.literal(1),
  rejections: z.array(z.object({
    code: TurnRejectionCodeSchema,
    subject: z.string().min(1).max(160)
      .regex(/^[a-z0-9_:.-]+$/iu, 'TURN_REJECTION_SUBJECT_NOT_STRUCTURED'),
  }).strict()).min(1),
  authorized_alternatives: z.object({
    fact_ids: z.array(z.string().min(1)).default([]),
    actions: z.array(z.string().min(1)).default([]),
    missing_information: z.array(z.string().min(1)).default([]),
  }).strict(),
}).strict()

export const WorkflowInputSchema = InboundEnvelopeSchema.extend({
  botpress_conversation_id: z.string().min(1).max(512),
  botpress_user_id: z.string().min(1).max(512),
  // Ephemeral transport capability. It is consumed before ingest and is not
  // part of InboundEnvelopeSchema, so signed media URLs never reach Supabase.
  transport_media_url: z.string().url().max(2048).optional(),
  preingested: IngestResponseSchema.nullable().default(null),
  // Internal durable evidence; transport normalizers never accept it from a customer.
  recovery_feedback: z.object({
    batch_id: z.string().uuid(), conversation_id: z.string().uuid(), turn_id: z.string().uuid(),
    selected_offering_code: z.string().min(1).nullable(), rejection: WorkflowTurnRejectionV1Schema,
  }).strict().optional(),
})

export const ProcessingStateSchema = z.enum([
  'received',
  'processing',
  // El lote lo reclamó otro workflow: este se detiene sin llamar al modelo.
  'absorbed',
  'abandoned',
  'decision_committed',
  'waiting_user',
  'blocked',
  'retry_pending',
  'paused_error',
  'completed',
])

export const WorkflowResultSchema = z.object({
  status: ProcessingStateSchema,
  trace_id: z.string().uuid(),
  turn_id: z.string().uuid().nullable(),
  decision_id: z.string().uuid().nullable(),
  outbound_id: z.string().uuid().nullable(),
  delivery_status: DeliveryStatusSchema.nullable(),
  error_code: z.string().nullable(),
})

export type WorkflowResult = z.infer<typeof WorkflowResultSchema>
