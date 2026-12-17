import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { claimBatch, DEFAULT_CONTEXT_LIMITS, type ClaimBatchDependencies } from '@/features/orchestration/application/claim-batch';
import type { BusinessContextView, CatalogIndexView, PaymentOptionView } from '@/features/orchestration/domain/business-context';
import type { OrchestrationStore } from '@/features/orchestration/ports/orchestration-store';
import { buildAgentAContextV1 } from '../../../botpress-agent/src/lib/conversation/agent-a-context';
import type { ClaimedTurn } from '../../../botpress-agent/src/schemas/contracts';

/**
 * Sequences of the 17/12 pilot incident, driven through the real claim with the real (trimmed) 7602 alias
 * redundancies. Providers are doubles; nothing here calls a model.
 */
const fixture = JSON.parse(readFileSync(path.join(process.cwd(), 'tests/fixtures/catalog-index-redundant-aliases.json'), 'utf8')) as {
  offerings: Array<{ code: string; display_name: string; academy: string | null; aliases: string[] }>;
};
const INDEX: CatalogIndexView = {
  as_of: '2026-12-17T12:00:00.000Z', offerings_total: fixture.offerings.length, injection_suspected_count: 0,
  offerings: fixture.offerings,
};
const PLANS: PaymentOptionView[] = [
  { code: 'monthly_12', label: '12 cuotas', total: { amount: '360.00', currency: 'USD' }, installments: 12, installment_amount: '30.00', payment_link: 'https://pay.test/m12' },
  { code: 'monthly_6', label: '6 cuotas', total: { amount: '360.00', currency: 'USD' }, installments: 6, installment_amount: '60.00', payment_link: 'https://pay.test/m6' },
  { code: 'one_time', label: 'Pago único', total: { amount: '360.00', currency: 'USD' }, installments: 1, installment_amount: '360.00', payment_link: 'https://pay.test/one' },
];

function business(options: PaymentOptionView[]): BusinessContextView {
  const offerings = INDEX.offerings.map((o) => ({
    code: o.code, display_name: o.display_name, aliases: o.aliases, academy: o.academy, offering_type: 'course' as const,
    description: null, value_proposition: null, price_type: 'fixed' as const, price: { amount: '360.00', currency: 'USD' },
    price_assertable: true, billing_interval: null, modality: null, schedules: [], certification: null, hours_per_month: null,
    classes: null, modules: null, includes: [], syllabus_published: null, language: null, min_age: null,
    policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
  }));
  return {
    as_of: INDEX.as_of, prices_assertable: true,
    workspace: { slug: 'studyx', display_name: 'StudyX', environment: 'production', default_locale: 'es-AR',
      timezone: 'America/Argentina/Buenos_Aires', payment_options: options },
    offerings, qualification_fields: [], injection_suspected_count: 0, offerings_truncated: 0,
  } as unknown as BusinessContextView;
}

type Turn = { direction: 'inbound' | 'outbound'; content: string };
interface Persisted { offering: string | null; plan: string | null; stage?: string }

async function runClaim(opts: { batch: string[]; recent?: Turn[]; persisted?: Persisted; plans?: PaymentOptionView[] }) {
  const recent = (opts.recent ?? []).map((turn, at) => ({ ...turn, created_at: `2026-12-17T11:${String(10 + at).padStart(2, '0')}:00.000Z` }));
  const messages = opts.batch.map((content, i) => ({ id: `m${i + 1}`, conversation_seq: i + 1, content,
    created_at: `2026-12-17T12:00:0${i}.000Z`, message_type: 'text' }));
  const facts = {
    contact: { id: 'contact-1', status: 'prospecto', name: 'Ana', lifecycle_status: 'active', deleted_at: null,
      consent_status: 'granted', opted_in_at: '2026-12-01T00:00:00.000Z', pending_turns: 1 },
    summary: { text: 'Consultó por inglés.', version: 1, updated_at: '2026-12-10T00:00:00.000Z' }, recent_turns: recent, representative_turn_id: 'turn-1', unsupported_message: false, existing_decision: null,
  };
  const callFacts = { open_offer: null, open_retry_prompt: null, active_call: null, last_call_result: null, last_decline_at: null };
  const store = {
    openOrJoinBatch: vi.fn(), claimBatch: vi.fn().mockResolvedValue({ outcome: 'claimed', batch_id: 'batch-1',
      claim_token: 'token-1', conversation_id: 'conversation-1', contact_id: 'contact-1', due_at: '2026-12-17T12:00:02.000Z',
      hard_deadline_at: '2026-12-17T12:00:04.000Z', lease_until: '2026-12-17T12:02:00.000Z', retry_after_ms: 0,
      message_count: messages.length, stolen: false }),
    completeBatch: vi.fn(), listBatchMessages: vi.fn().mockResolvedValue(messages),
    loadClaimedTurnFacts: vi.fn().mockResolvedValue(facts), loadClaimedCallFacts: vi.fn().mockResolvedValue(callFacts),
    loadClaimedBatchContext: vi.fn().mockResolvedValue({ facts, batch_messages: messages, call_facts: callFacts,
      prior_lead_replies: 2, prior_agent_replies: 1 }),
    expireStaleClaims: vi.fn(),
  } as unknown as OrchestrationStore;
  const ctx = business(opts.plans ?? PLANS);
  const deps = {
    store, embedding: { embed: vi.fn().mockResolvedValue([0.1]) }, memory: { search: vi.fn().mockResolvedValue([]) },
    knowledge: { search: vi.fn().mockResolvedValue([]) }, limits: DEFAULT_CONTEXT_LIMITS,
    now: () => '2026-12-17T12:00:05.000Z',
    contactIntake: async () => ({ nombre: 'Ana', apellido: 'Perez', correo: 'ana@example.com', telefono: '+5491100000000' }),
    paymentVerification: async () => null,
    conversationPipelineEnabled: true,
    conversationState: { load: vi.fn().mockResolvedValue(opts.persisted ? {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: opts.persisted.offering, selected_payment_plan: opts.persisted.plan,
      stage: opts.persisted.stage ?? (opts.persisted.plan ? 'plan_selected' : 'course_selected'), call_preference: 'chat',
      call_offer_status: 'declined', awaiting_reply: 'none', source_turn_id: 'turn-0', version: 1,
      created_at: '2026-12-17T11:00:00.000Z', updated_at: '2026-12-17T11:01:00.000Z' } : null) },
    business: { load: vi.fn().mockResolvedValue(ctx), loadCompleteIndex: vi.fn().mockResolvedValue(INDEX),
      loadByCode: vi.fn(async (code: string) => ({ ...ctx, offerings: ctx.offerings.filter((o) => o.code === code) })) },
  } as unknown as ClaimBatchDependencies;
  const result = await claimBatch({ batch_id: 'batch-1', claimed_by: 'workflow-1', trace_id: 'trace-1' }, deps);
  if (result.outcome !== 'claimed') throw new Error('expected a claim');
  const link = result.action_requirements?.find((entry) => entry.action === 'send_payment_link');
  return { result, link, selected: result.conversation_state_v1?.selected_offering_code ?? null,
    plan: result.conversation_state_v1?.selected_payment_plan ?? null };
}

const levels = ['ingles_1', 'ingles_2', 'ingles_3', 'ingles_4'];

describe('7602 claim: literal course recognition with the redundant index', () => {
  it.each([
    ['plomeria', 'plomeria'],
    ['ingles 1', 'ingles_1'],
    ['dame info sobre el curso de plomeria', 'plomeria'],
    ['quiero comprar el curso de ingles 1', 'ingles_1'],
  ])('%j resolves to %s', async (text, code) => {
    const { result, selected } = await runClaim({ batch: [text] });
    expect(result.catalog_resolution).toMatchObject({ kind: 'exact', offeringCode: code });
    expect(selected).toBe(code);
  });
});

describe('7602 sequences', () => {
  const incident: Turn[] = [
    { direction: 'inbound', content: 'Ingles' },
    { direction: 'outbound', content: 'Genial, el inglés tiene varios niveles. Desde donde arrancas?' },
    { direction: 'inbound', content: 'de cero' },
    { direction: 'outbound', content: 'Te recomiendo Inglés 1. Me pasas nombre, apellido, correo y teléfono?' },
    { direction: 'inbound', content: 'Ana Perez ana@example.com +5491100000000' },
    { direction: 'outbound', content: 'Confirmas estos datos?' },
    { direction: 'inbound', content: 'si, correctos' },
    { direction: 'outbound', content: 'Perfecto, gracias.' },
  ];

  it('«Inglés» → «de cero» → datos → confirmación → «y el link»: asks only for the level, with options; the recommendation is no selection', async () => {
    const { link, selected, result } = await runClaim({ batch: ['y el link'], recent: incident });
    expect(selected).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
    expect(link?.missing[0]).toBe('course_selection');
    expect(link?.options.course_selection_kind).toBe('levels');
    expect(link?.options.course_selection.map((o) => o.code)).toEqual(levels);
  });

  it('«ingles 1» + «me tenias que pasar el link»: the course is selected and only the plan is requested', async () => {
    const { link, selected } = await runClaim({ batch: ['ingles 1', 'me tenias que pasar el link'], recent: incident });
    expect(selected).toBe('ingles_1');
    expect(link).toMatchObject({ ready: false, missing: ['payment_plan'] });
    expect(link?.options.payment_plan).toEqual(['monthly_12', 'monthly_6', 'one_time']);
  });

  it('plomería: named course, then a neutral «y el link» keeps the course and asks the plan', async () => {
    const first = await runClaim({ batch: ['quiero el curso de plomeria'] });
    expect(first.selected).toBe('plomeria');
    const next = await runClaim({
      batch: ['y el link'],
      recent: [{ direction: 'inbound', content: 'quiero el curso de plomeria' }, { direction: 'outbound', content: 'Dale, te cuento.' }],
      persisted: { offering: 'plomeria', plan: null },
    });
    expect(next.selected).toBe('plomeria');
    expect(next.link).toMatchObject({ ready: false, missing: ['payment_plan'] });
  });

  it('course change never charges the previous course: the plan resets and the new course is the one asked about', async () => {
    const { selected, plan, link } = await runClaim({
      batch: ['mejor quiero el curso de plomeria'],
      persisted: { offering: 'ingles_1', plan: 'one_time' },
    });
    expect(selected).toBe('plomeria');
    expect(plan).toBeNull();
    expect(link).toMatchObject({ ready: false, missing: ['payment_plan'] });
  });

  it('a price question after a durable course choice keeps the course and the plan state', async () => {
    const { selected, plan, link } = await runClaim({
      batch: ['y cuanto sale'], persisted: { offering: 'ingles_1', plan: null },
      recent: [{ direction: 'inbound', content: 'ingles 1' }, { direction: 'outbound', content: 'Dale.' }],
    });
    expect(selected).toBe('ingles_1');
    expect(plan).toBeNull();
    expect(link?.missing).toEqual(['payment_plan']);
  });
});

describe('7602 model context for «y cuanto sale» after choosing a course', () => {
  async function contextFor(plans: PaymentOptionView[]) {
    const { result } = await runClaim({
      batch: ['y cuanto sale'], persisted: { offering: 'ingles_1', plan: null }, plans,
      recent: [{ direction: 'inbound', content: 'ingles 1' }, { direction: 'outbound', content: 'Dale.' }],
    });
    const wire = { ...result, trace_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002',
      batch: { ...result.batch, id: '00000000-0000-4000-8000-000000000003', claim_token: '00000000-0000-4000-8000-000000000004',
        conversation_id: '00000000-0000-4000-8000-000000000005', contact_id: '00000000-0000-4000-8000-000000000006' },
      contact: { ...result.contact, id: '00000000-0000-4000-8000-000000000006' },
      context: { ...result.context, batch_messages: result.context.batch_messages.map((m, i) => ({ ...m, id: `00000000-0000-4000-8000-${String(i + 10).padStart(12, '0')}` })) },
    } as unknown as ClaimedTurn;
    return buildAgentAContextV1(wire, 'Emma')!;
  }

  it('carries the three plans with authorized amounts and may_present_payment_options', async () => {
    const context = await contextFor(PLANS);
    expect(context.catalog.payment_plans.map((p) => p.code)).toEqual(['monthly_12', 'monthly_6', 'one_time']);
    expect(context.capabilities.may_present_payment_options).toBe(true);
    const facts = JSON.stringify(context);
    for (const planCode of ['monthly_12', 'monthly_6', 'one_time']) {
      expect(facts).toContain(`payment:ingles_1:${planCode}:price:v1`);
    }
    expect(facts).toContain('USD 360.00');
  });

  it('without plans nothing is presentable and no plan is listed', async () => {
    const context = await contextFor([]);
    expect(context.catalog.payment_plans).toEqual([]);
    expect(context.capabilities.may_present_payment_options).toBe(false);
  });
});
