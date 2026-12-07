import { z, defineConfig } from "@botpress/runtime";
import {
  DEFAULT_DEVELOPMENT_EMULATOR_PHONE_E164,
  E164_PATTERN,
} from "./src/channels/shared/emulator-envelope";
import { AGENT_A_DEEPSEEK_MODEL } from "./src/config/agent-a-model";

export default defineConfig({
  name: "STUDYX",
  description:
    "StudyX sales conversation adapter. Next.js and Supabase remain the source of truth.",

  configuration: {
    schema: z.object({
      apiBaseUrl: z.string().min(1).default("http://localhost:3000"),
      orchestratorKeyId: z.string().min(1).default("botpress-dev"),
      requestTimeoutMs: z.number().int().min(1000).max(30000).default(8000),
      retryBaseDelayMs: z.number().int().min(10).max(5000).default(250),
      retryMaxDelayMs: z.number().int().min(100).max(10000).default(2000),
      emulatorPhoneE164: z
        .string()
        .regex(E164_PATTERN, "emulatorPhoneE164 must be a strict E.164 identity")
        .default(DEFAULT_DEVELOPMENT_EMULATOR_PHONE_E164),
      automationEnabled: z.boolean().default(false),
      whatsappPublicEnabled: z.boolean().default(false),
      whatsappCanaryEnabled: z.boolean().default(false),
      whatsappAllowedBotPhoneNumberId: z.string().default(''),
      decisionProvider: z.enum(['botpress_managed', 'gemini_direct', 'groq_direct']).default('botpress_managed'),
      geminiDecisionModel: z.string().min(1).default('gemini-3.6-flash'),
      groqDecisionModel: z.string().min(1).default('openai/gpt-oss-120b'),
      agentABrainModel: z.string().min(1).default('openai/gpt-oss-120b'),
      agentABrainDeepSeekModel: z.literal(AGENT_A_DEEPSEEK_MODEL).default(AGENT_A_DEEPSEEK_MODEL),
      agentABrainOpenAIModel: z.string().min(1).default('gpt-5.6-terra'),
      agentABrainOpenAIFallbackModel: z.string().min(1).default('gpt-5.6-luna'),
      // Reversible migration: when enabled the complete Brain proposal goes
      // straight to backend authority and skips the conversational planner.
      agentAPlannerlessV2Enabled: z.boolean().default(false),
      // Model-owned two-pass turn (CommercialTurnPlanV1 then writer), owner
      // decision 2026-11-06. OFF by default since 2026-11-09 (owner: "v202 sin
      // planner"): one model call per normal turn. true restores the planner.
      agentACommercialPlanningEnabled: z.boolean().default(false),
      // Independent emergency brake for the V3 agent loop. The database is
      // the normal rollout control; this bundle flag always wins when true.
      agentAAgentLoopV3KillSwitch: z.boolean().default(false),
      // Identidad estable del asesor. La academia NO se configura acá: sale del
      // snapshot canónico del workspace, que es su fuente de verdad.
      agentAAdvisorName: z.string().default(''),
      audioTranscriptionPrimaryProvider: z.enum(['disabled', 'groq', 'gemini']).default('disabled'),
      audioTranscriptionFallbackProvider: z.enum(['disabled', 'groq', 'gemini']).default('disabled'),
      groqTranscriptionModel: z.literal('whisper-large-v3-turbo').default('whisper-large-v3-turbo'),
      // Kept configurable until StudyX confirms the exact Gemini API model.
      geminiTranscriptionModel: z.string().default(''),
    }),
  },

  secrets: {
    STUDYX_ORCHESTRATOR_KEY: {
      description: "Shared credential presented to the StudyX Next.js API.",
    },
    STUDYX_SIGNING_SECRET: {
      description: "HMAC-SHA256 key used to sign StudyX API requests.",
    },
    GEMINI_API_KEY: {
      optional: true,
      description:
        "Optional Google Gemini API credential used only when Gemini STT is selected.",
    },
    GROQ_API_KEY: {
      optional: true,
      description:
        "Optional Groq credential used by Whisper STT or an explicitly selected legacy decision path.",
    },
    DEEPSEEK_API_KEY: {
      description:
        "DeepSeek API key used by the primary Agent A conversational brain. Provision directly in Botpress; never store it in Git.",
    },
    OPENAI_API_KEY: {
      optional: true,
      description:
        "Retired compatibility secret. Production Agent A never falls back to OpenAI.",
    },
    TELEGRAM_BOT_A_TOKEN: {
      optional: true,
      description:
        "Telegram Bot API token for the sandbox Bot A (Phase 2). Used to download voice notes for transcription.",
    },
    CRON_SECRET: {
      description:
        "Bearer token for /api/cron/flush-projections, used only by flushLeadProjection's opportunistic (best-effort, never blocking) Sheets-outbox flush. Same secret Next.js's cron routes already require — no value here, only the declaration; the value is provisioned per environment.",
    },
    WHATSAPP_CANARY_PHONE_E164S: {
      optional: true,
      description:
        "Optional strict E.164 tester identity for the supervised WhatsApp canary. Required by the runtime only when the canary flag is enabled.",
    },
  },

  events: {
    studyxCommercialFollowup: {
      description: "Durable objection follow-up or authorized course-bonus review.",
      schema: z.object({ followup_id: z.string().uuid() }),
    },
    studyxPostSale: {
      description: "Verified payment/enrollment follow-up, claimed from StudyX backend.",
      schema: z.object({ notification_id: z.string().uuid(), dispatch_token: z.string().uuid().optional() }),
    },
  },

  bot: {
    state: z.object({
      schemaVersion: z.number().int().default(1),
    }),
  },

  user: {
    state: z.object({}),
  },

  conversation: {
    tags: {
      // The ADK runtime persists these on every turn (auto title + lifecycle
      // status). Without the declaration the API rejects them and every turn
      // logs "Failed to persist tags" — declaring them is the fix, not a
      // feature: our own code never reads or writes them.
      title: {
        title: "Conversation title",
        description: "Auto-generated by the Botpress runtime.",
      },
      status: {
        title: "Conversation status",
        description: "Lifecycle status maintained by the Botpress runtime.",
      },
    },
  },

  message: {
    tags: {
      studyxOutboundId: {
        title: "StudyX outbound ID",
        description:
          "Stable outbound identifier committed by StudyX and attached to the Botpress message.",
      },
      studyxTraceId: {
        title: "StudyX trace ID",
        description: "End-to-end correlation ID without customer content.",
      },
      studyxPartIndex: {
        title: "StudyX outbound part index",
        description: "Zero-based position of this message inside one Agent A turn.",
      },
      studyxPartCount: {
        title: "StudyX outbound part count",
        description: "Total physical messages emitted for the same Agent A turn.",
      },
    },
  },

  evals: {
    idleTimeout: 60000,
    judgePassThreshold: 4,
  },
});
