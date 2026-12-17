import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimBatch,
  DEFAULT_CONTEXT_LIMITS,
  type ClaimBatchDependencies,
} from '@/features/orchestration/application/claim-batch';
import type { OrchestrationStore } from '@/features/orchestration/ports/orchestration-store';
import type { BusinessContextView } from '@/features/orchestration/domain/business-context';
import { generateQueryEmbedding } from '@/lib/embeddings/gemini';
import { buildAgentAContextV1 } from '../../../botpress-agent/src/lib/conversation/agent-a-context';
import type { ClaimedTurn as BotpressClaimedTurn } from '../../../botpress-agent/src/schemas/contracts';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the model receives in a direct WhatsApp turn: claimBatch (the same use
 * case the direct runner calls) feeds buildAgentAContextV1 (the same builder
 * run-agent-a-turn calls). The assertions are on that model-facing context,
 * not on database rows. The embedding adapter under test is the real Gemini
 * adapter with a simulated `fetch`, so the error classes are the real ones.
 */

const WIRE = {
  trace_id: '00000000-0000-4000-8000-000000000001',
  turn_id: '00000000-0000-4000-8000-000000000002',
  batch: {
    id: '00000000-0000-4000-8000-000000000003',
    claim_token: '00000000-0000-4000-8000-000000000004',
    conversation_id: '00000000-0000-4000-8000-000000000005',
    contact_id: '00000000-0000-4000-8000-000000000006',
  },
};

function offering(code: string, name: string) {
  return {
    code, display_name: name, aliases: [], academy: 'Marketing', offering_type: 'course', description: null,
    value_proposition: null, price_type: 'fixed', price: { amount: '360.00', currency: 'USD' }, price_assertable: true,
    billing_interval: null, modality: null, schedules: [], certification: null, hours_per_month: null, classes: null,
    modules: null, includes: [], syllabus_published: null, language: null, min_age: null,
    policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
  } as BusinessContextView['offerings'][number];
}

const business: BusinessContextView = {
  as_of: '2026-12-17T12:00:00.000Z', prices_assertable: false,
  workspace: { slug: 'studyx', display_name: 'StudyX', environment: 'production', default_locale: 'es-AR',
    timezone: 'America/Argentina/Buenos_Aires', payment_options: [] },
  offerings: [offering('marketing_digital', 'Marketing Digital')],
  qualification_fields: [], injection_suspected_count: 0, offerings_truncated: 0,
};

const memory = { memory_id: 'mem-1', type: 'study_goal', key: 'objetivo', value: 'quiere vender por Instagram',
  source_quote: 'quiero vender por instagram', similarity: 0.91, recorded_at: '2026-12-10T00:00:00.000Z' };

const persistedState = {
  workspace_id: 'ws', conversation_id: 'conversation-1', contact_id: 'contact-1',
  selected_offering_code: 'marketing_digital', selected_payment_plan: 'monthly_12', stage: 'plan_selected' as const,
  call_preference: 'unknown' as const, call_offer_status: 'not_offered' as const, call_offer_count: 0 as const,
  awaiting_reply: 'none' as const, payment_reported_at: null, human_review_requested_at: null,
  consecutive_technical_fallbacks: 0, source_turn_id: 'turn-0', version: 7,
  created_at: '2026-12-17T10:00:00.000Z', updated_at: '2026-12-17T10:05:00.000Z',
};

const salesProfile = {
  objective: [{ key: 'objetivo', value: 'vender por Instagram', source_quote: 'quiero vender por instagram' }],
  experience: [], tentative_interest: [], objections: [], constraints: [], preferences: [], timeline: [],
  contact_preference: [],
};

const HISTORY_TURNS = Array.from({ length: 6 }, (_, index) => ({
  direction: index % 2 === 0 ? 'inbound' as const : 'outbound' as const,
  content: index % 2 === 0 ? `consulta ${index}` : `respuesta ${index}`,
  created_at: `2026-12-17T11:5${index}:00.000Z`,
}));

function buildDeps(overrides: {
  now: string;
  recentTurns?: typeof HISTORY_TURNS;
  embed: (query: string) => Promise<readonly number[]>;
  memorySearch?: ReturnType<typeof vi.fn>;
}): ClaimBatchDependencies {
  const messages = [{ id: 'm1', conversation_seq: 9, content: 'sigo con el plan de 12 cuotas',
    created_at: overrides.now, message_type: 'text' }];
  const facts = {
    contact: { id: 'contact-1', status: 'prospecto', name: 'Ana', lifecycle_status: 'active', deleted_at: null,
      consent_status: 'granted', opted_in_at: '2026-12-01T00:00:00.000Z', pending_turns: 1 },
    summary: { text: null, version: 0, updated_at: null }, // summaries are not active in the pilot
    recent_turns: overrides.recentTurns ?? HISTORY_TURNS,
    representative_turn_id: 'turn-1', unsupported_message: false, existing_decision: null,
  };
  const store = {
    claimBatch: vi.fn().mockResolvedValue({ outcome: 'claimed', batch_id: 'batch-1', claim_token: 'token-1',
      conversation_id: 'conversation-1', contact_id: 'contact-1', due_at: overrides.now, hard_deadline_at: overrides.now,
      lease_until: '2027-01-01T00:00:00.000Z', retry_after_ms: 0, message_count: 1, stolen: false }),
    loadClaimedBatchContext: vi.fn().mockResolvedValue({ facts, batch_messages: messages,
      call_facts: { open_offer: null, open_retry_prompt: null, active_call: null, last_call_result: null, last_decline_at: null },
      prior_lead_replies: 3, prior_agent_replies: 3 }),
  } as unknown as OrchestrationStore;
  return {
    store,
    embedding: { embed: overrides.embed },
    memory: { search: overrides.memorySearch ?? vi.fn().mockResolvedValue([memory]) },
    knowledge: { search: vi.fn().mockResolvedValue([]) },
    limits: DEFAULT_CONTEXT_LIMITS,
    now: () => overrides.now,
    agentABrainEnabled: true,
    conversationPipelineEnabled: true,
    business: { load: vi.fn().mockResolvedValue(business) },
    conversationState: { load: vi.fn().mockResolvedValue(persistedState) },
    salesProfile: vi.fn().mockResolvedValue(salesProfile),
    contactIntake: async () => ({ nombre: 'Ana', apellido: null, correo: 'ana@example.com', telefono: null }),
    paymentVerification: async () => null,
  } as ClaimBatchDependencies;
}

async function modelContext(deps: ClaimBatchDependencies) {
  const claimed = await claimBatch({ batch_id: 'batch-1', claimed_by: 'direct', trace_id: 'trace-1' }, deps);
  if (claimed.outcome !== 'claimed') throw new Error('expected claim');
  const wire = {
    ...claimed, ...WIRE,
    contact: { ...claimed.contact, id: WIRE.batch.contact_id },
    context: { ...claimed.context, batch_messages: claimed.context.batch_messages.map((message, index) => ({
      ...message, id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}` })) },
  } as unknown as BotpressClaimedTurn;
  const context = buildAgentAContextV1(wire, 'Emma');
  if (!context) throw new Error('expected model context');
  return { claimed, context };
}

function stubFetch(mode: 'http500' | 'timeout') {
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
    if (mode === 'http500') return Promise.resolve(new Response('upstream', { status: 500 }));
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }));
}

describe('model context of a direct WhatsApp turn', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  const NOW = '2026-12-17T12:00:00.000Z';

  it('maps every stage: recent history, intake profile, course and plan, similarity memories, no summary', async () => {
    const { context } = await modelContext(buildDeps({ now: NOW, embed: async () => [0.1, 0.2] }));
    expect(context.turn.recent_turns.map((turn) => turn.content)).toEqual(HISTORY_TURNS.map((turn) => turn.content));
    expect(context.customer.display_name).toBe('Ana');
    expect(context.customer.contact_intake).toMatchObject({ nombre: 'Ana', correo: 'ana@example.com' });
    expect(context.commercial_state.selected_offering_code).toBe('marketing_digital');
    expect(context.commercial_state.selected_payment_plan).toBe('monthly_12');
    expect(context.customer.memories.map((item) => item.key)).toEqual(['objetivo']);
    expect(context.commercial_state.sales_profile?.objective[0]?.value).toBe('vender por Instagram');
    expect(context.customer.conversation_summary).toBeNull();
  });

  const failures: Array<[string, () => (query: string) => Promise<readonly number[]>, string]> = [
    ['missing key (GEMINI_EMBED_API_KEY_MISSING, terminal_configuration)', () => {
      vi.stubEnv('GEMINI_API_KEY', '');
      return (query) => generateQueryEmbedding(query);
    }, 'GEMINI_EMBED_API_KEY_MISSING'],
    ['HTTP 5xx', () => {
      vi.stubEnv('GEMINI_API_KEY', 'test-key'); stubFetch('http500');
      return (query) => generateQueryEmbedding(query);
    }, 'GEMINI_EMBED_HTTP_500'],
    ['timeout', () => {
      vi.stubEnv('GEMINI_API_KEY', 'test-key'); stubFetch('timeout');
      return (query) => generateQueryEmbedding(query);
    }, 'GEMINI_EMBED_TIMEOUT'],
  ];

  it.each(failures)('keeps the conversation answerable and the structured memory flowing on %s', async (_name, makeEmbed, code) => {
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const searched = vi.fn().mockResolvedValue([memory]);
    const deps = { ...buildDeps({ now: NOW, embed: makeEmbed(), memorySearch: searched }),
      log: (event: string, fields: Record<string, unknown>) => { logs.push({ event, fields }); } };
    const pending = modelContext(deps);
    await vi.advanceTimersByTimeAsync(16_000);
    const { claimed, context } = await pending;

    expect(claimed.context.long_term_memory_available).toBe(false);
    expect(searched).not.toHaveBeenCalled();
    expect(logs.find((entry) => entry.event === 'orchestration.claim.embedding_unavailable')?.fields.error)
      .toContain(code);
    // The decisions already taken are persisted state, not vector recall.
    expect(context.commercial_state.selected_offering_code).toBe('marketing_digital');
    expect(context.commercial_state.selected_payment_plan).toBe('monthly_12');
    expect(context.commercial_state.sales_profile?.objective[0]?.value).toBe('vender por Instagram');
    expect(context.customer.contact_intake).toMatchObject({ nombre: 'Ana', correo: 'ana@example.com' });
    expect(context.turn.recent_turns).toHaveLength(HISTORY_TURNS.length);
    expect(context.turn.batch_messages.map((message) => message.text)).toEqual(['sigo con el plan de 12 cuotas']);
    expect(context.customer.memories).toEqual([]);
  });

  it('after a session pause keeps course, plan, profile and intake without growing the history', async () => {
    const quiet = await modelContext(buildDeps({ now: NOW, embed: async () => [0.1] }));
    // Five hours later the idle session drops the old turns from the window.
    const later = '2026-12-17T17:00:00.000Z';
    const { context } = await modelContext(buildDeps({ now: later, embed: async () => [0.1] }));
    expect(context.turn.recent_turns.length).toBeLessThanOrEqual(quiet.context.turn.recent_turns.length);
    expect(context.turn.recent_turns).toEqual([]);
    expect(context.commercial_state.selected_offering_code).toBe('marketing_digital');
    expect(context.commercial_state.selected_payment_plan).toBe('monthly_12');
    expect(context.commercial_state.sales_profile?.objective[0]?.value).toBe('vender por Instagram');
    expect(context.customer.contact_intake).toMatchObject({ nombre: 'Ana', correo: 'ana@example.com' });
    expect(context.customer.memories.map((item) => item.key)).toEqual(['objetivo']);
  });

  it('past the 24h state window the model still gets profile, intake and memories (course/plan reset is the documented planner rule)', async () => {
    const { context } = await modelContext(buildDeps({ now: '2026-12-19T12:00:00.000Z', embed: async () => [0.1] }));
    expect(context.turn.recent_turns).toEqual([]);
    expect(context.commercial_state.sales_profile?.objective[0]?.value).toBe('vender por Instagram');
    expect(context.customer.contact_intake).toMatchObject({ nombre: 'Ana', correo: 'ana@example.com' });
    expect(context.customer.memories.map((item) => item.key)).toEqual(['objetivo']);
    // effectiveConversationStateV1 resets conversational state after CONVERSATION_STATE_MAX_IDLE_MS (24h).
    expect(context.commercial_state.selected_offering_code).toBeNull();
  });

  it('keeps the conversation summary disabled and unreachable from the request path', () => {
    expect(readFileSync(join(process.cwd(), 'src/lib/services/summary.service.ts'), 'utf8'))
      .toMatch(/SUMMARY_MODE: [^=]+= 'disabled_pending_durable_queue'/u);
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs)$/u.test(entry) && !path.endsWith('summary.service.ts')
          && /summary\.service/u.test(readFileSync(path, 'utf8'))) importers.push(path);
      }
    };
    walk(join(process.cwd(), 'src'));
    expect(importers).toEqual([]);
  });
});
