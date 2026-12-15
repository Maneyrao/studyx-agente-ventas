import { describe, expect, it } from 'vitest';
import type { AgentATurnProposalV1 } from '@/features/conversation/domain/agent-a-brain';
import type { ConversationStateV1 } from '@/features/conversation/domain/conversation-pipeline';
import type { ConversationStateStoreV1 } from '@/features/conversation/ports/conversation-state-store';
import type { BusinessContextView, CatalogIndexView } from '@/features/orchestration/domain/business-context';
import { createDefaultConversationStateV1 } from '@/features/conversation/domain/conversation-planner';
import { prepareAgentTurnV2 } from '@/features/conversation/application/prepare-agent-turn-v2';

const ids = {
  workspace: '10000000-0000-4000-8000-000000000001',
  conversation: '10000000-0000-4000-8000-000000000002',
  contact: '10000000-0000-4000-8000-000000000003',
  turn: '10000000-0000-4000-8000-000000000004',
};
const index: CatalogIndexView = {
  as_of: '2026-09-02T16:00:00.000Z', offerings_total: 1,
  offerings: [{ code: 'redes_informaticas', display_name: 'Redes Informáticas', academy: 'Tecnología', aliases: ['redes'] }],
  injection_suspected_count: 0,
};
const business = {
  as_of: index.as_of, prices_assertable: true,
  workspace: {
    slug: 'studyx', display_name: 'StudyX', environment: 'sandbox', default_locale: 'es-AR',
    timezone: 'America/Argentina/Buenos_Aires',
    payment_options: [{ code: 'monthly_6', label: '6 cuotas mensuales', total: { amount: '360.00', currency: 'USD' },
      installments: 6, installment_amount: '60.00', payment_link: 'https://buy.stripe.com/test_authorized' }],
  },
  offerings: [{
    code: 'redes_informaticas', display_name: 'Redes Informáticas', aliases: ['redes'], academy: 'Tecnología',
    offering_type: 'course', description: 'Formación práctica en redes.', value_proposition: null,
    price_type: 'fixed', price: { amount: '360.00', currency: 'USD' }, price_assertable: true,
    billing_interval: null, modality: 'online', schedules: [], certification: true,
    hours_per_month: 8, classes: 16, modules: 4, includes: [], syllabus_published: true,
    language: 'Spanish', min_age: null, policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
  }],
  qualification_fields: [], injection_suspected_count: 0, offerings_truncated: 0,
} satisfies BusinessContextView;

const state = (overrides: Partial<ConversationStateV1> = {}): ConversationStateV1 => ({
  ...createDefaultConversationStateV1({ workspace_id: ids.workspace, conversation_id: ids.conversation, contact_id: ids.contact }),
  created_at: index.as_of, updated_at: index.as_of, ...overrides,
});
const store = (current: ConversationStateV1): ConversationStateStoreV1 => ({
  async load() { return current; },
  async transition() { throw new Error('prepare must not persist'); },
  async recordTechnicalFallbackV1() { throw new Error('prepare must not persist'); },
});
const proposal = (overrides: Partial<AgentATurnProposalV1> = {}): AgentATurnProposalV1 => ({
  schema_version: 1,
  move: { schema_version: 1, move: 'unknown', secondary_moves: [], vetoes: [], confidence: 0.96 },
  response: { messages: ['Lamento lo del acceso. Escríbele a asistencia al alumno al +1 866 217 7282.'] },
  proposed_action: { type: 'none' }, course_mentions: [],
  used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null, ...overrides,
});
const completeIntake = async () => ({ nombre: 'Rocío', apellido: 'Paz', correo: 'r@example.test', telefono: '+5491112345678' });
const turn = { id: ids.turn, workspace_id: ids.workspace, conversation_id: ids.conversation, contact_id: ids.contact };

function run(options: {
  text: string; hold?: boolean; student?: boolean; issue?: AgentATurnProposalV1['support_issue'];
  action?: AgentATurnProposalV1['proposed_action']; stage?: ConversationStateV1['stage']; move?: AgentATurnProposalV1['move']['move'];
  messages?: string[]; callOffer?: string;
}) {
  return prepareAgentTurnV2({
    turn, workspace_slug: 'studyx', business_context: business, catalog_index: index,
    current_customer_ids: [ids.turn], current_customer_messages: [options.text], semantic_rejections: 'advisory',
    proposal: proposal({
      ...(options.issue !== undefined ? { support_issue: options.issue } : {}),
      ...(options.action ? { proposed_action: options.action } : {}),
      move: { schema_version: 1, move: options.move ?? 'unknown', secondary_moves: [], vetoes: [], confidence: 0.96 },
      response: { messages: (options.messages ?? ['Lamento lo del acceso. Escríbele a asistencia al alumno al +1 866 217 7282.']) as [string, ...string[]],
        ...(options.callOffer ? { call_offer: options.callOffer } : {}) },
    }),
  }, {
    state_store: store(state({ stage: options.stage ?? 'plan_selected', selected_offering_code: 'redes_informaticas', selected_payment_plan: 'monthly_6' })),
    contact_intake: completeIntake, now: () => Date.parse(index.as_of),
    support_hold: async () => options.hold === true,
    is_student: async () => options.student === true,
  });
}

const issue = (text: string, status: 'open' | 'resolved' = 'open') => ({ status, source_message_id: ids.turn, source_quote: text }) as const;

describe('support issue opening', () => {
  it('opens for a verified student with a quoted problem and never sells in the same turn', async () => {
    const text = 'No me llegó el acceso al campus y ya pagué';
    const result = await run({
      text, student: true, issue: issue(text), move: 'request_payment_link',
      action: { type: 'send_payment_link', offering_code: 'redes_informaticas', payment_plan: 'monthly_6' },
    });
    expect(result.support_issue).toMatchObject({ action: 'open', kind: 'access', source_message_id: ids.turn });
    expect(result.decision.business_action ?? null).toBeNull();
  });

  it.each(['La tarjeta no pasa', 'No me deja pagar el link'])('does not open for a payment failure before buying: %s', async (text) => {
    const result = await run({ text, student: false, issue: issue(text) });
    expect(result.support_issue).toBeNull();
  });

  it('does not open when the quote is not in the batch', async () => {
    const result = await run({ text: 'Hola', student: true, issue: issue('No me llegó el acceso') });
    expect(result.support_issue).toBeNull();
  });

  it('does not open for an unknown contact who never declares being a student', async () => {
    const text = 'No puedo ingresar al campus';
    expect((await run({ text, student: false, issue: issue(text) })).support_issue).toBeNull();
  });
});

describe('while a support hold is open', () => {
  const text = 'Sigo sin poder ingresar';
  it.each([
    ['payment link', { type: 'send_payment_link', offering_code: 'redes_informaticas', payment_plan: 'monthly_6' } as const, 'request_payment_link' as const],
    ['call now', { type: 'request_call_now', reason: 'direct_request' } as const, 'request_call' as const],
    ['price check-in', { type: 'schedule_price_objection_checkin', reason: 'price_objection' } as const, 'price_objection' as const],
  ])('drops a proposed %s and reports the rejection', async (_name, action, move) => {
    const result = await run({ text, hold: true, student: true, action, move });
    expect(result.decision.business_action ?? null).toBeNull();
    expect(result.action_rejection).not.toBeNull();
  });

  it('does not materialize a payment link from a plain link request', async () => {
    const result = await run({ text: 'Mandame el link del pago', hold: true, student: true, move: 'request_payment_link' });
    expect(result.decision.business_action ?? null).toBeNull();
  });

  it('rejects an authored call offer for repair', async () => {
    await expect(run({ text, hold: true, student: true, callOffer: '¿Querés que te llamemos para contarte de otro curso?' }))
      .rejects.toMatchObject({ reasons: expect.arrayContaining(['CALL_OFFER_NOT_AUTHORIZED']) });
  });

  it('rejects a new call invitation even when the student explicitly asks for a call', async () => {
    await expect(run({ text: 'Llamame ahora', hold: true, student: true, move: 'request_call',
      callOffer: '¿Quieres que te llamemos para ver otro curso?' }))
      .rejects.toMatchObject({ reasons: expect.arrayContaining(['CALL_OFFER_NOT_AUTHORIZED']) });
  });

  it('still lets Emma answer normally', async () => {
    const result = await run({ text, hold: true, student: true });
    expect(result.response_messages.join(' ')).toContain('asistencia al alumno');
    expect(result.support_hold_active).toBe(true);
  });

  it('closes only with a quoted resolution, and the hold still covers that turn', async () => {
    const resolved = 'Ya pude ingresar, gracias';
    const result = await run({ text: resolved, hold: true, student: true, issue: issue(resolved, 'resolved') });
    expect(result.support_issue).toMatchObject({ action: 'resolve' });
    expect((await run({ text: 'Gracias', hold: true, student: true, issue: issue('Gracias', 'resolved') })).support_issue).toBeNull();
  });

  it('rejects a chat follow-up for repair', async () => {
    const at = '2026-09-02T20:00:00Z';
    await expect(prepareAgentTurnV2({
      turn, workspace_slug: 'studyx', business_context: business, catalog_index: index,
      current_customer_ids: [ids.turn], current_customer_messages: ['Escríbeme a las cinco'], semantic_rejections: 'advisory',
      proposal: proposal({ chat_followup: { type: 'request', scheduled_at: at, topic: 'Revisar', source_message_id: ids.turn, source_quote: 'Escríbeme a las cinco' } }),
    }, { state_store: store(state()), contact_intake: completeIntake, now: () => Date.parse(index.as_of), support_hold: async () => true }))
      .rejects.toMatchObject({ rejectionSubjects: ['chat_followup_not_confirmed'] });
  });
});
