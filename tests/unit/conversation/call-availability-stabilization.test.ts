import { describe, expect, it } from 'vitest';
import type { AgentATurnProposalV1 } from '@/features/conversation/domain/agent-a-brain';
import type { ConversationStateV1 } from '@/features/conversation/domain/conversation-pipeline';
import type { ConversationStateStoreV1 } from '@/features/conversation/ports/conversation-state-store';
import type { BusinessContextView, CatalogIndexView } from '@/features/orchestration/domain/business-context';
import { createDefaultConversationStateV1 } from '@/features/conversation/domain/conversation-planner';
import {
  prepareAgentTurnV2,
} from '@/features/conversation/application/prepare-agent-turn-v2';

const ids = {
  workspace: '10000000-0000-4000-8000-000000000001',
  conversation: '10000000-0000-4000-8000-000000000002',
  contact: '10000000-0000-4000-8000-000000000003',
  turn: '10000000-0000-4000-8000-000000000004',
};

const index: CatalogIndexView = {
  as_of: '2026-09-02T16:00:00.000Z',
  offerings_total: 1,
  offerings: [{
    code: 'redes_informaticas', display_name: 'Redes Informáticas', academy: 'Tecnología', aliases: ['redes'],
  }],
  injection_suspected_count: 0,
};

const business = {
  as_of: index.as_of,
  prices_assertable: true,
  workspace: {
    slug: 'studyx', display_name: 'StudyX', environment: 'sandbox', default_locale: 'es-AR',
    timezone: 'America/Argentina/Buenos_Aires',
    payment_options: [{
      code: 'monthly_6', label: '6 cuotas mensuales', total: { amount: '360.00', currency: 'USD' },
      installments: 6, installment_amount: '60.00', payment_link: 'https://buy.stripe.com/test_authorized',
    }],
  },
  offerings: [{
    code: 'redes_informaticas', display_name: 'Redes Informáticas', aliases: ['redes'], academy: 'Tecnología',
    offering_type: 'course', description: 'Formación práctica en redes.', value_proposition: null,
    price_type: 'fixed', price: { amount: '360.00', currency: 'USD' }, price_assertable: true,
    billing_interval: null, modality: 'online', schedules: [], certification: true,
    hours_per_month: 8, classes: 16, modules: 4, includes: [], syllabus_published: true,
    language: 'Spanish', min_age: null,
    policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
  }],
  qualification_fields: [], injection_suspected_count: 0, offerings_truncated: 0,
} satisfies BusinessContextView;

function state(overrides: Partial<ConversationStateV1> = {}): ConversationStateV1 {
  return {
    ...createDefaultConversationStateV1({
      workspace_id: ids.workspace, conversation_id: ids.conversation, contact_id: ids.contact,
    }),
    created_at: index.as_of,
    updated_at: index.as_of,
    ...overrides,
  };
}

function store(current: ConversationStateV1 | null): ConversationStateStoreV1 {
  return {
    async load() { return current; },
    async transition() { throw new Error('prepare must not persist'); },
    async recordTechnicalFallbackV1() { throw new Error('prepare must not persist'); },
  };
}

function proposal(overrides: Partial<AgentATurnProposalV1> = {}): AgentATurnProposalV1 {
  return {
    schema_version: 1,
    move: { schema_version: 1, move: 'unknown', secondary_moves: [], vetoes: [], confidence: 0.96 },
    response: { messages: ['Contame qué querés aprender y te ayudo a encontrar una opción.'] },
    proposed_action: { type: 'none' },
    course_mentions: [],
    used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
    ...overrides,
  };
}

const completeIntake = async () => ({
  nombre: 'Matía', apellido: 'Damonte', correo: 'matia@example.test', telefono: '+5491112345678',
});


describe('current availability checkpoint', () => {
  it.each([{ pending: true, texts: ['Así es'] }, { pending: true, texts: ['Así es','oki'] },
    { pending: false, texts: ['Así es'] }, { pending: false, texts: ['Así es','oki'] }])('binds así es to availability only: %s', async ({ pending, texts }) => {
    const result = await prepareAgentTurnV2({
      turn: { id: ids.turn, workspace_id: ids.workspace, conversation_id: ids.conversation, contact_id: ids.contact },
      workspace_slug: 'studyx', business_context: business, catalog_index: index,
      current_customer_ids: [ids.turn], delivered_availability_checkpoint: true, current_customer_messages: texts, semantic_rejections: 'advisory',
      proposal: proposal({
        move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Seguimos con lo acordado.'] },
        proposed_action: { type: 'request_call_now', reason: 'direct_request', availability: { kind: 'availability_reply', source_message_id: ids.turn, source_quote: texts[0] } },
      }),
    }, {
      state_store: store(state(pending ? { call_preference: 'call', call_offer_status: 'accepted', awaiting_reply: 'call_or_chat' } : {})),
      contact_intake: completeIntake, now: () => Date.parse(index.as_of),
    });
    expect(result.decision.business_action?.type ?? null).toBe(pending ? 'request_call_now' : null);
  });
});

