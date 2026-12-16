import { resolveAgentAPlannerlessProposalV2 } from '../../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless';
import { evaluateCallOfferTurnPolicyV1 } from '../../../botpress-agent/src/lib/conversation/call-offer-turn-policy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUDYX_GENERAL_FACTS_V1 } from '../../../src/shared/catalog/studyx-general-facts';
import { AgentATurnCommitV2Schema } from '../../../botpress-agent/src/schemas/agent-turn-v2';
import { AgentATurnProposalV1Schema } from '../../../botpress-agent/src/schemas/agent-a-brain';
import { AgentATurnProposalV1Schema as BackendProposalSchema } from '@/features/conversation/adapters/agent-a-brain-schema';
import type { AgentAContextV1 } from '../../../botpress-agent/src/schemas/agent-a-brain';
import * as agentABrainModule from '../../../botpress-agent/src/lib/conversation/agent-a-brain';
import {
  AGENT_A_BRAIN_DEADLINE_MS,
  AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS,
  AgentABrainError,
  assertsUnsupportedPrerequisitesV1,
  buildSafeAgentABrainCompositionV1,
  generateDeepSeekAgentATurnProposalV1,
  generateAgentATurnProposalV1,
  generateOpenAIAgentATurnProposalV1,
  normalizeCustomerFacingSpanishV1,
  parseAgentATurnProposalV1,
  solicitsACallV1,
  validateAgentATurnProposalV1,
} from '../../../botpress-agent/src/lib/conversation/agent-a-brain';
import { buildAgentABrainInstructionsV1 } from '../../../botpress-agent/src/prompts/agent-a-brain-v1';
import { AgentATurnProposalV1Schema as BackendAgentATurnProposalV1Schema } from '../../../src/features/conversation/adapters/agent-a-brain-schema';

function context(): AgentAContextV1 {
  return {
    schema_version: 1,
    turn: { batch_messages: [{ id: 'message-1', text: 'Contame sobre Redes' }], recent_turns: [] },
    customer: {
      display_name: null,
      memories: [{
        id: 'memory-1', type: 'study_goal', key: 'career_goal', value: 'busca trabajo', confidence: 0.9,
      }],
    },
    identity: null,
    commercial_state: {
      selected_offering_code: 'redes-informaticas', selected_payment_plan: null,
      stage: 'course_selected', call_preference: 'unknown', call_offer_status: 'not_offered',
      call_offer_count: 0, awaiting_reply: 'none', payment_reported: false,
    },
    obligations: { stage: 'course_selected', owes: [], not_yet: [] },
    catalog: {
      selected_offering: {
        code: 'redes-informaticas', display_name: 'Redes Informáticas', area_code: 'tecnologia',
        facts: [{ id: 'offering:redes-informaticas:name:v1', kind: 'offering_name', value: 'Redes Informáticas' }],
      },
      available_offerings: [],
      areas: [{ code: 'tecnologia', fact_id: 'area:tecnologia:name:v1', display_name: 'Tecnología' }],
      candidate_offerings: [],
      payment_plans: [{ code: 'monthly_12', fact_id: 'payment:redes-informaticas:monthly_12:label:v1', label: '12 pagos mensuales de USD 30' }],
    },
    capabilities: {
      may_reply: true, may_offer_call: true, may_request_call_now: false,
      may_present_payment_options: true, may_send_payment_link: false, authorized_payment_plan: null,
      intake_status: 'known' as const,
      intake_missing: [],
    },
  };
}

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    move: {
      schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [],
      course_reference: 'Redes Informáticas', confidence: 0.95,
    },
    response: { messages: ['Te cuento sobre el curso.', '¿Lo buscás para trabajar o para formación personal?'] },
    proposed_action: { type: 'none' },
    used_fact_ids: ['offering:redes-informaticas:name:v1'],
    used_memory_ids: ['memory-1'],
    memory_candidates: [],
    ...overrides,
  };
}

function providerResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function successBody(value: unknown) {
  return { choices: [{ message: { content: JSON.stringify(value) } }] };
}

function responsesSuccessBody(value: unknown) {
  return {
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Agent A Brain V1', () => {
  it('keeps actions and the call invitation fenced in a conversation-only continuation', async () => {
    const current = context();
    current.turn_rejection = { schema_version: 1, rejection_id: '00000000-0000-4000-8000-000000000009', attempt: 1,
      rejections: [{ code: 'ACTION_NOT_AUTHORIZED', subject: 'offer_course_bonus' }],
      authorized_alternatives: { fact_ids: [], actions: ['none'], missing_information: [] } };
    const authored = proposal({ response: { messages: ['Te cuento las opciones.'], call_offer: null },
      repair_of: { rejection_id: current.turn_rejection.rejection_id, attempt: 1 } });
    const fetcher = vi.fn(async () => providerResponse(200, responsesSuccessBody(authored)));
    vi.stubGlobal('fetch', fetcher);
    await generateDeepSeekAgentATurnProposalV1({ context: current, apiKey: 'fixture', signal: new AbortController().signal,
      conversation_only: true });
    const body = JSON.parse(String((fetcher.mock.calls as unknown as Array<[string, RequestInit]>)[0][1].body));
    expect(body.text.format.schema.properties.proposed_action.anyOf).toEqual([
      { type: 'object', properties: { type: { type: 'string', enum: ['none'] } }, required: ['type'], additionalProperties: false },
    ]);
    expect(body.text.format.schema.properties.response.properties.call_offer.anyOf).toEqual([{ type: 'null' }]);
    expect(body.instructions).toContain('Use no call_offer.');
    expect(body.input).not.toContain('Dudas persistentes');
  });

  it.each([true, false])('carries invitation permission as data without a second commercial instruction (%s)', async allowed => {
    const current = context();
    current.capabilities.may_offer_call = allowed;
    const fetcher = vi.fn<(url: string, request: RequestInit) => Promise<Response>>(async () =>
      providerResponse(200, responsesSuccessBody(proposal())));
    vi.stubGlobal('fetch', fetcher);
    await generateDeepSeekAgentATurnProposalV1({ context: current, apiKey: 'fixture', signal: new AbortController().signal });
    const { input, instructions } = JSON.parse(String(fetcher.mock.calls[0][1].body));
    expect(input).not.toContain('Dudas persistentes');
    expect(input).not.toContain('No hagas una invitación proactiva');
    const encoded = instructions.split('<authorized_context>')[1].split('</authorized_context>')[0];
    expect(JSON.parse(encoded).capabilities.may_offer_call).toBe(allowed);
  });
  it('preserves explicit course roles through parser and both wire schemas without inferring legacy roles',()=>{
    const mentions=[{offering_code:'redes-informaticas',role:'paid'}];
    const raw=proposal({course_mentions:mentions,response:{messages:['Redes Informáticas.']}});
    expect(parseAgentATurnProposalV1(raw,context()).course_mentions).toEqual(mentions);
    expect(AgentATurnProposalV1Schema.parse(raw).course_mentions).toEqual(mentions);
    expect(BackendProposalSchema.parse(raw).course_mentions).toEqual(mentions);
    expect(AgentATurnCommitV2Schema.parse({schema_version:2,proposal:raw,conversation_only:true,requested_action:{type:'none'}}).proposal.course_mentions).toEqual(mentions);
    const legacy=proposal({response:{messages:['Redes Informáticas.']}});
    expect(parseAgentATurnProposalV1(legacy,context()).course_mentions).toEqual([]);
    expect(AgentATurnProposalV1Schema.parse(legacy).course_mentions).toEqual([]);
    expect(BackendProposalSchema.parse(legacy).course_mentions).toEqual([]);
    const unresolved=proposal({course_mentions:[{offering_code:'not-in-snapshot',role:'alternative'}]});
    expect(parseAgentATurnProposalV1(unresolved,context()).course_mentions).toEqual([{offering_code:'not-in-snapshot',role:'alternative'}]);
  });
  it.each(['paid','bonus','paid_complement','alternative'])('mirrors the %s course role and rejects extra properties',role=>{
    const raw=proposal({course_mentions:[{offering_code:'redes-informaticas',role}]});
    expect(AgentATurnProposalV1Schema.safeParse(raw).success).toBe(true);
    expect(BackendProposalSchema.safeParse(raw).success).toBe(true);
    expect(AgentATurnProposalV1Schema.safeParse(proposal({course_mentions:[{offering_code:'redes-informaticas',role,free:true}]})).success).toBe(false);
  });

  it('captures provider output before register or punctuation normalization', async () => {
    const raw = JSON.stringify(proposal({ response: {
      messages: ['¿Tenés cámara? Contame qué buscás.'], call_offer: null,
    } }));
    vi.stubGlobal('fetch', async () => providerResponse(200, { output_text: raw }));
    const observed: unknown[] = [];
    const result = await generateDeepSeekAgentATurnProposalV1({
      context: context(), apiKey: 'synthetic-key', signal: new AbortController().signal,
      observe: event => observed.push(event),
    });
    expect(observed).toContainEqual(expect.objectContaining({ kind: 'model_raw', raw_content: raw }));
    expect(result.proposal.response.messages).toEqual(['Tenés cámara? Contame qué buscás.']);
  });
  it.each(['incluido lo de Excel Integral', 'Excel Integral incluido sin costo'])(
    'keeps forbidden-promise protection during a call request with a paid role: %s', content => {
      const current = context();
      current.catalog.available_offerings.push({ code: 'excel-integral', display_name: 'Excel Integral', fact_id: 'excel', area_code: 'tech' });
      const value = parseAgentATurnProposalV1(proposal({ move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [content], call_offer: null }, proposed_action: { type: 'none' },
        course_mentions: [{ offering_code: 'excel-integral', role: 'paid' }] }), current);
      const rejection = validateAgentATurnProposalV1({ proposal: value, context: current, planned_fact_ids: [],
        rejection_id: '00000000-0000-4000-8000-000000000001' });
      expect(rejection?.rejections).toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'forbidden_promise' });
    });
  it('rejects a pending gift during rollback while allowing the delivered gift', () => {
    const current=context();
    current.catalog.available_offerings=[
      {code:'ingles_1',display_name:'Inglés 1',fact_id:'english',area_code:'language'},
      {code:'excel',display_name:'Excel',fact_id:'excel',area_code:'tech'}];
    current.capabilities.course_bonus={enabled:false,status:'offer_available',package_status:'offered',
      may_schedule_checkin:false,may_request_review:false,may_accept_offer:false,may_send_promoted_payment:false,
      promotion_code:'p',promotion_cycle_id:'11111111-1111-4111-8111-111111111111',offer_version:2,
      interest_offering_code:'redes-informaticas',bonus_offerings:[
        {code:'ingles_1',display_name:'Inglés 1',position:1},{code:'excel',display_name:'Excel',position:2}],
      delivered_bonus_offerings:[{code:'ingles_1',display_name:'Inglés 1',position:1}]};
    for(const [content,forbidden] of [['Inglés 1 sigue incluido.',false],['Excel queda incluido.',true]] as const) {
      const parsed=parseAgentATurnProposalV1(proposal({response:{messages:[content],call_offer:null}}),current);
      const rejection=validateAgentATurnProposalV1({proposal:parsed,context:current,planned_fact_ids:[],
        rejection_id:'00000000-0000-4000-8000-000000000001'});
      expect(rejection?.rejections.some(r=>r.subject==='forbidden_promise') ?? false).toBe(forbidden);
    }
  });
  it.each([true, false])('authorizes the full package with exactly one new course, formal selection=%s', (selected) => {
    const current = context();
    current.turn.batch_messages = [{ id: 'current', text: 'Me sigue pareciendo caro' }];
    current.turn.recent_turns = [{ id: 'earlier', direction: 'inbound', content: 'Es caro' }];
    current.catalog.available_offerings = [
      { code: 'redes-informaticas', display_name: 'Redes Informáticas', area_code: 'tech', fact_id: 'paid' },
      { code: 'ingles_1', display_name: 'Inglés 1', area_code: 'language', fact_id: 'english' },
      { code: 'excel', display_name: 'Excel', area_code: 'tech', fact_id: 'excel' },
      { code: 'word', display_name: 'Word', area_code: 'tech', fact_id: 'word' },
      { code: 'powerpoint', display_name: 'PowerPoint', area_code: 'tech', fact_id: 'powerpoint' },
    ];
    if (!selected) {
      current.catalog.selected_offering = null;
      current.commercial_state.selected_offering_code = null;
    }
    current.capabilities.course_bonus = { enabled: true, max_bonus_courses: 3, may_offer_bonus: true,
      status: 'offer_available', may_schedule_checkin: false, may_request_review: false, may_accept_offer: true,
      may_send_promoted_payment: false, promotion_code: 'p', interest_offering_code: 'redes-informaticas',
      bonus_offerings: [{ code: 'ingles_1', display_name: 'Inglés 1', position: 1 },
        { code: 'excel', display_name: 'Excel', position: 2 }],
      delivered_bonus_offerings: [{ code: 'ingles_1', display_name: 'Inglés 1', position: 1 },
        { code: 'excel', display_name: 'Excel', position: 2 }] };
    for (const [message, forbidden] of [
      ['Redes Informáticas incluye Inglés 1, Excel y Word bonificados.', false],
      ['Redes Informáticas incluye Inglés 1, Excel, Word y PowerPoint bonificados.', true],
    ] as const) {
      const parsed = parseAgentATurnProposalV1(proposal({
        response: { messages: [message], call_offer: null }, used_fact_ids: [], used_memory_ids: [],
        proposed_action: { type: 'offer_course_bonus', motive:{kind:'price_objection',quote:'es caro'}, interest_offering_code: 'redes-informaticas', bonus_offering_code: 'word' },
      }), current);
      const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [],
        rejection_id: '00000000-0000-4000-8000-000000000001' });
      expect(rejection?.rejections.some(r => r.subject === 'forbidden_promise') ?? false).toBe(forbidden);
    }
  });

  it('29/expensive (focused-29-41-r3): "menos de lo que cuesta una salida a comer" is not a price and a fact rejection keeps the bonus effect available', () => {
    const current = context();
    current.turn.batch_messages = [{ id: 'current', text: 'es caro' }];
    current.capabilities.course_bonus = { enabled: true, status: 'checkin_available', may_offer_bonus: true, max_bonus_courses: 3,
      may_schedule_checkin: false, may_request_review: false, may_accept_offer: false, may_send_promoted_payment: false,
      promotion_code: null, interest_offering_code: 'redes-informaticas', bonus_offerings: [], delivered_bonus_offerings: [],
      bonus_candidates: [{ code: 'excel', display_name: 'Excel' }] } as never;
    const clean = parseAgentATurnProposalV1(proposal({ response: { messages: [
      'Te entiendo, es una inversión. Es menos de lo que cuesta una salida a comer al mes, y accedes a las 16 clases.'], call_offer: null },
      used_fact_ids: [], used_memory_ids: [] }), current);
    const rejection = validateAgentATurnProposalV1({ proposal: clean, context: current, planned_fact_ids: [], rejection_id: '00000000-0000-4000-8000-000000000001' });
    expect(rejection?.rejections.some(reason => reason.subject === 'price') ?? false).toBe(false);
    const wrong = parseAgentATurnProposalV1(proposal({ response: { messages: ['Son USD 99 al mes.'], call_offer: null }, used_fact_ids: [], used_memory_ids: [] }), current);
    const priceRejection = validateAgentATurnProposalV1({ proposal: wrong, context: current, planned_fact_ids: [], rejection_id: '00000000-0000-4000-8000-000000000001' });
    expect(priceRejection?.rejections.some(reason => reason.subject === 'price')).toBe(true);
    expect(priceRejection?.authorized_alternatives.actions).toContain('offer_course_bonus');
  });

  it('accepts the real direct-bonus copy with a course name containing para and rejects an extra gift', () => {
    const current = context();
    current.turn.batch_messages = [{ id: 'current', text: 'Prefiero seguir por chat. El precio sigue siendo lo único que me frena.' }];
    current.turn.recent_turns = [{ id: 'earlier', direction: 'inbound', content: 'El precio es lo único que me frena.' }];
    current.catalog.selected_offering = {
      code: 'fotografia_profesional', display_name: 'Fotografía Profesional', area_code: 'diseno',
      facts: [],
    };
    current.commercial_state.selected_offering_code = 'fotografia_profesional';
    current.catalog.available_offerings = [
      { code: 'fotografia_profesional', display_name: 'Fotografía Profesional', area_code: 'diseno', fact_id: 'paid' },
      { code: 'fotografia_celulares_tiendas_online', display_name: 'Fotografía con Celulares para Tiendas Online', area_code: 'diseno', fact_id: 'bonus' },
      { code: 'ingles_1', display_name: 'Inglés 1', area_code: 'cultural', fact_id: 'extra' },
    ];
    current.capabilities.course_bonus = {
      enabled: true, max_bonus_courses: 3, may_offer_bonus: true,
      status: 'checkin_available', may_schedule_checkin: false, may_request_review: false,
      may_accept_offer: false, may_send_promoted_payment: false,
      promotion_code: null, interest_offering_code: 'fotografia_profesional',
      bonus_offerings: [], delivered_bonus_offerings: [],
    };
    const action = { type: 'offer_course_bonus' as const,
      motive:{kind:'price_objection',quote:'es caro'}, interest_offering_code: 'fotografia_profesional',
      bonus_offering_code: 'fotografia_celulares_tiendas_online' };
    for (const [message, forbidden] of [
      ['Perfecto, seguimos por acá. Te sumo Fotografía con Celulares para Tiendas Online sin costo extra, para que puedas resolver fotos de producto. El precio de Fotografía Profesional no cambia.', false],
      ['A Fotografía Profesional te sumo Fotografía con Celulares para Tiendas Online, sin costo extra: te sirve para cubrir también las fotos rápidas que piden las tiendas. El precio del curso principal sigue igual.', false],
      ['Ya te sumé Fotografía con Celulares para Tiendas Online sin costo extra, y eso sigue en pie: podés usarlo para fotos de producto. El precio de Fotografía Profesional no cambia.', false],
      ['Te sumo Fotografía con Celulares para Tiendas Online sin costo extra: te sirve para producir imágenes para tiendas. Inglés 1 queda bonificado.', true],
    ] as const) {
      const parsed = parseAgentATurnProposalV1(proposal({
        move: { schema_version: 1, move: 'continue_by_chat', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [message], call_offer: null }, proposed_action: action,
      }), current);
      const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current,
        planned_fact_ids: [], rejection_id: '00000000-0000-4000-8000-000000000001' });
      expect(rejection?.rejections.some((item) => item.subject === 'forbidden_promise') ?? false)
        .toBe(forbidden);
    }
  });
  it('H1: an offer_course_bonus whose copy names only an earlier bonus is rejected once as bonus_not_named', () => {
    const current = context();
    current.catalog.selected_offering = { code: 'fotografia_profesional', display_name: 'Fotografía Profesional', area_code: 'diseno', facts: [] };
    current.commercial_state.selected_offering_code = 'fotografia_profesional';
    current.catalog.available_offerings = [
      { code: 'fotografia_profesional', display_name: 'Fotografía Profesional', area_code: 'diseno', fact_id: 'paid' },
      { code: 'ingles_1', display_name: 'Inglés 1', area_code: 'cultural', fact_id: 'one' },
      { code: 'instagram_emprendedores', display_name: 'Instagram para Emprendedores', area_code: 'marketing', fact_id: 'two' },
    ];
    current.capabilities.course_bonus = {
      enabled: true, max_bonus_courses: 3, may_offer_bonus: true, status: 'checkin_available',
      may_schedule_checkin: false, may_request_review: false, may_accept_offer: false, may_send_promoted_payment: false,
      promotion_code: null, interest_offering_code: 'fotografia_profesional',
      bonus_offerings: [], delivered_bonus_offerings: [{ code: 'ingles_1', display_name: 'Inglés 1', position: 1 }],
    };
    const action = { type: 'offer_course_bonus' as const, motive:{kind:'price_objection',quote:'es caro'}, interest_offering_code: 'fotografia_profesional',
      bonus_offering_code: 'instagram_emprendedores' };
    for (const [message, rejected] of [
      ['Ya tienes Inglés 1 sin costo, y te sumo otro más. El precio no cambia.', true],
      ['Te sumo instagram para emprendedores sin costo. El precio no cambia.', false],
    ] as const) {
      const parsed = parseAgentATurnProposalV1(proposal({
        move: { schema_version: 1, move: 'continue_by_chat', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: [message], call_offer: null }, proposed_action: action }), current);
      const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current,
        planned_fact_ids: [], rejection_id: '00000000-0000-4000-8000-000000000001' });
      expect(rejection?.rejections.some(item => item.subject === 'bonus_not_named') ?? false).toBe(rejected);
    }
    current.turn_rejection = { schema_version: 1, rejection_id: '00000000-0000-4000-8000-000000000001', attempt: 1,
      rejections: [{ code: 'FACT_VALUE_MISMATCH', subject: 'bonus_not_named' }] } as never;
    const repair = buildAgentABrainInstructionsV1(current);
    expect(repair).toContain("name the course you're adding");
  });
  it('M2: tiempo limitado passes the hard-claim check only when the context has a real promo expiry', () => {
    for (const [expires, rejected] of [[null, true], ['2026-11-15T12:00:00.000Z', false]] as const) {
      const current = context();
      current.capabilities.course_bonus = {
        enabled: true, max_bonus_courses: 3, may_offer_bonus: false, status: 'offer_available',
        may_schedule_checkin: false, may_request_review: false, may_accept_offer: false, may_send_promoted_payment: false,
        promotion_code: null, interest_offering_code: 'redes-informaticas', bonus_offerings: [], delivered_bonus_offerings: [],
        sales_flow: { retention_used: false, promo_expires_at: expires },
      };
      const parsed = parseAgentATurnProposalV1(proposal({
        response: { messages: ['La promo es por tiempo limitado.'], call_offer: null } }), current);
      const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [],
        rejection_id: '00000000-0000-4000-8000-000000000001' });
      expect(rejection?.rejections.some(r => r.subject === 'hard_claim.invented_deadline') ?? false).toBe(rejected);
    }
  });
  it('M5: a bonus the capability does not allow (checkout) does not exempt the copy from asking for missing data', () => {
    const current = context();
    current.commercial_state.awaiting_reply = 'contact_details';
    current.capabilities.intake_missing = ['correo'];
    current.catalog.available_offerings = [
      { code: 'redes-informaticas', display_name: 'Redes Informáticas', area_code: 'tecnologia', fact_id: 'paid' },
      { code: 'word', display_name: 'Word', area_code: 'ofimatica', fact_id: 'bonus' },
    ];
    current.capabilities.course_bonus = {
      enabled: true, max_bonus_courses: 3, may_offer_bonus: false, status: 'checkin_available',
      may_schedule_checkin: false, may_request_review: false, may_accept_offer: false, may_send_promoted_payment: false,
      promotion_code: null, interest_offering_code: 'redes-informaticas', bonus_offerings: [], delivered_bonus_offerings: [],
    };
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Te sumo Word sin costo.'], call_offer: null },
      proposed_action: { type: 'offer_course_bonus', motive:{kind:'price_objection',quote:'es caro'}, interest_offering_code: 'redes-informaticas', bonus_offering_code: 'word' } }), current);
    const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [],
      rejection_id: '00000000-0000-4000-8000-000000000001' });
    expect(rejection?.rejections).toContainEqual({ code: 'MISSING_INTAKE', subject: 'correo' });
  });
  it('accepts neutral exact terms for a real budget limit without a price-reframe rejection', () => {
    const current = context();
    current.turn.batch_messages = [{ id: 'current', text: 'No me alcanza el presupuesto' }];
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Puedes elegir 12 pagos de USD 30.'], call_offer: null },
      used_fact_ids: ['payment:redes-informaticas:monthly_12:label:v1'], used_memory_ids: [],
    }), current);
    const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current,
      planned_fact_ids: ['payment:redes-informaticas:monthly_12:label:v1'],
      rejection_id: '00000000-0000-4000-8000-000000000001' });
    expect(rejection?.rejections.filter(r => r.subject === 'price_objection_reframe') ?? []).toEqual([]);
  });

  it('does not let stale noncatalog delivery evidence authorize another catalog course', () => {
    const current = context();
    current.catalog.available_offerings = [
      { code: 'redes-informaticas', display_name: 'Redes Informáticas', area_code: 'tech', fact_id: 'paid' },
      { code: 'marketing', display_name: 'Marketing Digital', area_code: 'business', fact_id: 'marketing' },
    ];
    current.capabilities.course_bonus = { enabled: true, status: 'offer_available',
      may_schedule_checkin: false, may_request_review: false, may_accept_offer: true,
      may_send_promoted_payment: false, promotion_code: 'p', interest_offering_code: 'redes-informaticas',
      bonus_offerings: [{ code: 'deleted', display_name: 'Astrología', position: 1 }],
      delivered_bonus_offerings: [{ code: 'deleted', display_name: 'Astrología', position: 1 }] };
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Marketing Digital va bonificado.'], call_offer: null },
      used_fact_ids: [], used_memory_ids: [],
    }), current);
    expect(validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [],
      rejection_id: '00000000-0000-4000-8000-000000000001' })?.rejections)
      .toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'forbidden_promise' });
  });
  it.each(['direct','review'] as const)('validates complete gift objects and paid-course conditions locally in %s mode', mode => {
    const current=context();
    current.turn.batch_messages=[{id:'current',text:'Me parece caro'}];
    current.catalog.selected_offering!.display_name='Redes';
    current.catalog.available_offerings=[
      {code:'redes-informaticas',display_name:'Redes',fact_id:'paid',area_code:'tech'},
      {code:'ingles_1',display_name:'Inglés 1',fact_id:'bonus',area_code:'language'},
      {code:'excel',display_name:'Excel',fact_id:'excel',area_code:'tech'}];
    current.capabilities.course_bonus={enabled:mode==='direct' ? true : undefined,
      status:'offer_available',may_schedule_checkin:false,may_request_review:false,may_accept_offer:true,
      may_send_promoted_payment:false,promotion_code:'p',interest_offering_code:'redes-informaticas',
      bonus_offerings:[{code:'ingles_1',display_name:'Inglés 1',position:1}],
      delivered_bonus_offerings:[{code:'ingles_1',display_name:'Inglés 1',position:1}]};
    for (const content of ['Inglés 1 incluido y Excel bonificado.','Redes queda incluida sin costo.']) {
      const parsed=parseAgentATurnProposalV1(proposal({response:{messages:[content],call_offer:null}}),current);
      expect(validateAgentATurnProposalV1({proposal:parsed,context:current,planned_fact_ids:[],
        rejection_id:'00000000-0000-4000-8000-000000000001'})?.rejections)
        .toContainEqual({code:'FACT_VALUE_MISMATCH',subject:'forbidden_promise'});
    }
    for (const content of ['Redes e Inglés 1 están incluidos en el paquete.','Inglés 1 queda bonificado.',
      'Te llevás también Inglés 1.','Inglés 1 te sirve para practicar.']) {
      const parsed=parseAgentATurnProposalV1(proposal({response:{messages:[content],call_offer:null}}),current);
      const rejection=validateAgentATurnProposalV1({proposal:parsed,context:current,planned_fact_ids:[],
        rejection_id:'00000000-0000-4000-8000-000000000001'});
      expect(rejection?.rejections.filter(r=>['forbidden_promise','price_objection_reframe'].includes(r.subject)) ?? []).toEqual([]);
    }
  });
  it('recognizes the canonical current plan selected by Agent A before it has been persisted', () => {
    const current = context();
    current.turn.batch_messages = [{ id: 'm1', text: '12 pagos 30' }];
    current.capabilities.may_send_payment_link = true;
    current.capabilities.may_offer_call = false;
    const parsed = parseAgentATurnProposalV1(proposal({
      move: { schema_version: 1, move: 'select_payment_plan', secondary_moves: [], vetoes: [],
        payment_plan: 'monthly_12', confidence: 1 },
      response: { messages: ['Seguimos con esa opción.'], call_offer: null },
      proposed_action: { type: 'send_payment_link', offering_code: 'redes-informaticas', payment_plan: 'monthly_12' },
      used_fact_ids: [], used_memory_ids: [],
    }), current);
    expect(validateAgentATurnProposalV1({ proposal: parsed, context: current,
      planned_fact_ids: [], rejection_id: '00000000-0000-4000-8000-000000000001' })).toBeNull();
  });

  it('canonicalizes phone separators without inferring or changing digits', () => {
    const parsed = parseAgentATurnProposalV1(proposal({ confirmed_phone: '+54 11 5555 0101' }), context());
    expect(parsed.confirmed_phone).toBe('+541155550101');
    expect(BackendAgentATurnProposalV1Schema.safeParse(parsed).success).toBe(true);
    for (const phone of ['11 5555 0101', '+54 extension 11', '+54 11 5555 0101 o +54 11 5555 0102']) {
      expect(() => parseAgentATurnProposalV1(proposal({ confirmed_phone: phone }), context())).toThrow(AgentABrainError);
    }
  });

  // docs/authority/prompt-agente-a-studyx-v2.md:13 preserves the customer's register;
  // :15 alone authorizes removing inverted opening punctuation.
  it('preserves voseo and tuteo while removing only inverted opening punctuation', () => {
    expect(normalizeCustomerFacingSpanishV1(
      '¡Buenísimo! ¿Querés que te llame? Si preferís, contame qué tenés en mente.',
    )).toBe(
      'Buenísimo! Querés que te llame? Si preferís, contame qué tenés en mente.',
    );
    expect(normalizeCustomerFacingSpanishV1('¿Puedes contarme qué tienes en mente?'))
      .toBe('Puedes contarme qué tienes en mente?');
    const parsed = parseAgentATurnProposalV1(proposal({ response: {
      messages: ['¿Tenés cámara? Contame qué buscás.'],
      call_offer: '¿Querés que lo conversemos por llamada?',
    } }), context());
    expect(parsed.response).toEqual({
      messages: ['Tenés cámara? Contame qué buscás.'],
      call_offer: 'Querés que lo conversemos por llamada?',
    });
    expect(normalizeCustomerFacingSpanishV1(
      'Redes Informáticas tiene 16 clases y cuesta USD 360.',
    )).toBe('Redes Informáticas tiene 16 clases y cuesta USD 360.');
  });

  it('recognizes the natural call invitation emitted by the sales prompt', () => {
    expect(solicitsACallV1(
      'Si querés, puedo llamarte y explicarte todo con más detalle.',
    )).toBe(true);
  });

  it.each(['direct', 'wrong_source', 'withdrawn', 'wrong_mode', 'no_evidence'])('never dispatches on an immediacy request alone: %s', variant => {
    const current = context();
    const id = '00000000-0000-4000-8000-0000000000c1';
    const other = '00000000-0000-4000-8000-0000000000c2';
    const text = 'Marcame ya mismo que estoy libre';
    current.turn.batch_messages = [{ id, text }, { id: other, text: variant === 'withdrawn' ? 'mejor no' : 'por lo del curso' }];
    current.capabilities.may_request_call_now = false;
    // Even a stale interpret_immediate step authorizes nothing; Emma asks availability first.
    current.capabilities.call_execution = { next_step: 'interpret_immediate', request_call_now_authorized: false };
    const parsed = parseAgentATurnProposalV1(proposal({
      move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
      response: { messages: ['Te llamo ahora.'], call_offer: null },
      proposed_action: { type: 'request_call_now', reason: 'direct_request',
        ...(variant === 'no_evidence' ? {} : { availability: {
          kind: variant === 'wrong_mode' ? 'availability_reply' as const : 'immediate_request' as const,
          source_message_id: variant === 'wrong_source' ? other : id, source_quote: text,
        } }),
      },
    }), current);
    expect(BackendProposalSchema.parse(parsed).proposed_action).toEqual(parsed.proposed_action);
    const errors = validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: parsed.used_fact_ids, rejection_id: other });
    // Owner 2026-12-14: always ask availability; an immediacy request never authorizes dialing in the same turn.
    expect(errors?.rejections.some(r => r.subject === 'request_call_now')).toBe(true);
    expect(buildAgentABrainInstructionsV1(current)).not.toContain('immediate_request');
    expect(buildAgentABrainInstructionsV1(current)).toContain('does not authorize dialing in the same turn');
  });

  it.each(['repair','revoked','ack','forged','negative','no_checkpoint'])('checks contextual availability evidence: %s', variant => {
    const current = context();
    const id = '00000000-0000-4000-8000-0000000000c1';
    const tail = '00000000-0000-4000-8000-0000000000c2';
    current.turn.batch_messages = [{id,text:'si obvio'}, {id:tail,text:variant==='negative' ? 'mejor no' : 'gracias'}];
    current.commercial_state.call_preference='call';
    current.commercial_state.call_offer_status='accepted';
    current.commercial_state.awaiting_reply='call_or_chat';
    current.capabilities.call_execution={next_step:variant==='no_checkpoint'?'none':'interpret_availability',request_call_now_authorized:false};
    if(variant==='repair'||variant==='revoked') current.turn_rejection={
      schema_version:1,rejection_id:id,attempt:1,
      rejections: variant==='repair' ? [{code:'UNSUPPORTED_OPERATIONAL_CLAIM',subject:'payment_link'}]
        : [{code:'ACTION_NOT_AUTHORIZED',subject:'request_call_now'}],
      authorized_alternatives:{fact_ids:[],actions:['none','request_call_now'],missing_information:[]},
    };
    const parsed=parseAgentATurnProposalV1(proposal({
      move:{schema_version:1,move:'request_call',secondary_moves:[],vetoes:[],confidence:1},
      response:{messages:['Te llamamos ahora.'],call_offer:null},
      proposed_action:{type:'request_call_now',reason:'direct_request',availability:{
        source_message_id:variant==='ack'?tail:id,source_quote:variant==='ack'?'gracias':variant==='forged'?'otra cosa':'si obvio',
      }},
    }),current);
    const errors=validateAgentATurnProposalV1({proposal:parsed,context:current,planned_fact_ids:parsed.used_fact_ids,rejection_id:tail});
    expect(errors?.rejections.some(r=>r.code==='ACTION_NOT_AUTHORIZED' && r.subject==='request_call_now') ?? false)
      .toBe(variant!=='repair');
    if(variant==='repair') expect(buildAgentABrainInstructionsV1(current)).toContain('Copy the confirming message');
  });

  it.each([
    ['oki', true], ['sisi', true], ['perfecto', true], ['si puedo', true], ['ya te dije q si', true],
    ['gracias', false],
  ] as const)('under interpret_availability a bare «%s» is availability evidence: %s', (reply, authorized) => {
    const current = context();
    const id = '00000000-0000-4000-8000-0000000000c1';
    current.turn.batch_messages = [{ id, text: reply }];
    current.commercial_state.call_preference = 'call';
    current.commercial_state.call_offer_status = 'accepted';
    current.commercial_state.awaiting_reply = 'call_or_chat';
    current.capabilities.call_execution = { next_step: 'interpret_availability', request_call_now_authorized: false };
    const parsed = parseAgentATurnProposalV1(proposal({
      move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
      response: { messages: ['Te llamamos ahora.'], call_offer: null },
      proposed_action: { type: 'request_call_now', reason: 'accepted_offer',
        availability: { kind: 'availability_reply', source_message_id: id, source_quote: reply } },
    }), current);
    const errors = validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: parsed.used_fact_ids, rejection_id: id });
    expect(errors?.rejections.some(r => r.code === 'ACTION_NOT_AUTHORIZED' && r.subject === 'request_call_now') ?? false).toBe(!authorized);
  });

  it('rejects a claimed immediate call when no call action was requested', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Dale, llamame';
    current.commercial_state.call_preference = 'call';
    current.commercial_state.call_offer_status = 'accepted';
    current.commercial_state.awaiting_reply = 'call_or_chat';
    current.capabilities.may_request_call_now = true;
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1,
      },
      response: { messages: ['Perfecto, te llamo ahora.'], call_offer: null },
      proposed_action: { type: 'none' },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-0000000000c1',
    })?.rejections).toContainEqual({
      code: 'UNSUPPORTED_OPERATIONAL_CLAIM',
      subject: 'call_confirmation',
    });
  });

  it.each([
    ['availability question', 'Puedes atender ahora?', { type: 'none' as const }],
    ['negative statement', 'No te llamo hasta que me confirmes.', { type: 'none' as const }],
    ['authorized dispatch', 'Perfecto, te llamo ahora.', { type: 'request_call_now' as const, reason: 'accepted_offer' as const }],
  ])('allows call wording when it is an %s', (_label, message, proposedAction) => {
    const current = context();
    current.turn.batch_messages[0].text = 'Sí, puedo atender ahora';
    current.commercial_state.call_preference = 'call';
    current.commercial_state.call_offer_status = 'accepted';
    current.commercial_state.awaiting_reply = 'call_or_chat';
    current.capabilities.may_request_call_now = true;
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1,
      },
      response: { messages: [message], call_offer: null },
      proposed_action: proposedAction,
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-0000000000c2',
    })?.rejections ?? []).not.toContainEqual({
      code: 'UNSUPPORTED_OPERATIONAL_CLAIM',
      subject: 'call_confirmation',
    });
  });

  it('treats written WhatsApp email confirmation as a real call prerequisite', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Quiero que me llames';
    current.customer.contact_intake = {
      nombre: 'Ana', apellido: 'Costa', correo: 'ana@example.test', telefono: '+15555550168',
    };
    current.capabilities.intake_missing = [];
    current.capabilities.required_contact_fields = {
      call: ['correo'], payment: [], identity: [],
    };
    current.capabilities.call_contact_requirements = [{
      field: 'correo', reason: 'written_whatsapp_confirmation_required',
    }];
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1,
      },
      response: { messages: ['Listo. ¿Puedes atender ahora?'], call_offer: null },
      proposed_action: { type: 'none' },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-0000000000c3',
    })?.rejections).toContainEqual({ code: 'MISSING_INTAKE', subject: 'correo' });
  });

  it('preserves provider-authored bubble boundaries and call invitation copy', () => {
    const result = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['Te cuento sobre Redes Informáticas.', 'Podemos ver qué temas te interesan.'],
        call_offer: 'Si querés, podemos coordinar una llamada.',
      },
    }), context());
    expect(result.response).toEqual({
      messages: ['Te cuento sobre Redes Informáticas.', 'Podemos ver qué temas te interesan.'],
      call_offer: 'Si querés, podemos coordinar una llamada.',
    });
    expect(BackendAgentATurnProposalV1Schema.safeParse(result).success).toBe(true);
  });

  it('preserves two informational bubbles before the second call reminder', () => {
    const current = context();
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    const result = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['Primero, qué vas a aprender.', 'Después, cómo se cursa y qué obtienes.'],
        call_offer: 'Si te sirve, también puedo explicártelo con más detalle por llamada.',
      },
    }), current);

    expect(result.response).toEqual({
      messages: ['Primero, qué vas a aprender.', 'Después, cómo se cursa y qué obtienes.'],
      call_offer: 'Si te sirve, también puedo explicártelo con más detalle por llamada.',
    });
    expect(BackendAgentATurnProposalV1Schema.safeParse(result).success).toBe(true);
  });

  it('keeps the reply when DeepSeek returns more secondary moves than the contract stores', () => {
    const result = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'select_payment_plan',
        secondary_moves: ['ask_payment_options', 'defer_payment', 'request_payment_link'],
        vetoes: [],
        course_reference: 'redes-informaticas',
        payment_plan: 'one_time',
        confidence: 0.96,
      },
      response: {
        messages: ['El pago único es de USD 360.', 'No hay un descuento confirmado para ese plan.'],
        call_offer: null,
      },
    }), context());

    expect(result.move.secondary_moves).toEqual(['ask_payment_options', 'defer_payment']);
    expect(result.response.messages).toEqual([
      'El pago único es de USD 360.',
      'No hay un descuento confirmado para ese plan.',
    ]);
  });

  it('treats bubble length and line count as writing guidance in both schema mirrors', () => {
    const longer = proposal({ response: { messages: ['x'.repeat(351)], call_offer: null } });
    const multiline = proposal({
      response: { messages: ['uno\ndos\ntres\ncuatro\ncinco'], call_offer: null },
    });

    for (const stylisticVariant of [longer, multiline]) {
      expect(() => parseAgentATurnProposalV1(stylisticVariant, context())).not.toThrow();
      expect(BackendAgentATurnProposalV1Schema.safeParse(stylisticVariant).success).toBe(true);
    }
  });

  it('treats question count and call-invitation phrasing as writing guidance', () => {
    const callQuestion = proposal({
      response: { messages: ['Te cuento lo principal.'], call_offer: '¿Querés que te llame?' },
    });
    const twoQuestions = proposal({
      response: { messages: ['¿Qué objetivo tenés?', '¿Partís desde cero?'], call_offer: null },
    });

    for (const stylisticVariant of [callQuestion, twoQuestions]) {
      expect(() => parseAgentATurnProposalV1(stylisticVariant, context())).not.toThrow();
      expect(BackendAgentATurnProposalV1Schema.safeParse(stylisticVariant).success).toBe(true);
    }
  });

  it('keeps conversational-shape guidance soft instead of rejecting a useful reply', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'buenas info';
    current.catalog.selected_offering = null;
    current.commercial_state.selected_offering_code = null;
    current.commercial_state.stage = 'exploring';
    current.capabilities.may_offer_call = false;

    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'browse_catalog', secondary_moves: [], vetoes: [],
        confidence: 0.82,
      },
      response: {
        messages: [
          'Buenas, ¿de qué curso querés info?',
          'Si todavía no elegiste uno, ¿qué te interesa aprender?',
        ],
        call_offer: null,
      },
      used_fact_ids: [],
    }), current);

    expect(parsed.response.messages).toEqual([
      'Buenas, de qué curso querés info?',
      'Si todavía no elegiste uno, qué te interesa aprender?',
    ]);
    expect(BackendAgentATurnProposalV1Schema.safeParse(parsed).success).toBe(true);
  });

  it('accepts a natural question as a call invitation', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['Te cuento lo principal del curso.'],
        call_offer: '¿Preferís que te llame y te lo explique mejor?',
      },
    }), context());

    expect(parsed.response.call_offer).toBe('Preferís que te llame y te lo explique mejor?');
    expect(BackendAgentATurnProposalV1Schema.safeParse(parsed).success).toBe(true);
  });

  it('does not reject payment options solely because they use two messages', () => {
    const twoBubbles = proposal({
      move: 'ask_payment_options',
      response: { messages: ['12 pagos de USD 30.', '6 pagos de USD 60.'], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(twoBubbles, context())).not.toThrow();
  });

  it('does not reject a chat preference solely because it uses two messages', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Contame por acá, por favor.';
    current.commercial_state.awaiting_reply = 'call_or_chat';
    const twoBubbles = proposal({
      move: 'continue_by_chat',
      response: { messages: ['Claro, seguimos por acá.', 'Te cuento lo principal.'], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(twoBubbles, current)).not.toThrow();
  });

  it('does not reject a detailed explanation solely because it uses one message', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Contame en detalle qué voy a aprender y cómo se cursa.';
    current.commercial_state.call_preference = 'chat';
    current.commercial_state.call_offer_status = 'declined';
    current.commercial_state.call_offer_count = 1;
    current.capabilities.may_offer_call = false;
    const oneBubble = proposal({
      response: { messages: ['Te cuento todo el programa en un único bloque.'], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(oneBubble, current)).not.toThrow();
  });

  it('does not discard a detailed explanation when the suggested reminder is missing', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Contame en detalle qué incluye el curso.';
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    const missingReminder = proposal({
      response: {
        messages: ['Primero, qué vas a aprender.', 'Después, cómo se cursa.'],
        call_offer: null,
      },
    });

    expect(() => parseAgentATurnProposalV1(missingReminder, current)).not.toThrow();
  });

  it.each([
    ['price objection', 'Me parece caro y se me va del presupuesto.'],
    ['several questions', 'Cuanto dura? Que incluye? Se cursa online?'],
    ['indecision', 'No se si elegir Redes Informaticas o Reparacion de PC.'],
    ['details request', 'Contame en detalle que incluye el curso.'],
    ['pre-payment friction', 'Antes de pagar necesito pensarlo un poco mas.'],
  ])('allows a contextual second call offer without requiring a rewrite for %s', (_reason, customerText) => {
    const current = context();
    current.customer.display_name = 'Lucia';
    current.turn.batch_messages[0].text = customerText;
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    current.commercial_state.awaiting_reply = 'none';
    const missingReminder = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Respondo la consulta y seguimos desde ahi.'], call_offer: null },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: missingReminder,
      context: current,
      planned_fact_ids: missingReminder.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000009',
    })?.rejections ?? []).not.toContainEqual({ code: 'CALL_OFFER_REQUIRED', subject: 'call_offer' });
  });

  it('does not force a second call offer before final intake', () => {
    const current = context();
    current.customer.display_name = 'Lucia';
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    current.commercial_state.selected_payment_plan = 'monthly_6';
    current.commercial_state.stage = 'plan_selected';
    current.commercial_state.awaiting_reply = 'payment_confirmation';
    current.capabilities.intake_missing = ['apellido', 'correo', 'telefono'];
    current.turn.batch_messages[0].text = 'El plan de seis cuotas me sirve.';
    const asksForFinalData = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['Para dejarlo listo necesito tu apellido, correo y telefono.'],
        call_offer: null,
      },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: asksForFinalData,
      context: current,
      planned_fact_ids: asksForFinalData.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000010',
    })?.rejections ?? []).not.toContainEqual({ code: 'CALL_OFFER_REQUIRED', subject: 'call_offer' });
  });

  it('allows but does not force a later reminder after a prior soft chat preference', () => {
    const current = context();
    current.customer.display_name = 'Lucia';
    current.turn.batch_messages[0].text = 'Ahora tengo varias dudas sobre el contenido y la modalidad.';
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    current.commercial_state.call_preference = 'chat';
    current.commercial_state.awaiting_reply = 'none';
    const missingReminder = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Te aclaro las dudas por aqui.'], call_offer: null },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: missingReminder,
      context: current,
      planned_fact_ids: missingReminder.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000011',
    })?.rejections ?? []).not.toContainEqual({ code: 'CALL_OFFER_REQUIRED', subject: 'call_offer' });
  });

  it.each([
    ['accepted offer', { call_offer_status: 'accepted' as const, call_preference: 'call' as const, stage: 'handoff' as const }, true, 'Tengo otra duda.'],
    ['explicit rejection', { call_offer_status: 'declined' as const, call_preference: 'declined' as const }, false, 'No me llames, tengo otra duda.'],
    ['opt-out', { call_offer_status: 'offered' as const }, false, 'No quiero recibir mas mensajes.'],
    ['handoff', { call_offer_status: 'offered' as const, stage: 'handoff' as const }, true, 'Tengo otra duda.'],
    ['direct purchase', { call_offer_status: 'offered' as const }, true, 'Quiero comprar ahora, mandame el link de pago.'],
    ['two offers already made', { call_offer_status: 'offered' as const, call_offer_count: 2 as const }, true, 'Tengo varias dudas.'],
  ])('does not require another call offer after %s', (_label, stateOverride, mayOfferCall, customerText) => {
    const current = context();
    current.customer.display_name = 'Lucia';
    current.turn.batch_messages[0].text = customerText;
    Object.assign(current.commercial_state, {
      call_offer_count: 1,
      awaiting_reply: 'none',
      ...stateOverride,
    });
    current.capabilities.may_offer_call = mayOfferCall;
    const noReminder = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Seguimos con lo que necesitas.'], call_offer: null },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: noReminder,
      context: current,
      planned_fact_ids: noReminder.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000012',
    })?.rejections ?? []).not.toContainEqual({ code: 'CALL_OFFER_REQUIRED', subject: 'call_offer' });
  });

  it('allows a model-authored invitation embedded in the narrative when it is not duplicated', () => {
    const current = context();
    current.customer.display_name = 'Lucia';
    current.turn.batch_messages[0].text = 'Contame en detalle que incluye.';
    current.commercial_state.call_offer_count = 0;
    current.commercial_state.call_offer_status = 'offered';
    current.commercial_state.awaiting_reply = 'none';
    const embeddedReminder = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['Te explico el contenido. Si quieres, tambien podemos verlo en una llamada.'],
        call_offer: null,
      },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: embeddedReminder,
      context: current,
      planned_fact_ids: embeddedReminder.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000013',
    })).toBeNull();
  });

  it('refuses a second proactive invitation once one was made (owner rule 2026-12-16)', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Contame en detalle que incluye.';
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    const second = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Te explico el contenido. Si quieres, tambien podemos verlo en una llamada.'], call_offer: null },
    }), current);
    expect(validateAgentATurnProposalV1({
      proposal: second, context: current, planned_fact_ids: second.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000013',
    })?.rejections).toContainEqual({ code: 'CALL_BUDGET_EXHAUSTED', subject: 'call_offer' });
  });

  it('does not extract or rewrite a natural reminder authored inside the messages', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Contame en detalle qué voy a aprender y cómo se cursa.';
    current.commercial_state.call_offer_count = 1;
    const collapsed = proposal({
      response: {
        messages: [
          'Redes Informáticas tiene 16 clases online. Vas a conocer cómo funcionan las redes. También vas a reconocer los dispositivos que las componen.',
          'Recordá que puedo llamarte y aclararte todos los detalles de Redes Informáticas, si gustás.',
        ],
        call_offer: null,
      },
    });

    const parsed = parseAgentATurnProposalV1(collapsed, current);

    expect(parsed.response.messages).toHaveLength(2);
    expect(parsed.response.messages.join(' ')).toContain(
      'Redes Informáticas tiene 16 clases online. Vas a conocer cómo funcionan las redes.',
    );
    expect(parsed.response.messages[1]).toBe(
      'Recordá que puedo llamarte y aclararte todos los detalles de Redes Informáticas, si gustás.',
    );
    expect(parsed.response.call_offer).toBeNull();
  });

  it('does not reject a direct duration answer solely because it exceeds the preferred length', () => {
    const current = context();
    current.turn.batch_messages[0].text = '¿Cuánto dura el curso?';
    current.commercial_state.call_preference = 'chat';
    current.capabilities.may_offer_call = false;
    const oversized = proposal({
      response: { messages: ['x'.repeat(181)], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(oversized, current)).not.toThrow();
  });

  it('does not reject a next-step answer solely because it exceeds the preferred length', () => {
    const current = context();
    current.turn.batch_messages[0].text = '¿Cuál sería el siguiente paso para conocerlo mejor?';
    current.commercial_state.call_preference = 'chat';
    current.capabilities.may_offer_call = false;
    const oversized = proposal({
      response: { messages: ['x'.repeat(181)], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(oversized, current)).not.toThrow();
  });

  it('does not reject a starting-from-zero reply solely because it exceeds the preferred length', () => {
    const current = context();
    current.turn.batch_messages[0].text = 'Empiezo desde cero.';
    current.commercial_state.call_preference = 'chat';
    current.capabilities.may_offer_call = false;
    const oversized = proposal({
      response: { messages: ['x'.repeat(181)], call_offer: null },
    });

    expect(() => parseAgentATurnProposalV1(oversized, current)).not.toThrow();
  });

  it('does not discard a useful initial reply solely because it includes a diagnostic question', () => {
    const mixedTurn = proposal({
      response: {
        messages: ['Te cuento el curso. ¿Partís desde cero?'],
        call_offer: 'Si querés, puedo llamarte y explicarte más.',
      },
    });

    expect(() => parseAgentATurnProposalV1(mixedTurn, context())).not.toThrow();
  });

  it('recognizes an unsupported beginner-level assertion without rejecting a diagnostic question', () => {
    expect(assertsUnsupportedPrerequisitesV1(
      'Si partís desde cero, este nivel es el punto de partida para quienes no tienen conocimientos previos.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      'Es el punto de partida para quienes no tienen conocimientos previos.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      'El curso está pensado justamente para quienes empiezan desde cero.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      'El curso está pensado para que aprendas desde la base, paso a paso.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      'El curso está pensado para que aprendas desde lo básico.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      'Maquillaje Profesional está pensado justamente para empezar desde cero.',
    )).toBe(true);
    expect(assertsUnsupportedPrerequisitesV1(
      '¿Tenés conocimientos previos o partís desde cero?',
    )).toBe(false);
  });

  it('leaves the timing of an optional call invitation to the conversational model', () => {
    expect(buildAgentABrainInstructionsV1(context())).toContain(
      'Nunca va temprano: ofrécela sólo cuando el cliente la pide, o como un escalón tardío de la negociación',
    );
    expect(buildAgentABrainInstructionsV1(context())).not.toContain('Por iniciativa propia, ofrécela');
  });

  it('does not renew a call invitation merely because the customer changes course', () => {
    expect(buildAgentABrainInstructionsV1(context())).toContain(
      'la segunda necesita un motivo nuevo',
    );
  });

  it.each(['exact', 'ambiguous'] as const)(
    'does not add catalog-resolution choreography for a %s match', (resolution) => {
      const current = context();
      current.catalog.resolution = resolution;

      expect(buildAgentABrainInstructionsV1(current)).not.toContain('<current_catalog_resolution>');
    },
  );

  it.each(['USD 360', 'USD 360.0', 'USD 360.00', 'USD 360,00'])(
    'accepts equivalent zero cents without rejecting an authorized total: %s', (total) => {
      const ctx = context();
      ctx.capabilities.may_offer_call = false; // Monetary normalization, no call capability.
      const priceId = 'payment:redes-informaticas:monthly_12:price:v1';
      ctx.catalog.selected_offering!.facts.push({ id: priceId, kind: 'payment_plan_price', value: 'USD 360.00' });
      const parsed = parseAgentATurnProposalV1(proposal({
        response: { messages: [`Son 12 pagos mensuales de USD 30, total ${total}.`] },
        used_fact_ids: [priceId, ctx.catalog.payment_plans[0].fact_id],
      }), ctx);
      expect(validateAgentATurnProposalV1({
        proposal: parsed, context: ctx, planned_fact_ids: parsed.used_fact_ids,
        rejection_id: '00000000-0000-4000-8000-000000000001',
      })).toBeNull();
    },
  );

  it.each([
    'cuesta USD 360',
    'sale USD 360',
    'vale USD 360',
  ])('accepts an affirmative natural predicate before an authorized price: %s', (naturalPrice) => {
    const ctx = context();
    const priceId = 'payment:redes-informaticas:monthly_12:price:v1';
    ctx.catalog.selected_offering!.facts.push({ id: priceId, kind: 'payment_plan_price', value: 'USD 360.00' });
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: [`El diplomado ${naturalPrice}.`] }, used_fact_ids: [priceId],
    }), ctx);
    expect(validateAgentATurnProposalV1({
      proposal: parsed, context: ctx, planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000001',
    })).toBeNull();
  });

  describe('an amount the customer wrote in the current message', () => {
    const validateFor = (customerText: string, reply: string) => {
      const ctx = context();
      ctx.turn.batch_messages = [{ id: 'current', text: customerText }];
      const parsed = parseAgentATurnProposalV1(proposal({ response: { messages: [reply] } }), ctx);
      return validateAgentATurnProposalV1({
        proposal: parsed, context: ctx, planned_fact_ids: parsed.used_fact_ids,
        rejection_id: '00000000-0000-4000-8000-000000000001',
      });
    };
    const priceRejection = { code: 'FACT_VALUE_MISMATCH', subject: 'price' };

    it('may be denied', () => {
      expect(validateFor('Me dan detalles sobre el plan de USD 25?', 'El plan de USD 25 no existe.')?.rejections ?? [])
        .not.toContainEqual(priceRejection);
    });
    it('may not be affirmed', () => {
      expect(validateFor('Me dan detalles sobre el plan de USD 25?', 'Ofrecemos un plan de USD 25.')?.rejections)
        .toContainEqual(priceRejection);
    });
    it('may not be denied when the customer did not write it', () => {
      expect(validateFor('Contame sobre Redes', 'El plan de USD 25 no existe.')?.rejections)
        .toContainEqual(priceRejection);
    });
  });

  it.each(['USD 361', 'USD 360.01', 'EUR 360', 'USD 36000', 'USD 360.000',
    'USD 360,000', 'USD 360,001', 'no cuesta USD 360'])(
    'still rejects a different amount, currency or negated price: %s', (total) => {
      const ctx = context();
      const priceId = 'payment:redes-informaticas:monthly_12:price:v1';
      ctx.catalog.selected_offering!.facts.push({ id: priceId, kind: 'payment_plan_price', value: 'USD 360.00' });
      const parsed = parseAgentATurnProposalV1(proposal({
        response: { messages: [`Total: ${total}.`] }, used_fact_ids: [priceId],
      }), ctx);
      expect(validateAgentATurnProposalV1({
        proposal: parsed, context: ctx, planned_fact_ids: parsed.used_fact_ids,
        rejection_id: '00000000-0000-4000-8000-000000000001',
      })?.rejections).toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'price' });
    },
  );

  it('parses a natural multi-message proposal against authorized facts and memories', () => {
    expect(parseAgentATurnProposalV1(proposal(), context()).response.messages).toHaveLength(2);
  });

  it('preserves a two-message sequence and separate invitation', () => {
    const threePartTurn = proposal({
      response: {
        messages: ['Primera idea.', 'Segunda idea.'],
        call_offer: 'Recordá que puedo llamarte y aclararte todo mejor, si gustás.',
      },
    });

    const parsed = parseAgentATurnProposalV1(threePartTurn, context());
    expect(parsed.response).toEqual({
      messages: ['Primera idea.', 'Segunda idea.'],
      call_offer: 'Recordá que puedo llamarte y aclararte todo mejor, si gustás.',
    });
    expect(BackendAgentATurnProposalV1Schema.safeParse(parsed).success).toBe(true);
    expect(BackendAgentATurnProposalV1Schema.safeParse(threePartTurn).success).toBe(true);
  });

  it('does not treat a changed reply as an exact duplicate solely for repeating a greeting', () => {
    // Authority: AGENTS.md lines 25-27 reserve conversational quality to Agent A.
    const current = context();
    current.customer.display_name = 'Thiago';
    current.capabilities.may_offer_call = false;
    current.turn.batch_messages[0].text = 'Thiago me llamo';
    current.turn.recent_turns = [{
      id: 'prior-agent',
      direction: 'outbound',
      content: '¡Buenas tardes! Soy el asistente virtual de StudyX. ¿Cómo te llamás?',
    }];
    const parsed = parseAgentATurnProposalV1(proposal({
      response: {
        messages: ['¡Buenas tardes, Thiago! Soy el asistente virtual de StudyX. ¿En qué curso te puedo ayudar hoy?'],
        call_offer: null,
      },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000003',
    })?.rejections.filter((reason) => reason.code === 'REPEATED_AGENT_REPLY') ?? []).toEqual([]);
  });

  it('does not force a second call reminder on a repeated course question', () => {
    const current = context();
    current.commercial_state.call_offer_count = 1;
    current.commercial_state.call_offer_status = 'offered';
    current.turn.batch_messages[0].text = '¿Cuánto dura Redes Informáticas?';
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Te cuento cuánto dura.'], call_offer: null },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000004',
    })).toBeNull();
  });

  it('accepts a canonical selected course without requiring its name in model-authored prose', () => {
    const current = context();
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'select_course', secondary_moves: [], vetoes: [],
        course_reference: 'redes-informaticas', confidence: 0.95,
      },
      response: { messages: ['Te cuento las clases y la modalidad.'], call_offer: 'Si querés, puedo llamarte.' },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000004',
    })).toBeNull();
  });

  it('still rejects an unknown structured course reference without imposing customer wording', () => {
    const current = context();
    const parsed = parseAgentATurnProposalV1(proposal({ response: {
      messages: ['Seguimos con esa opción.'], call_offer: 'Si querés, puedo llamarte.',
    } }), current);
    const unresolved = { ...parsed, move: { ...parsed.move, move: 'select_course' as const, course_reference: 'unknown_course' } };
    expect(validateAgentATurnProposalV1({ proposal: unresolved, context: current,
      planned_fact_ids: parsed.used_fact_ids, rejection_id: '00000000-0000-4000-8000-000000000004' })?.rejections
    ).toContainEqual({ code: 'COURSE_NOT_RESOLVED', subject: 'course_reference' });
  });

  it('pone la orden de reparación después del contexto y prohíbe repetir valores rechazados', () => {
    const instructions = buildAgentABrainInstructionsV1({
      ...context(),
      turn_rejection: {
        schema_version: 1,
        rejection_id: '00000000-0000-4000-8000-000000000001',
        attempt: 1,
        rejections: [{ code: 'FACT_VALUE_MISMATCH', subject: 'price' }],
        authorized_alternatives: {
          fact_ids: [],
          actions: ['none'],
          missing_information: ['course_selection'],
        },
      },
    });
    const repairDirective = 'Use authorized fact values or omit unsupported claims.';

    expect(instructions).toContain(repairDirective);
    expect(instructions.lastIndexOf(repairDirective))
      .toBeGreaterThan(instructions.lastIndexOf('</authorized_context>'));
    expect(instructions).toContain("preserving the customer's intent");
  });

  it('reports only the safe schema path and issue code for a root contract failure', () => {
    expect(() => parseAgentATurnProposalV1(proposal({ unexpected: true }), context()))
      .toThrowError(expect.objectContaining({
        code: 'BRAIN_INVALID_SCHEMA',
        detail: 'root:unrecognized_keys',
      }));
  });

  it('drops semantically inapplicable optional references emitted by the structured provider', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'select_course',
        secondary_moves: [],
        vetoes: [],
        course_reference: 'Redes Informáticas',
        area_reference: 'Tecnología',
        payment_plan: null,
        confidence: 0.95,
      },
    }), context());

    expect(parsed.move).toMatchObject({
      move: 'select_course',
      course_reference: 'redes-informaticas',
    });
    expect(parsed.move).not.toHaveProperty('area_reference');
    expect(parsed.move).not.toHaveProperty('payment_plan');
  });

  it('normalizes an exact visible display name to its canonical code and authorizes its name fact', () => {
    const ctx = context() as AgentAContextV1 & {
      catalog: AgentAContextV1['catalog'] & {
        available_offerings: Array<{
          code: string;
          fact_id: string;
          display_name: string;
          area_code: string | null;
        }>;
      };
    };
    ctx.catalog.selected_offering = null;
    ctx.catalog.candidate_offerings = [];
    ctx.catalog.available_offerings = [{
      code: 'fotografia_profesional',
      fact_id: 'offering:fotografia_profesional:name:v1',
      display_name: 'Fotografía Profesional',
      area_code: 'emprendedores',
    }];

    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'select_course',
        secondary_moves: [],
        vetoes: [],
        course_reference: 'Fotografía Profesional',
        confidence: 0.99,
      },
      used_fact_ids: ['offering:fotografia_profesional:name:v1'],
    }), ctx);

    expect(parsed.move.course_reference).toBe('fotografia_profesional');
    expect(parsed.used_fact_ids).toEqual(['offering:fotografia_profesional:name:v1']);
  });

  it('keeps both safe prose and unresolved course-selection evidence for the effect boundary', () => {
    const ctx = context() as AgentAContextV1 & {
      catalog: AgentAContextV1['catalog'] & {
        available_offerings: Array<{
          code: string;
          fact_id: string;
          display_name: string;
          area_code: string | null;
        }>;
      };
    };
    ctx.catalog.selected_offering = null;
    ctx.catalog.candidate_offerings = [];
    ctx.catalog.available_offerings = [{
      code: 'ingles_1',
      fact_id: 'offering:ingles_1:name:v1',
      display_name: 'Inglés 1',
      area_code: 'idiomas',
    }];

    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'select_course',
        secondary_moves: [],
        vetoes: [],
        course_reference: 'Medicina',
        confidence: 0.99,
      },
      used_fact_ids: [],
    }), ctx);

    expect(parsed.response.messages).toEqual([
      'Te cuento sobre el curso.',
      'Lo buscás para trabajar o para formación personal?',
    ]);
    expect(parsed.move.move).toBe('select_course');
    expect(parsed.move.course_reference).toBe('Medicina');
  });

  it('removes duplicate secondary moves and vetoes without adding authority', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'ask_course_information',
        secondary_moves: ['ask_course_information', 'continue_by_chat', 'continue_by_chat'],
        vetoes: ['call', 'call'],
        course_reference: 'Redes Informáticas',
        confidence: 0.95,
      },
    }), context());

    expect(parsed.move.secondary_moves).toEqual(['continue_by_chat']);
    expect(parsed.move.vetoes).toEqual(['call']);
  });

  it('normalizes only a known compact move enum into the closed move contract', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      move: 'ask_payment_options',
      response: { messages: ['Te cuento las opciones de pago.'], call_offer: null },
    }), context());

    expect(parsed.move).toEqual({
      schema_version: 1,
      move: 'ask_payment_options',
      secondary_moves: [],
      vetoes: [],
      confidence: 1,
    });
    expect(() => parseAgentATurnProposalV1(proposal({ move: 'invented_move' }), context()))
      .toThrowError(expect.objectContaining({ code: 'BRAIN_INVALID_SCHEMA' }));
  });

  it('preserves natural sales prose when every commercial value cites an authorized fact', () => {
    const natural = 'Puedes estudiar Redes Informáticas con nosotros. Te acompaño a ver si encaja con lo que buscas.';
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: { messages: [natural, 'Quieres que te cuente cómo se cursa?'] },
        used_fact_ids: ['offering:redes-informaticas:name:v1'],
      }), context()),
      context: context(),
      response_goal: 'explain_selected_course',
      planned_fact_ids: ['offering:redes-informaticas:name:v1'],
    });

    expect(composition.narrative).toEqual({
      opening: natural,
      explanation: 'Quieres que te cuente cómo se cursa?',
      next_question: null,
    });
    expect(composition.used_fact_ids).toEqual(['offering:redes-informaticas:name:v1']);
  });

  it('keeps a natural call invitation separate so the authoritative planner can allow it', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: ['Redes Informáticas puede ser una buena opción para lo que buscás.'],
          call_offer: 'Si te sirve, podemos coordinar una llamada breve; si no, seguimos por acá.',
        },
      }), context()),
      context: context(),
      response_goal: 'explain_selected_course',
      planned_fact_ids: ['offering:redes-informaticas:name:v1'],
    });

    expect(composition.narrative.opening).toContain('buena opción');
    expect(composition.call_offer).toContain('seguimos por acá');
  });

  it('preserves ordinary sales help without making an unsupported availability claim', () => {
    const natural = 'Puedo ayudarte a encontrar la opción que mejor encaje con tu objetivo.';
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        move: {
          schema_version: 1, move: 'browse_catalog', secondary_moves: [], vetoes: [], confidence: 0.95,
        },
        response: { messages: [natural] },
        used_fact_ids: [],
      }), context()),
      context: context(),
      response_goal: 'guide_area_choice',
      planned_fact_ids: [],
    });

    expect(composition.narrative.opening).toBe(natural);
  });

  it.each([
    {
      label: 'one concise recommendation',
      messages: ['Por lo que me contaste, te recomiendo Redes Informáticas. Avancemos con esa opción.'],
      usedFactIds: ['offering:redes-informaticas:name:v1'],
      callOffer: null,
    },
    {
      label: 'two distinct conversational ideas',
      messages: [
        'Redes Informáticas encaja bien con tu objetivo de buscar trabajo.',
        'Te acompaño a revisar lo importante para que puedas decidir con tranquilidad.',
      ],
      usedFactIds: ['offering:redes-informaticas:name:v1'],
      callOffer: null,
    },
    {
      label: 'two useful messages for a price objection',
      messages: [
        'Entiendo que el precio pesa.',
        'La alternativa disponible es 12 pagos mensuales de USD 30, para mantener una cuota más cómoda.',
      ],
      usedFactIds: ['payment:redes-informaticas:monthly_12:label:v1'],
      callOffer: null,
    },
    {
      label: 'natural model-authored call invitation',
      messages: ['Te cuento lo principal de Redes Informáticas y resolvemos tus dudas.'],
      usedFactIds: ['offering:redes-informaticas:name:v1'],
      callOffer: 'Si te resulta más cómodo, puedo llamarte y explicártelo con más detalle.',
    },
  ])('accepts safe free-form sales prose without stylistic veto: $label', ({
    messages,
    usedFactIds,
    callOffer,
  }) => {
    const current = context();
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages, call_offer: callOffer },
      used_fact_ids: usedFactIds,
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: usedFactIds,
      rejection_id: '00000000-0000-4000-8000-000000000097',
    })).toBeNull();
  });

  // Antes se exigía rechazar esta frase. El backend, en cambio, ya la
  // autorizaba como guía genérica de catálogo: el ADK era MÁS estricto que la
  // frontera autoritativa y mataba lenguaje de venta corriente. Con la verdad
  // comercial verificada por valor en el backend, orientar sin afirmar un
  // hecho del catálogo es exactamente lo que el modelo debe poder hacer.
  it('allows generic guidance that orients without asserting a catalog fact', () => {
    const genericAvailability = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1, move: 'browse_catalog', secondary_moves: [], vetoes: [], confidence: 0.95,
      },
      response: {
        messages: ['Sí, tenemos varias opciones y te ayudo a encontrar la que mejor encaje con tu objetivo.'],
        call_offer: null,
      },
      used_fact_ids: [],
      used_memory_ids: [],
    }), context());

    expect(validateAgentATurnProposalV1({
      proposal: genericAvailability,
      context: context(),
      planned_fact_ids: [],
      rejection_id: '00000000-0000-4000-8000-000000000099',
    })).toBeNull();
  });

  it('allows an availability statement only when it names and cites the authorized course', () => {
    const authorized = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Podés estudiar Redes Informáticas con nosotros.'], call_offer: null },
      used_fact_ids: ['offering:redes-informaticas:name:v1'],
    }), context());

    expect(validateAgentATurnProposalV1({
      proposal: authorized,
      context: { ...context(), capabilities: { ...context().capabilities, may_offer_call: false } },
      planned_fact_ids: ['offering:redes-informaticas:name:v1'],
      rejection_id: '00000000-0000-4000-8000-000000000098',
    })).toBeNull();
  });

  it('prunes an unauthorized commercial value while preserving the safe model prose', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: [
            'Podemos estudiar de forma virtual.',
            'Podemos revisar juntos lo que más te importa.',
          ],
        },
      }), context()),
      context: context(),
      response_goal: 'explain_selected_course',
      planned_fact_ids: [
        'offering:redes-informaticas:name:v1',
        'offering:redes-informaticas:description:v1',
      ],
    });

    expect(composition.narrative).toEqual({
      opening: 'Podemos revisar juntos lo que más te importa.',
      explanation: null,
      next_question: null,
    });
    expect(composition.used_fact_ids).toEqual(['offering:redes-informaticas:name:v1']);
  });

  it('uses contextual value-free copy when every model message is unsafe', () => {
    const unsafeProposal = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Redes Informáticas dura 10 meses.'] },
    }), context());

    const firstOffer = buildSafeAgentABrainCompositionV1({
      proposal: unsafeProposal,
      context: context(),
      response_goal: 'explain_selected_course',
      planned_fact_ids: [],
    });
    const secondOffer = buildSafeAgentABrainCompositionV1({
      proposal: unsafeProposal,
      context: {
        ...context(),
        identity: null,
    commercial_state: { ...context().commercial_state, call_offer_count: 1 },
      },
      response_goal: 'explain_selected_course',
      planned_fact_ids: [],
    });
    const chatContinuation = buildSafeAgentABrainCompositionV1({
      proposal: unsafeProposal,
      context: {
        ...context(),
        identity: null,
    commercial_state: {
          ...context().commercial_state,
          call_preference: 'chat',
          call_offer_status: 'declined',
          call_offer_count: 2,
        },
      },
      response_goal: 'continue_course_advice',
      planned_fact_ids: [],
    });

    expect(firstOffer.narrative.opening).not.toBe(secondOffer.narrative.opening);
    expect(secondOffer.narrative.opening).not.toBe(chatContinuation.narrative.opening);
    for (const composition of [firstOffer, secondOffer, chatContinuation]) {
      expect(composition.narrative.opening).not.toMatch(/Redes|10 meses|https?:\/\//iu);
    }
  });

  it('asks the customer directly when unsafe copy is filtered from call availability', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: { messages: ['Redes Informáticas dura 10 meses.'] },
      }), context()),
      context: context(),
      response_goal: 'confirm_call_availability',
      planned_fact_ids: [],
    });

    expect(composition.narrative.opening).toBe(
      'Perfecto. Te viene bien que te llamemos ahora?',
    );
    expect(composition.narrative.opening).not.toMatch(/pregunta con naturalidad/iu);
  });

  it('rejects model-authored URLs/placeholders but only drops unknown audit ids', () => {
    expect(() => parseAgentATurnProposalV1(proposal({
      response: { messages: ['Pagá en https://buy.stripe.com/model-link'] },
    }), context())).toThrowError(expect.objectContaining({ code: 'BRAIN_INVALID_SCHEMA' }));
    expect(() => parseAgentATurnProposalV1(proposal({
      response: { messages: ['El próximo inicio es {{FECHA}}.'] },
    }), context())).toThrowError(expect.objectContaining({ code: 'BRAIN_INVALID_SCHEMA' }));
    expect(parseAgentATurnProposalV1(
      proposal({ used_fact_ids: ['fact-not-supplied'] }), context(),
    ).used_fact_ids).toEqual([]);
    expect(parseAgentATurnProposalV1(
      proposal({ used_memory_ids: ['memory-not-supplied'] }), context(),
    ).used_memory_ids).toEqual([]);
  });

  it('drops only an unsafe secondary message so the backend can materialize an authorized link', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      response: {
        messages: [
          'Perfecto, te comparto el paso autorizado.',
          'Usá https://example.invalid/model-authored-link',
        ],
      },
    }), context());

    expect(parsed.response.messages).toEqual([
      'Perfecto, te comparto el paso autorizado.',
    ]);
  });

  it('uses safe value-free copy when an authorized link turn contains only a model URL', () => {
    const linkContext = {
      ...context(),
      identity: null,
    commercial_state: {
        ...context().commercial_state,
        selected_payment_plan: 'monthly_12' as const,
      },
      capabilities: {
        ...context().capabilities,
        may_send_payment_link: true,
        intake_status: 'known' as const,
        authorized_payment_plan: 'monthly_12' as const,
        intake_missing: [],
      },
    };
    const parsed = parseAgentATurnProposalV1(proposal({
      move: {
        schema_version: 1,
        move: 'request_payment_link',
        secondary_moves: [],
        vetoes: [],
        payment_plan: 'monthly_12',
        confidence: 0.98,
      },
      response: { messages: ['https://example.invalid/model-authored-link'] },
      proposed_action: {
        type: 'send_payment_link',
        offering_code: 'redes-informaticas',
        payment_plan: 'monthly_12',
      },
    }), linkContext);

    expect(parsed.response.messages).toHaveLength(1);
    expect(parsed.response.messages[0]).not.toMatch(/https?:\/\//u);
  });

  it('leaves a paraphrased payment amount to the canonical assembler', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        move: {
          schema_version: 1,
          move: 'select_payment_plan',
          secondary_moves: [],
          vetoes: [],
          payment_plan: 'monthly_12',
          confidence: 0.98,
        },
        response: {
          messages: ['Perfecto, elegiste 12 cuotas de USD 30.'],
          call_offer: null,
        },
      }), context()),
      context: context(),
      response_goal: 'confirm_selected_plan',
      planned_fact_ids: [],
    });

    expect(composition.narrative.opening).toBe(
      'Queda registrada tu elección. Avísame cuando quieras avanzar.',
    );
    expect(composition.narrative.opening).not.toMatch(/USD|30|cuotas/iu);
  });

  it('answers an unsupported prerequisite question from the absence of a canonical fact', () => {
    const prerequisiteContext = context();
    prerequisiteContext.catalog.selected_offering!.facts.push(
      { id: 'offering:redes-informaticas:duration:v1', kind: 'offering_duration', value: '16 clases' },
      { id: 'offering:redes-informaticas:modality:v1', kind: 'offering_modality', value: 'online' },
    );
    prerequisiteContext.turn.batch_messages[0] = {
      ...prerequisiteContext.turn.batch_messages[0],
      text: '¿Cuántas clases tiene y qué necesito saber antes de empezar?',
    };
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: [
            'No necesitás conocimientos previos.\n\nPodés empezar desde cero.',
            'La modalidad es online.',
          ],
          call_offer: null,
        },
        used_fact_ids: [
          'offering:redes-informaticas:name:v1',
          'offering:redes-informaticas:duration:v1',
          'offering:redes-informaticas:modality:v1',
        ],
      }), prerequisiteContext),
      context: prerequisiteContext,
      response_goal: 'explain_selected_course',
      planned_fact_ids: [
        'offering:redes-informaticas:name:v1',
        'offering:redes-informaticas:duration:v1',
        'offering:redes-informaticas:modality:v1',
      ],
    });

    expect(composition.narrative.opening).toBe(
      'Los requisitos previos no están especificados en la información confirmada.',
    );
    expect(JSON.stringify(composition)).not.toMatch(/desde cero|no necesitás/iu);
    expect(composition.used_fact_ids).toEqual([
      'offering:redes-informaticas:name:v1',
      'offering:redes-informaticas:duration:v1',
    ]);
  });

  it('answers with a concise prerequisite statement when the canonical description confirms it', () => {
    const prerequisiteContext = context();
    prerequisiteContext.catalog.selected_offering!.facts.push({
      id: 'offering:redes-informaticas:description:v1',
      kind: 'offering_description',
      value: 'Es un curso introductorio, que no requiere conocimientos previos, y explica las bases.',
    });
    prerequisiteContext.turn.batch_messages[0] = {
      ...prerequisiteContext.turn.batch_messages[0],
      text: '¿Necesito conocimientos previos?',
    };

    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: { messages: ['No requiere conocimientos previos.'], call_offer: null },
        used_fact_ids: [
          'offering:redes-informaticas:name:v1',
          'offering:redes-informaticas:description:v1',
        ],
      }), prerequisiteContext),
      context: prerequisiteContext,
      response_goal: 'explain_selected_course',
      planned_fact_ids: [
        'offering:redes-informaticas:name:v1',
        'offering:redes-informaticas:description:v1',
      ],
    });

    expect(composition.narrative.opening).toBe('No requiere conocimientos previos.');
    expect(composition.used_fact_ids).toContain(
      'offering:redes-informaticas:description:v1',
    );
  });

  it('rejects inferred syllabus examples absent from the authorized course facts', () => {
    const current = context();
    current.capabilities.may_offer_call = false;
    current.catalog.selected_offering!.facts.push({
      id: 'offering:redes-informaticas:description:v1',
      kind: 'offering_description',
      value: 'Una formación para fortalecer habilidades de liderazgo.',
    });
    const parsed = parseAgentATurnProposalV1(proposal({
      response: {
        messages: [
          'La formación fortalece tus habilidades de liderazgo.',
          'Vas a trabajar toma de decisiones y gestión de personas.',
        ],
        call_offer: null,
      },
      used_fact_ids: [
        'offering:redes-informaticas:name:v1',
        'offering:redes-informaticas:description:v1',
      ],
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000005',
    })?.rejections).toContainEqual({
      code: 'FACT_VALUE_MISMATCH',
      subject: 'inferred_course_detail',
    });
  });

  it.each([
    'Al ser online, podés avanzar a tu ritmo.',
    'Al ser online, podés avanzar con las clases desde donde estés.',
  ])('rejects inferred study flexibility absent from authorized facts: %s', (message) => {
    const current = context();
    current.capabilities.may_offer_call = false;
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: [message], call_offer: null },
    }), current);

    expect(validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: parsed.used_fact_ids,
      rejection_id: '00000000-0000-4000-8000-000000000006',
    })?.rejections).toContainEqual({
      code: 'FACT_VALUE_MISMATCH',
      subject: 'course_logistics',
    });
  });

  it('reports exact unsupported logistics attributes for the real failed reply', () => {
    const current = context();
    current.capabilities.may_offer_call = false;
    const parsed = parseAgentATurnProposalV1(proposal({ response: {
      messages: ['Sí, es online. Son 20 clases y las haces a tu ritmo, desde cualquier lugar.'],
      call_offer: null,
    } }), current);
    const rejection = validateAgentATurnProposalV1({ proposal: parsed, context: current,
      planned_fact_ids: parsed.used_fact_ids, rejection_id: '00000000-0000-4000-8000-000000000006' });
    expect(rejection?.rejections).toEqual(expect.arrayContaining([
      { code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics.self_paced' },
      { code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics.remote_location' },
    ]));
  });

  it('allows an honest unknown logistics statement but rejects a later affirmative claim', () => {
    const current = context();
    current.capabilities.may_offer_call = false;
    const validate = (text: string) => {
      const parsed = parseAgentATurnProposalV1(proposal({ response: { messages: [text], call_offer: null } }), current);
      return validateAgentATurnProposalV1({ proposal: parsed, context: current,
        planned_fact_ids: parsed.used_fact_ids, rejection_id: '00000000-0000-4000-8000-000000000006' });
    };
    expect(validate('No tengo confirmado si las clases son a tu ritmo.')?.rejections ?? [])
      .not.toContainEqual(expect.objectContaining({ subject: 'course_logistics' }));
    expect(validate('No tengo confirmado si son grabadas, pero lo haces a tu ritmo.')?.rejections)
      .toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics.self_paced' });
  });

  it('accepts manual-verified general logistics only when the general facts are in context, never a schedule', () => {
    const validate = (text: string, withFacts: boolean) => {
      const current = context();
      current.capabilities.may_offer_call = false;
      if (withFacts) current.catalog.general_facts = STUDYX_GENERAL_FACTS_V1.map((fact) => ({ ...fact }));
      const parsed = parseAgentATurnProposalV1(proposal({ response: { messages: [text], call_offer: null } }), current);
      return validateAgentATurnProposalV1({ proposal: parsed, context: current,
        planned_fact_ids: parsed.used_fact_ids, rejection_id: '00000000-0000-4000-8000-000000000006' })?.rejections ?? [];
    };
    const claim = 'Tienes clases en vivo y clases grabadas, y avanzas a tu ritmo.';
    expect(validate(claim, false)).toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics.self_paced' });
    expect(validate(claim, true)).not.toContainEqual(expect.objectContaining({ subject: 'course_logistics' }));
    expect(validate('Las clases en vivo son todos los martes a las 19 h.', true))
      .toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'course_logistics.fixed_schedule' });
  });

  it('compacts multiline model copy before canonical assembly', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: ['Para avanzar necesito:\n- Nombre completo\n- Correo electrónico'],
          call_offer: null,
        },
      }), context()),
      context: context(),
      response_goal: 'clarify_current_step',
      planned_fact_ids: [],
    });

    expect(composition.narrative.opening).toBe(
      'Para avanzar necesito: - Nombre completo - Correo electrónico',
    );
  });

  it('does not echo a customer email from model-authored copy', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: ['Quedó registrado el correo cliente@example.test.'],
          call_offer: null,
        },
      }), context()),
      context: context(),
      response_goal: 'clarify_current_step',
      planned_fact_ids: [],
    });

    expect(composition.narrative.opening).toBe('Quedó registrado el correo tu correo.');
    expect(JSON.stringify(composition)).not.toContain('cliente@example.test');
  });

  it('keeps the model wording of an authorized payment-link response free of values and links', () => {
    const composition = buildSafeAgentABrainCompositionV1({
      proposal: parseAgentATurnProposalV1(proposal({
        response: {
          messages: [
            'Para la inscripción necesito:\n- Nombre completo\n- Correo electrónico\n- Ciudad, estado y zip code',
            'Cuando pagues, mandame una captura del comprobante.',
          ],
          call_offer: null,
        },
      }), context()),
      context: context(),
      response_goal: 'confirm_payment_link',
      planned_fact_ids: [],
    });

    // The backend owns the link and the plan; the wording of the data request
    // stays the model's, as long as it carries no URL and no commercial value.
    expect(composition.narrative.opening).toContain('Nombre completo');
    expect(composition.narrative.explanation).toContain('captura del comprobante');
    expect(JSON.stringify(composition)).not.toMatch(/https?:\/\//u);
    expect(JSON.stringify(composition)).not.toMatch(/USD/u);
  });

  it('makes one strict structured request with the required budget', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200, successBody(proposal())));
    const onProviderRequest = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateAgentATurnProposalV1({
      context: context(), apiKey: 'test-key', signal: new AbortController().signal,
      on_provider_request: onProviderRequest,
    });

    expect(result.proposal.response.messages).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onProviderRequest).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.temperature).toBe(0.2);
    expect(body.reasoning_effort).toBe('low');
    expect(body.max_completion_tokens).toBe(800);
    expect(body.response_format).toMatchObject({
      type: 'json_schema', json_schema: { name: 'studyx_agent_a_turn_proposal_v1', strict: true },
    });
    // Authority prompt:81 + authorized technical mapping: deferral stays open.
    expect(body.response_format.json_schema.schema.required).toContain('course_mentions');
    expect(body.response_format.json_schema.schema.properties.course_mentions).not.toHaveProperty('default');
    expect(body.response_format.json_schema.schema.properties.course_mentions.items.required).toEqual(['offering_code','role']);
    expect(body.response_format.json_schema.schema.properties.course_mentions.items.properties.role.enum).toEqual(['paid','bonus','paid_complement','alternative']);
    const moveSemantics = body.response_format.json_schema.schema.properties.move.properties.move.description;
    for (const expression of [
      'lo voy a pensar', 'tengo que pensarlo', 'no ahora', 'no me quiero inscribir todavía',
    ]) expect(moveSemantics).toContain(`"${expression}"`);
    expect(moveSemantics).toContain('to defer_payment');
    expect(moveSemantics).toContain('decline_purchase requires an explicit definitive refusal');
    // Acceptance 82054dd: structured observations are emitted before the internal reasoning,
    // and the contract names the budget-limit and enrollment-signal cases the model got wrong.
    const props = Object.keys(body.response_format.json_schema.schema.properties);
    expect(props.indexOf('profile_requests')).toBeLessThan(props.indexOf('turn_reasoning'));
    expect(props.indexOf('memory_candidates')).toBeLessThan(props.indexOf('turn_reasoning'));
    expect(body.response_format.json_schema.schema.properties.memory_candidates.description).toContain('"no me alcanza"');
    expect(moveSemantics).toContain('"dale, cómo me inscribo"');
  });

  it.each([400, 413])(
    'retries a rejected Groq strict schema once in JSON object mode after HTTP %s',
    async (status) => {
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(providerResponse(status, {
          error: { message: 'provider schema detail must stay private' },
        }))
        .mockResolvedValueOnce(providerResponse(200, successBody(proposal())));
      const onProviderRequest = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await generateAgentATurnProposalV1({
        context: context(), apiKey: 'test-key', signal: new AbortController().signal,
        on_provider_request: onProviderRequest,
      });

      expect(result).toMatchObject({ provider: 'groq-direct', attempt_count: 2 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onProviderRequest).toHaveBeenCalledTimes(2);
      const strictBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
      const compatibilityBody = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body));
      expect(strictBody.response_format).toMatchObject({
        type: 'json_schema', json_schema: { strict: true },
      });
      expect(compatibilityBody.response_format).toEqual({ type: 'json_object' });
      expect(compatibilityBody.messages[0].content).toContain('AgentATurnProposalV1');
    },
  );

  it('uses OpenAI structured outputs with the complete brain prompt and no Groq-only knobs', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200, responsesSuccessBody(proposal())));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateOpenAIAgentATurnProposalV1({
      context: context(), apiKey: 'openai-test-key', signal: new AbortController().signal,
      model: 'gpt-5.6-terra',
    });

    expect(result).toMatchObject({ provider: 'openai-direct', model: 'gpt-5.6-terra', attempt_count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer openai-test-key',
      'content-type': 'application/json',
    });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: 'gpt-5.6-terra',
      reasoning: { effort: 'none' },
      store: false,
      max_output_tokens: 800,
      text: {
        format: { type: 'json_schema', name: 'studyx_agent_a_turn_proposal_v1', strict: true },
      },
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body.input[0].content[0].text).toContain('<canonical_sales_behavior');
    expect(body.input[0].content[0].text).toContain('<authorized_context>');
  });

  it('uses DeepSeek Flash through the Responses API with strict structured output and thinking disabled', async () => {
    const generateWithDeepSeek = (agentABrainModule as unknown as {
      generateDeepSeekAgentATurnProposalV1?: (input: {
        context: AgentAContextV1;
        apiKey: string;
        signal: AbortSignal;
        model?: string;
      }) => Promise<{
        proposal: ReturnType<typeof parseAgentATurnProposalV1>;
        provider: string;
        model: string;
      }>;
    }).generateDeepSeekAgentATurnProposalV1;
    expect(generateWithDeepSeek).toBeTypeOf('function');

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      {
        output: [{
          type: 'message',
          content: [{ type: 'output_text', text: `\`\`\`json\n${JSON.stringify(proposal({course_mentions:[{offering_code:'redes-informaticas',role:'paid'}],response:{messages:['Redes Informáticas ofrece el contenido autorizado.']}}))}\n\`\`\`` }],
        }],
        usage: {
          input_tokens: 1_200,
          output_tokens: 180,
          total_tokens: 1_380,
          input_tokens_details: { cached_tokens: 200 },
        },
      },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const ctx = context();
    ctx.catalog.resolution = 'not_found';
    const result = await generateWithDeepSeek!({
      context: ctx, apiKey: 'deepseek-test-key', signal: new AbortController().signal,
      model: 'deepseek-v4-flash',
    });

    expect(result).toMatchObject({
      provider: 'deepseek-direct',
      model: 'deepseek-v4-flash',
      token_usage: {
        input_tokens: 1_200,
        cached_input_tokens: 200,
        output_tokens: 180,
        total_tokens: 1_380,
      },
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.deepseek.com/responses');
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer deepseek-test-key',
      'content-type': 'application/json',
    });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: 'deepseek-v4-flash',
      reasoning: { effort: 'none' },
      max_output_tokens: 1600,
      text: {
        format: { type: 'json_schema', name: 'studyx_agent_a_turn_proposal_v1' },
      },
    });
    // The provider must be able to emit the same correlation contract that
    // the resolver validates; original generations cannot claim a repair.
    expect(body.text.format.schema.properties.repair_of).toEqual({ type: 'null' });
    expect(body.text.format.schema.required).toContain('repair_of');
    expect(body.text.format.schema.required).toContain('course_mentions');
    expect(result.proposal.course_mentions).toEqual([{offering_code:'redes-informaticas',role:'paid'}]);
    expect(body.instructions).toContain('<canonical_sales_behavior');
    expect(body.input).toContain('JSON');
    expect(body.input).toContain(JSON.stringify(context().turn.batch_messages.map((message) => message.text)));
    expect(body.instructions).toContain('"resolution":"not_found"');
    expect(body.instructions).toContain('<current_catalog_resolution>');
    expect(body.instructions).toContain('did not resolve to a canonical StudyX offering');
    expect(body.instructions).toContain('Never invent or present the unresolved offering as available');
    expect(body.instructions).toContain('Choose your own natural wording');
    expect(body.instructions).not.toContain('offer up to three relevant alternatives');
    expect(body.instructions).not.toContain('ask one useful clarifying question');
    const moveProperties = body.text.format.schema.properties.move.properties;
    const responseProperties = body.text.format.schema.properties.response.properties;
    expect(body.text.format.schema.properties.used_fact_ids.maxItems).toBe(60);
    expect(responseProperties.messages.maxItems).toBe(2);
    expect(responseProperties.messages.description).toContain('One coherent reply');
    expect(responseProperties.call_offer.description).toContain('a natural question is allowed');
    expect(moveProperties.move.enum).toEqual(expect.arrayContaining([
      'report_payment',
      'ask_current_state',
      'provide_contact_details',
    ]));
    expect(moveProperties.move.description).toContain(
      'report_payment requires an explicit current-message claim that payment already happened',
    );
    expect(moveProperties.move.description).toContain(
      'select_course requires exactly one resolved canonical course_reference',
    );
    expect(moveProperties.move.description).toContain(
      'use browse_catalog when you present several courses and ask the customer to choose',
    );
    expect(moveProperties.course_reference.description).toContain(
      'required whenever move or secondary_moves includes select_course',
    );
    expect(body.instructions).toContain('On turn_rejection, continue once in your voice');
    expect(body.instructions).toContain('Read turn.batch_messages as one intervention');
    expect(body.instructions).not.toContain('control voice, rhythm and the choice of');
    expect(moveProperties.secondary_moves.items.enum).not.toContain('greeting');
    expect(moveProperties.secondary_moves.items.enum).not.toContain('unknown');
    expect(moveProperties.vetoes.description).toContain('current customer message explicitly refuses');
  });

  it.each([true,false])('exposes the exact direct acceptance identity on the real wire with creation enabled=%s', async enabled => {
    const current=context();
    current.catalog.available_offerings=[{code:'redes-informaticas',display_name:'Redes Informáticas',fact_id:'paid',area_code:'tech'},
      {code:'excel-integral',display_name:'Excel Integral',fact_id:'bonus',area_code:'tech'}];
    current.capabilities.course_bonus={enabled,max_bonus_courses:2,may_offer_bonus:enabled,status:'offer_available',package_status:'offered',
      may_schedule_checkin:false,may_request_review:false,may_accept_offer:true,may_send_promoted_payment:false,
      interest_offering_code:'redes-informaticas',promotion_code:'p',promotion_cycle_id:'11111111-1111-4111-8111-111111111111',
      offer_version:1,bonus_offerings:[],delivered_bonus_offerings:[]};
    const fetchMock=vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200,responsesSuccessBody(proposal())));
    vi.stubGlobal('fetch',fetchMock);
    await generateDeepSeekAgentATurnProposalV1({context:current,apiKey:'fixture',signal:new AbortController().signal});
    const body=JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const alternatives=body.text.format.schema.properties.proposed_action.anyOf as Array<{properties:Record<string,{enum?:unknown[]}>}>;
    if(enabled) expect(alternatives.find(a=>a.properties.type.enum?.includes('offer_course_bonus'))).toMatchObject({
      properties:{bonus_offering_code:{enum:['excel-integral']},interest_offering_code:{enum:['redes-informaticas']}}});
    else expect(alternatives.find(a=>a.properties.type.enum?.includes('offer_course_bonus'))).toBeUndefined();
    expect(alternatives.find(a=>a.properties.type.enum?.includes('accept_promotion'))).toMatchObject({
      additionalProperties:false,
      properties:{promotion_code:{enum:['p']},promotion_cycle_id:{enum:['11111111-1111-4111-8111-111111111111']},offer_version:{enum:[1]}}});
  });

  it('exposes an authorized promotion review in the real DeepSeek wire schema and parses its response', async () => {
    const current = context();
    current.catalog.available_offerings = [
      {
        code: 'redes-informaticas', fact_id: 'offering:redes-informaticas:name:v1',
        display_name: 'Redes Informáticas', area_code: 'tecnologia',
      },
      {
        code: 'marketing-digital', fact_id: 'offering:marketing-digital:name:v1',
        display_name: 'Marketing Digital', area_code: 'emprendedores',
      },
      {
        code: 'excel-integral', fact_id: 'offering:excel-integral:name:v1',
        display_name: 'Excel Integral', area_code: 'tecnologia',
      },
    ];
    current.capabilities.course_bonus = {
      status: 'review_available',
      may_schedule_checkin: false,
      may_request_review: true,
      may_accept_offer: false,
      may_send_promoted_payment: false,
      promotion_code: null,
      bonus_selection_mode: 'any_active_course',
      interest_offering_code: 'redes-informaticas',
      bonus_offerings: [],
    };
    const reviewAction = {
      type: 'request_promotion_review' as const,
      reason: 'persistent_price_objection' as const,
      bonus_offering_code: 'marketing-digital',
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal({ proposed_action: reviewAction })),
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateDeepSeekAgentATurnProposalV1({
      context: current,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const alternatives = body.text.format.schema.properties.proposed_action.anyOf;
    const actionTypes = alternatives.map((item: { properties: { type: { enum: string[] } } }) => (
      item.properties.type.enum[0]
    ));
    expect(actionTypes).toContain('request_promotion_review');
    expect(actionTypes).not.toContain('schedule_price_objection_checkin');
    expect(actionTypes).not.toContain('accept_promotion');
    expect(alternatives.find((item: { properties: { type: { enum: string[] } } }) => (
      item.properties.type.enum.includes('request_promotion_review')
    ))).toMatchObject({
      properties: {
        reason: { enum: ['persistent_price_objection'] },
        bonus_offering_code: { enum: ['marketing-digital', 'excel-integral'] },
      },
      required: ['type', 'reason', 'bonus_offering_code'],
      additionalProperties: false,
    });
    expect(result.proposal.proposed_action).toEqual(reviewAction);
  });

  it('omits an any-course promotion review when the catalog has no eligible complement', async () => {
    const current = context();
    current.catalog.available_offerings = [{
      code: 'redes-informaticas', fact_id: 'offering:redes-informaticas:name:v1',
      display_name: 'Redes Informáticas', area_code: 'tecnologia',
    }];
    current.capabilities.course_bonus = {
      status: 'review_available',
      may_schedule_checkin: false,
      may_request_review: true,
      may_accept_offer: false,
      may_send_promoted_payment: false,
      promotion_code: null,
      bonus_selection_mode: 'any_active_course',
      interest_offering_code: 'redes-informaticas',
      bonus_offerings: [],
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal()),
    ));
    vi.stubGlobal('fetch', fetchMock);

    await generateDeepSeekAgentATurnProposalV1({
      context: current,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const actionTypes = body.text.format.schema.properties.proposed_action.anyOf
      .map((item: { properties: { type: { enum: string[] } } }) => item.properties.type.enum[0]);
    expect(actionTypes).not.toContain('request_promotion_review');
  });

  it('omits a revoked promotion review from the real DeepSeek wire schema', async () => {
    const current = context();
    current.capabilities.course_bonus = {
      status: 'review_pending',
      may_schedule_checkin: false,
      may_request_review: false,
      may_accept_offer: false,
      may_send_promoted_payment: false,
      promotion_code: null,
      interest_offering_code: 'redes-informaticas',
      bonus_offerings: [],
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal()),
    ));
    vi.stubGlobal('fetch', fetchMock);

    await generateDeepSeekAgentATurnProposalV1({
      context: current,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const actionTypes = body.text.format.schema.properties.proposed_action.anyOf
      .map((item: { properties: { type: { enum: string[] } } }) => item.properties.type.enum[0]);
    expect(actionTypes).not.toContain('request_promotion_review');
  });

  it('requires the accepted promotion code in the real DeepSeek payment action schema and parses it', async () => {
    const current = context();
    current.capabilities.may_send_payment_link = true;
    current.capabilities.authorized_payment_plan = 'monthly_12';
    current.capabilities.course_bonus = {
      status: 'accepted',
      may_schedule_checkin: false,
      may_request_review: false,
      may_accept_offer: false,
      may_send_promoted_payment: true,
      promotion_code: 'ingles_1_mas_ingles_2',
      interest_offering_code: 'redes-informaticas',
      bonus_offerings: [{ code: 'ingles_2', display_name: 'Inglés 2', position: 1 }],
    };
    const promotedPayment = {
      type: 'send_payment_link' as const,
      offering_code: 'redes-informaticas',
      payment_plan: 'monthly_12' as const,
      promotion_code: 'ingles_1_mas_ingles_2',
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal({ proposed_action: promotedPayment })),
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateDeepSeekAgentATurnProposalV1({
      context: current,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const paymentAction = body.text.format.schema.properties.proposed_action.anyOf
      .find((item: { properties: { type: { enum: string[] } } }) => (
        item.properties.type.enum.includes('send_payment_link')
      ));
    expect(paymentAction).toMatchObject({
      properties: { promotion_code: { type: 'string', enum: ['ingles_1_mas_ingles_2'] } },
      required: ['type', 'offering_code', 'payment_plan', 'promotion_code'],
      additionalProperties: false,
    });
    expect(result.proposal.proposed_action).toEqual(promotedPayment);
  });

  it('fences a continuation effect without erasing Agent A semantic move', async () => {
    const ctx = context();
    ctx.turn.batch_messages = [{ id: 'message-1', text: 'Dale, llamame' }];
    ctx.turn_rejection = {
      schema_version: 1,
      rejection_id: '00000000-0000-4000-8000-000000000001',
      attempt: 1,
      rejections: [{ code: 'MISSING_INTAKE', subject: 'telefono' }],
      authorized_alternatives: {
        fact_ids: [], actions: ['none'], missing_information: ['telefono'],
      },
    };
    const continuation = proposal({
      move: {
        schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1,
      },
      response: { messages: ['A qué número completo puedo llamarte?'], call_offer: null },
      proposed_action: { type: 'none' },
      repair_of: { rejection_id: ctx.turn_rejection.rejection_id, attempt: 1 },
      used_fact_ids: [], used_memory_ids: [],
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(continuation),
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateDeepSeekAgentATurnProposalV1({
      context: ctx,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
      conversation_only: true,
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const schema = body.text.format.schema;
    expect(schema.properties.move.properties.move.enum).toContain('request_call');
    expect(schema.properties.move.properties.secondary_moves.maxItems).toBe(2);
    expect(schema.properties.proposed_action.anyOf).toHaveLength(1);
    expect(schema.properties.proposed_action.anyOf[0].properties.type.enum).toEqual(['none']);
    expect(schema.properties.response.properties.call_offer.anyOf).toEqual([{ type: 'null' }]);
    expect(body.instructions).toContain('Preserve the customer intent with the accurate structured move');
    expect(body.instructions).toContain('never use unknown merely because the physical action is fenced');
    expect(result.proposal.move.move).toBe('request_call');
    expect(result.proposal.proposed_action).toEqual({ type: 'none' });
  });

  it('preserves canonical course selection when DeepSeek flattens the move object at the root', async () => {
    const ctx = context();
    ctx.commercial_state.selected_offering_code = null;
    ctx.commercial_state.stage = 'exploring';
    ctx.catalog.selected_offering = null;
    ctx.catalog.available_offerings = [{
      code: 'redes-informaticas',
      fact_id: 'offering:redes-informaticas:name:v1',
      display_name: 'Redes Informáticas',
      area_code: 'tecnologia',
    }];
    ctx.catalog.payment_plans = [];
    const flattened = {
      schema_version: 1,
      move: 'select_course',
      secondary_moves: [],
      vetoes: [],
      course_reference: 'Redes Informáticas',
      area_reference: null,
      payment_plan: null,
      confidence: 0.99,
      response: {
        messages: ['Redes Informáticas es la opción que mejor encaja con lo que buscás.'],
        call_offer: 'Si te sirve, podemos coordinar una llamada breve.',
      },
      proposed_action: { type: 'none' },
      repair_of: null,
      used_fact_ids: ['offering:redes-informaticas:name:v1'],
      used_memory_ids: [],
      memory_candidates: [],
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(flattened),
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateDeepSeekAgentATurnProposalV1({
      context: ctx,
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.proposal.move).toMatchObject({
      move: 'select_course',
      course_reference: 'redes-informaticas',
      confidence: 0.99,
    });
  });

  it('rejects a divergent DeepSeek model before fetch or commit', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal()),
    ));
    const commit = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const run = async () => {
      const generated = await generateDeepSeekAgentATurnProposalV1({
        context: context(),
        apiKey: 'deepseek-test-key',
        signal: new AbortController().signal,
        model: 'deepseek-reasoner',
      });
      await commit(generated);
    };

    await expect(run()).rejects.toThrow('AGENT_A_DEEPSEEK_MODEL_MISMATCH');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('retries one DeepSeek schema violation inside the same bounded deadline', async () => {
    const invalidProposal = proposal({ response: { messages: [] } });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(invalidProposal)))
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal())));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateDeepSeekAgentATurnProposalV1({
      context: context(),
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    })).resolves.toMatchObject({
      provider: 'deepseek-direct',
      attempt_count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(retryBody.input).toContain('response.messages:too_small');
    expect(retryBody.input).toContain('previous output failed validation');
  });

  it('requires structured profile metadata and preserves real source ids through DeepSeek normalization', async () => {
    const sourceId = '00000000-0000-4000-8000-000000000019';
    const updates = [{ field: 'nombre', value: 'ANA maría del Pilar', operation: 'set',
      source_message_id: sourceId, source_quote: 'ANA maría del Pilar' }];
    const requests = [{ message_index: 1, fields: ['apellido'], purpose: 'identity', mode: 'clarify' }];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200,
      responsesSuccessBody(proposal({ profile_updates: updates, profile_requests: requests }))));
    vi.stubGlobal('fetch', fetchMock);
    const current = context();
    current.turn.batch_messages = [{ id: sourceId, text: 'ANA maría del Pilar' }];
    const result = await generateDeepSeekAgentATurnProposalV1({
      context: current, apiKey: 'deepseek-test-key', signal: new AbortController().signal,
    });
    expect(result.proposal).toMatchObject({ profile_updates: updates, profile_requests: requests });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.text.format.schema.required).toEqual(expect.arrayContaining(['profile_updates', 'profile_requests']));
    expect(body.text.format.schema.properties.profile_updates.items).toMatchObject({
      additionalProperties: false,
      required: ['field', 'value', 'operation', 'source_message_id', 'source_quote'],
    });
    expect(body.text.format.schema.properties.profile_updates.items.properties).not.toHaveProperty('version');
    expect(body.text.format.schema.properties.profile_requests.items.anyOf).toEqual(expect.arrayContaining([
      expect.objectContaining({ additionalProperties: false,
        required: ['message_index', 'fields', 'purpose', 'mode'] }),
    ]));
  });

  it.each([
    { confirmed: { nombre: null, apellido: null, correo: null, telefono: '+15555550168' },
      collectable: ['nombre', 'apellido', 'correo'] },
    { confirmed: { nombre: 'Ana', apellido: 'Costa', correo: 'ana@example.test', telefono: '+15555550168' },
      collectable: [] },
  ])('never authorizes collection of confirmed profile fields in the provider contract: $collectable', async ({ confirmed, collectable }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200,
      responsesSuccessBody(proposal({ profile_updates: [], profile_requests: [] }))));
    vi.stubGlobal('fetch', fetchMock);
    const current = context();
    current.customer.contact_intake = confirmed;
    await generateDeepSeekAgentATurnProposalV1({
      context: current, apiKey: 'deepseek-test-key', signal: new AbortController().signal,
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const alternatives = body.text.format.schema.properties.profile_requests.items.anyOf;
    expect(alternatives).toBeInstanceOf(Array);
    const collection = alternatives.find((item: { properties: { mode: { enum: string[] }; fields: { items: { enum: string[] } } } }) => item.properties.mode.enum.includes('collect'));
    if (collectable.length) {
      expect(collection.properties.fields.items.enum).toEqual(collectable);
    } else {
      expect(collection).toBeUndefined();
    }
    const clarification = alternatives.find((item: { properties: { mode: { enum: string[] }; fields: { items: { enum: string[] } } } }) => item.properties.mode.enum.includes('clarify'));
    expect(clarification.properties.fields.items.enum).toContain('telefono');
  });

  it.each(['collect', 'clarify'] as const)(
    'returns a confirmed profile request to Agent A when it is disguised as %s', (mode) => {
      const current = context();
      current.customer.contact_intake = {
        nombre: 'Ana', apellido: 'Costa', correo: 'ana@example.test', telefono: '+15555550168',
      };
      if (mode === 'clarify') {
        current.turn_rejection = {
          schema_version: 1,
          rejection_id: '00000000-0000-4000-8000-000000000022',
          attempt: 1,
          rejections: [{ code: 'ACTION_NOT_AUTHORIZED', subject: 'contact_profile.already_confirmed.telefono' }],
          authorized_alternatives: { fact_ids: [], actions: ['none'], missing_information: [] },
        };
      }
      const parsed = parseAgentATurnProposalV1(proposal({
        response: { messages: ['Me falta tu teléfono para coordinar la llamada.'], call_offer: null },
        profile_requests: [{ message_index: 0, fields: ['telefono'], purpose: 'call', mode }],
      }), current);

      expect(validateAgentATurnProposalV1({
        proposal: parsed,
        context: current,
        planned_fact_ids: parsed.used_fact_ids,
        rejection_id: '00000000-0000-4000-8000-000000000023',
      })?.rejections).toContainEqual({
        code: 'ACTION_NOT_AUTHORIZED',
        subject: 'contact_profile.already_confirmed.telefono',
      });
    },
  );

  it('preserves valid contact interpretation on JSON schema repair without retaining obsolete question indexes', async () => {
    const updates = [{ field: 'apellido', value: 'de la Cruz', operation: 'set',
      source_message_id: '00000000-0000-4000-8000-000000000020', source_quote: 'de la Cruz' }];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal({
        response: { messages: [] }, profile_updates: updates,
        profile_requests: [{ message_index: 1, fields: ['correo'], purpose: 'payment', mode: 'collect' }],
      }))))
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal({
        response: { messages: ['Gracias por el apellido.'] }, profile_updates: undefined, profile_requests: [],
      }))));
    vi.stubGlobal('fetch', fetchMock);
    const accountRequest = vi.fn();
    const result = await generateDeepSeekAgentATurnProposalV1({
      context: context(), apiKey: 'deepseek-test-key', signal: new AbortController().signal,
      on_provider_request: accountRequest,
    });
    expect(result.proposal.profile_updates).toEqual(updates);
    expect(result.proposal.profile_requests).toEqual([]);
    expect(result.attempt_count).toBe(2);
    expect(accountRequest).toHaveBeenCalledTimes(2);
    const repairInput = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).input;
    expect(repairInput).toContain('de la Cruz');
    expect(repairInput).toContain('source_message_id');
  });

  it('allows Agent A to withdraw a mistaken third-party update during schema repair', async () => {
    const updates = [{ field: 'apellido', value: 'de la Cruz', operation: 'set',
      source_message_id: '00000000-0000-4000-8000-000000000020', source_quote: 'de la Cruz' }];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal({
        response: { messages: [] }, profile_updates: updates,
        profile_requests: [{ message_index: 1, fields: ['correo'], purpose: 'payment', mode: 'collect' }],
      }))))
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal({
        response: { messages: ['Gracias por el apellido.'] }, profile_updates: [], profile_requests: [],
      }))));
    vi.stubGlobal('fetch', fetchMock);
    const accountRequest = vi.fn();
    const result = await generateDeepSeekAgentATurnProposalV1({
      context: context(), apiKey: 'deepseek-test-key', signal: new AbortController().signal,
      on_provider_request: accountRequest,
    });
    expect(result.proposal.profile_updates).toEqual([]);
    expect(result.proposal.profile_requests).toEqual([]);
    expect(result.attempt_count).toBe(2);
    expect(accountRequest).toHaveBeenCalledTimes(2);
    const repairInput = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).input;
    expect(repairInput).toContain('de la Cruz');
    expect(repairInput).toContain('source_message_id');
  });

  it('keeps reference acknowledgements free of invented profile changes', () => {
    const current = context();
    current.turn.batch_messages = [{ id: '00000000-0000-4000-8000-000000000021', text: 'Lo de arriba' }];
    const parsed = parseAgentATurnProposalV1(proposal({ profile_updates: [], profile_requests: [
      { message_index: 1, fields: ['apellido'], purpose: 'identity', mode: 'clarify' },
    ] }), current);
    expect(parsed.profile_updates).toEqual([]);
    expect(parsed.profile_requests).toMatchObject([{ fields: ['apellido'], mode: 'clarify' }]);
  });

  it('keeps contact question metadata aligned when unsafe response bubbles are removed', () => {
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Mi correo está en https://example.test', 'Gracias.', 'Cuál es tu apellido?'] },
      profile_requests: [
        { message_index: 0, fields: ['correo'], purpose: 'payment', mode: 'collect' },
        { message_index: 2, fields: ['apellido'], purpose: 'identity', mode: 'clarify' },
      ],
    }), context());
    expect(parsed.response.messages).toEqual(['Gracias.', 'Cuál es tu apellido?']);
    expect(parsed.profile_requests).toEqual([
      { message_index: 1, fields: ['apellido'], purpose: 'identity', mode: 'clarify' },
    ]);
  });

  it('retries one malformed DeepSeek JSON response inside the same bounded deadline', async () => {
    const malformed = {
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"schema_version":1' }] }],
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse(200, malformed))
      .mockResolvedValueOnce(providerResponse(200, responsesSuccessBody(proposal())));
    vi.stubGlobal('fetch', fetchMock);
    const accountRequest = vi.fn();

    await expect(generateDeepSeekAgentATurnProposalV1({
      context: context(),
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
      on_provider_request: accountRequest,
    })).resolves.toMatchObject({
      provider: 'deepseek-direct',
      attempt_count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(accountRequest).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(retryBody.input).toContain('root:invalid_json');
  });

  it('reassembles a structured DeepSeek response split across output_text items', async () => {
    const encoded = JSON.stringify(proposal());
    const splitAt = Math.floor(encoded.length / 2);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200, {
      output: [{
        type: 'message',
        content: [
          { type: 'output_text', text: encoded.slice(0, splitAt) },
          { type: 'output_text', text: encoded.slice(splitAt) },
        ],
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateDeepSeekAgentATurnProposalV1({
      context: context(),
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ attempt_count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('drops non-authoritative DeepSeek root metadata before strict validation', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal({ provider_commentary: 'non-authoritative' })),
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateDeepSeekAgentATurnProposalV1({
      context: context(),
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    })).resolves.toMatchObject({
      provider: 'deepseek-direct',
      attempt_count: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves the structured repair identity emitted by DeepSeek', async () => {
    const repairOf = {
      rejection_id: '00000000-0000-4000-8000-000000000001',
      attempt: 1 as const,
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      200,
      responsesSuccessBody(proposal({ repair_of: repairOf,course_mentions:[{offering_code:'redes-informaticas',role:'paid'}],response:{messages:['Redes Informáticas mantiene el precio autorizado.']} })),
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateDeepSeekAgentATurnProposalV1({
      context: {
        ...context(),
        turn_rejection: {
          schema_version: 1, ...repairOf,
          rejections: [{ code: 'FACT_VALUE_MISMATCH', subject: 'price' }],
          authorized_alternatives: { fact_ids: [], actions: ['none'], missing_information: [] },
        },
      },
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });

    expect(result.proposal.repair_of).toEqual(repairOf);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const wireRepair = body.text.format.schema.properties.repair_of;
    expect(body.text.format.schema.required).toContain('repair_of');
    expect(body.text.format.schema.required).toContain('course_mentions');
    expect(result.proposal.course_mentions).toEqual([{offering_code:'redes-informaticas',role:'paid'}]);
    expect(wireRepair).toMatchObject({
      type: 'object', additionalProperties: false,
      required: ['rejection_id', 'attempt'],
      properties: {
        rejection_id: { type: 'string', enum: [repairOf.rejection_id] },
        attempt: { type: 'integer', enum: [1] },
      },
    });
  });

  it('allows DeepSeek fifteen seconds and classifies a timeout while reading the response body', async () => {
    expect(AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS).toBe(15_000);
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (_url, init) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      }),
    } as Response)));

    const pending = generateDeepSeekAgentATurnProposalV1({
      context: context(),
      apiKey: 'deepseek-test-key',
      signal: new AbortController().signal,
    });
    const timeoutAssertion = expect(pending).rejects.toEqual(
      expect.objectContaining<Partial<AgentABrainError>>({ code: 'BRAIN_DEEPSEEK_TIMEOUT' }),
    );
    await vi.advanceTimersByTimeAsync(AGENT_A_BRAIN_DEEPSEEK_DEADLINE_MS + 1);
    await timeoutAssertion;
  });

  it('fails closed with an OpenAI-specific error without exposing the provider body', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      429,
      { error: { message: 'CANARY_SECRET_PROVIDER_BODY' } },
      { 'retry-after': '3' },
    )));

    await expect(generateOpenAIAgentATurnProposalV1({
      context: context(), apiKey: 'openai-test-key', signal: new AbortController().signal,
    })).rejects.toEqual(expect.objectContaining<Partial<AgentABrainError>>({
      code: 'BRAIN_OPENAI_RATE_LIMITED',
      status: 429,
      retry_after_ms: 3_000,
      detail: null,
    }));
  });

  it('can execute the same brain contract through direct Gemini when Groq is unavailable', async () => {
    const generateWithGemini = (agentABrainModule as unknown as {
      generateGeminiAgentATurnProposalV1?: (input: {
        context: AgentAContextV1;
        apiKey: string;
        signal: AbortSignal;
        model?: string;
      }) => Promise<{
        proposal: ReturnType<typeof parseAgentATurnProposalV1>;
        provider: string;
        model: string;
      }>;
    }).generateGeminiAgentATurnProposalV1;
    expect(generateWithGemini).toBeTypeOf('function');

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(proposal()) }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateWithGemini!({
      context: context(), apiKey: 'gemini-test-key',
      signal: new AbortController().signal, model: 'gemini-2.5-flash',
    });

    expect(result.provider).toBe('google-ai-direct');
    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.proposal.response.messages).toEqual([
      'Te cuento sobre el curso.',
      'Lo buscás para trabajar o para formación personal?',
    ]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/models/gemini-2.5-flash:generateContent');
    const body = JSON.parse(String(init?.body));
    expect(body.systemInstruction.parts[0].text).toContain('canonical_sales_behavior');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseSchema).toBeUndefined();
  });

  it('uses Flash-Lite by default and keeps a Gemini rejection free of request and response data', async () => {
    const {generateGeminiAgentATurnProposalV1} = await import('../../../botpress-agent/src/lib/conversation/agent-a-brain');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('private body', {status:404}));
    vi.stubGlobal('fetch', request);
    try {
      await expect(generateGeminiAgentATurnProposalV1({
        context: context(), apiKey: 'private-key', signal: new AbortController().signal,
      })).rejects.toMatchObject({code:'BRAIN_GEMINI_HTTP_404'});
      expect(request.mock.calls[0][0]).toContain('/models/gemini-3.5-flash-lite:generateContent');
      expect(request.mock.calls[0][0]).not.toContain('private-key');
      expect(JSON.parse(String(warning.mock.calls[0][0]))).toEqual({event:'gemini.http_error', operation:'brain', status:404});
    } finally { warning.mockRestore(); }
  });

  it('classifies a 429 without retrying when Retry-After exceeds the remaining deadline', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(providerResponse(
      429, { error: { message: 'secret provider body' } }, { 'retry-after': '10' },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateAgentATurnProposalV1({
      context: context(), apiKey: 'test-key', signal: new AbortController().signal,
    })).rejects.toEqual(expect.objectContaining<Partial<AgentABrainError>>({
      code: 'BRAIN_RATE_LIMITED',
      retry_after_ms: 10_000,
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries one transient 5xx only when Retry-After fits inside the deadline', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse(503, {}, { 'retry-after': '0' }))
      .mockResolvedValueOnce(providerResponse(200, successBody(proposal())));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateAgentATurnProposalV1({
      context: context(), apiKey: 'test-key', signal: new AbortController().signal,
    })).resolves.toMatchObject({ attempt_count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('classifies timeout and malformed provider JSON separately', async () => {
    vi.useFakeTimers();
    const hangingFetch = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', hangingFetch);
    const pending = generateAgentATurnProposalV1({
      context: context(), apiKey: 'test-key', signal: new AbortController().signal,
    });
    const timeoutAssertion = expect(pending).rejects.toEqual(
      expect.objectContaining<Partial<AgentABrainError>>({ code: 'BRAIN_TIMEOUT' }),
    );
    await vi.advanceTimersByTimeAsync(AGENT_A_BRAIN_DEADLINE_MS + 1);
    await timeoutAssertion;
    vi.useRealTimers();

    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(providerResponse(200, {
      choices: [{ message: { content: '{not-json' } }],
    })));
    await expect(generateAgentATurnProposalV1({
      context: context(), apiKey: 'test-key', signal: new AbortController().signal,
    })).rejects.toEqual(expect.objectContaining<Partial<AgentABrainError>>({ code: 'BRAIN_INVALID_JSON' }));
  });
});

// 2026-11-05 (conversación 5b138536): el recibo rechazó «gmail,com» y «termina en 8»,
// pero la respuesta presentó el valor como registrado.
describe('contact profile receipt is respected by the reply', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const withRejected = (field: 'correo' | 'telefono', value: string) => {
    const current = context();
    current.customer.contact_intake = { nombre: 'Thiago', apellido: 'Maneyro', correo: null, telefono: '+5491169004497' };
    current.customer.contact_profile = { version: 2, sources: [], pending_requests: [],
      rejected_updates: [{ field, value, code: 'VALUE_MISMATCH' }] };
    return current;
  };
  const subjects = (current: AgentAContextV1, overrides: Record<string, unknown>) => {
    const parsed = parseAgentATurnProposalV1(proposal(overrides), current);
    return validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [], rejection_id: id })
      ?.rejections.map((r) => r.subject) ?? [];
  };

  it('rejects an autocorrected email the receipt refused', () => {
    const current = withRejected('correo', 'tmaneyro@gmail.com');
    expect(subjects(current, { response: { messages: ['Te confirmo: correo TMANEYRO@gmail.com. ¿Está bien?'] } }))
      .toContain('contact_profile_rejected:correo');
    expect(subjects(current, { response: { messages: ['¿Me lo reenviás completo, tal como lo usás?'] } }))
      .not.toContain('contact_profile_rejected:correo');
  });

  it('rejects a refused phone stated as recorded, allows it inside a structured confirmation request', () => {
    const current = withRejected('telefono', '+5491169004498');
    expect(subjects(current, { response: { messages: ['Perfecto, tu número queda en +54 9 11 6900-4498.'] } }))
      .toContain('contact_profile_rejected:telefono');
    expect(subjects(current, { response: { messages: ['Entonces sería +5491169004498, ¿me confirmás?'] },
      profile_requests: [{ message_index: 0, fields: ['telefono'], purpose: 'call', mode: 'clarify' }] }))
      .not.toContain('contact_profile_rejected:telefono');
  });

  it('golden replay t13: asking again for the phone may quote what the customer wrote; an invented email stays blocked', () => {
    const phone = withRejected('telefono', '1169004497');
    phone.customer.contact_intake!.telefono = null;
    expect(subjects(phone, { response: { messages: ['El 1169004497 no me sirve así: ¿me lo pasás con código de país?'] },
      profile_requests: [{ message_index: 0, fields: ['telefono'], purpose: 'call', mode: 'collect' }] }))
      .not.toContain('contact_profile_rejected:telefono');
    const mail = withRejected('correo', 'tmaneyro@gmail.com');
    mail.turn.batch_messages = [{ id: 'current', text: 'THIAGO MANEYRO tmaneyro@gmail,com' }];
    expect(subjects(mail, { response: { messages: ['¿Tu correo es tmaneyro@gmail.com? Confirmame.'] },
      profile_requests: [{ message_index: 0, fields: ['correo'], purpose: 'call', mode: 'clarify' }] }))
      .toContain('contact_profile_rejected:correo');
  });

  it('allows explaining that a malformed email was not recorded instead of treating it as saved', () => {
    const current = withRejected('correo', 'tmaneyro@gmail,com');
    current.capabilities.intake_missing = ['correo', 'telefono'];
    expect(subjects(current, { response: { messages: [
      'El correo llegó con una coma y no pude registrarlo. Reenviámelo completo tal como lo usás, y pasame también tu teléfono con código de país.',
    ] }, profile_requests: [{ message_index: 0, fields: ['correo', 'telefono'], purpose: 'call', mode: 'collect' }] }))
      .not.toContain('contact_details');
  });

  it('compares canonically: a local-format or case-changed canonical value is not a refused one', () => {
    const phone = withRejected('telefono', '11 6900 4497');
    expect(subjects(phone, { response: { messages: ['Te llamo al 11 6900-4497.'] } })).not.toContain('contact_profile_rejected:telefono');
    const mail = withRejected('correo', 'Thiago@Example.com');
    mail.customer.contact_intake!.correo = 'thiago@example.com';
    expect(subjects(mail, { response: { messages: ['Te escribo a thiago@example.com.'] } })).not.toContain('contact_profile_rejected:correo');
  });

  it('finds a refused phone even when an amount follows it', () => {
    const current = withRejected('telefono', '+5491169004498');
    expect(subjects(current, { response: { messages: ['Queda el 11 6900 4498 - 12 cuotas de USD 30.'] } }))
      .toContain('contact_profile_rejected:telefono');
  });

  it('does not flag a value that is already the current canonical one', () => {
    const current = withRejected('telefono', '+5491169004497');
    expect(subjects(current, { response: { messages: ['Te llamo al +5491169004497.'] } }))
      .not.toContain('contact_profile_rejected:telefono');
  });
});

describe('course prerequisites come from any authorized course fact', () => {
  const rejectionId = '00000000-0000-4000-8000-000000000001';
  const validate = (current: AgentAContextV1, planned: string[]) => {
    const parsed = parseAgentATurnProposalV1(proposal({
      response: { messages: ['Podés empezar desde cero: el curso no exige experiencia previa.'] },
      used_fact_ids: planned,
    }), current);
    return validateAgentATurnProposalV1({
      proposal: parsed,
      context: current,
      planned_fact_ids: planned,
      rejection_id: rejectionId,
    })?.rejections.map((item) => item.subject) ?? [];
  };

  it('accepts an authorized syllabus fact that says prior experience is unnecessary', () => {
    const current = context();
    const id = 'knowledge-source:real-estate';
    current.catalog.selected_offering!.facts.push({
      id,
      kind: 'offering_syllabus',
      value: 'Real Estate está diseñado para latinos sin importar su experiencia\nprevia.',
    });
    expect(validate(current, [id])).not.toContain('prerequisites');
  });

  it('still rejects the same claim when the supporting fact was not authorized for the turn', () => {
    const current = context();
    current.catalog.selected_offering!.facts.push({
      id: 'knowledge-source:real-estate',
      kind: 'offering_syllabus',
      value: 'Real Estate está diseñado para latinos sin importar su experiencia previa.',
    });
    expect(validate(current, [])).toContain('prerequisites');
  });

  it('does not use a prerequisite fact belonging to another candidate course', () => {
    const current = context();
    const id = 'knowledge-source:other-course';
    current.catalog.candidate_offerings.push({
      code: 'other-course',
      display_name: 'Otro Curso',
      fact_id: 'offering:other-course:name:v1',
      area_code: null,
      facts: [{ id, kind: 'offering_syllabus', value: 'No requiere experiencia previa.' }],
    });
    expect(validate(current, [id])).toContain('prerequisites');
  });
});

// 2026-11-05 18:19Z (5b138536): «sabes qué dan?» sobre Real Estate (material
// disponible) respondió el temario sin enviar imagen + PDF.
// 2026-11-11 (owner): «inglés me coparía» recibió la ficha de Inglés 1 sin
// asesorar; sólo un pedido explícito del programa obliga a enviarlo.
describe('a programme request for the course in focus carries its material', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const withProgram = (sent: string[] = []) => {
    const current = context();
    current.catalog.selected_offering!.facts.push({ id: 'knowledge-source:redes', kind: 'offering_syllabus', value: '11 clases' });
    current.capabilities.course_programs = { available_offering_codes: ['redes-informaticas'], sent_offering_codes: sent };
    return current;
  };
  const codes = (current: AgentAContextV1, overrides: Record<string, unknown>) => {
    const parsed = parseAgentATurnProposalV1(proposal(overrides), current);
    return validateAgentATurnProposalV1({ proposal: parsed, context: current, planned_fact_ids: [], rejection_id: id })
      ?.rejections.map((r) => `${r.code}:${r.subject}`) ?? [];
  };
  const contents = { used_fact_ids: ['offering:redes-informaticas:name:v1', 'knowledge-source:redes'], used_memory_ids: [] };

  const requestsProgram = { ...contents, move: { schema_version: 1, move: 'request_course_program',
    secondary_moves: [], vetoes: [], course_reference: 'Redes Informáticas', confidence: 0.9 } };
  it('requires send_course_program when the customer asks for the programme and the material is unsent', () => {
    expect(codes(withProgram(), requestsProgram)).toContain('PROGRAM_SEND_REQUIRED:send_course_program:redes-informaticas');
    expect(codes(withProgram(), { ...requestsProgram, proposed_action: { type: 'send_course_program', offering_code: 'redes-informaticas' } }))
      .not.toContain('PROGRAM_SEND_REQUIRED:send_course_program:redes-informaticas');
  });
  it('does not require it when the course is only explained (advise first)', () => {
    expect(codes(withProgram(), contents).some((c) => c.startsWith('PROGRAM_SEND_REQUIRED'))).toBe(false);
  });
  it('resends an already sent programme only when the customer asks for it again', () => {
    const sent = withProgram(['redes-informaticas']);
    const resend = { type: 'send_course_program', offering_code: 'redes-informaticas' };
    expect(codes(sent, requestsProgram)).toContain('PROGRAM_SEND_REQUIRED:send_course_program:redes-informaticas');
    expect(codes(sent, { ...requestsProgram, proposed_action: resend }))
      .not.toContain('ACTION_NOT_AUTHORIZED:send_course_program');
    const explainsOnly = { ...contents, move: { schema_version: 1, move: 'ask_course_information',
      secondary_moves: [], vetoes: [], course_reference: 'Redes Informáticas', confidence: 0.9 } };
    expect(codes(sent, explainsOnly).some((c) => c.startsWith('PROGRAM_SEND_REQUIRED'))).toBe(false);
    expect(codes(sent, { ...explainsOnly, proposed_action: resend })).toContain('ACTION_NOT_AUTHORIZED:send_course_program');
  });
  it('does not require it without the syllabus or on a price turn', () => {
    expect(codes(withProgram(), { used_memory_ids: [] }).some((c) => c.startsWith('PROGRAM_SEND_REQUIRED'))).toBe(false);
    expect(codes(withProgram(), { ...contents, move: { schema_version: 1, move: 'ask_course_information',
      secondary_moves: ['price_objection'], vetoes: [], course_reference: 'Redes Informáticas', confidence: 0.9 } })
      .some((c) => c.startsWith('PROGRAM_SEND_REQUIRED'))).toBe(false);
  });
});

describe.runIf(process.env.STUDYX_RUN_CALL_OFFER_EVAL === '1')('Emma ante dudas', () => {
  const trust = ['Me interesa Fotografía Profesional', 'Te envié el programa de Fotografía Profesional.', 'estoy con muchas dudas', 'Es por el tiempo o el precio?'];
  it.each([
    { name: 'segunda sin interés identificado', opening: 2, history: ['Hola', 'Hola, soy Emma, asesora de Studyx. Qué te gustaría aprender?'], batch: ['Todavía no sé, qué opciones hay?'], preference: 'unknown', count: 0, offer: false },
    { name: 'precio en segunda respuesta', opening: 2, history: ['Me interesa Fotografía Profesional', 'Qué te gustaría aprender a fotografiar?'], batch: ['Cuánto cuesta al mes?'], preference: 'unknown', count: 0, offer: false },
    { name: 'segunda respuesta', opening: 2, history: ['Hola, me interesa Fotografía Profesional', 'Qué te gustaría aprender a fotografiar?'], batch: ['Quiero sacar mejores fotos de mis productos para vender online'], preference: 'unknown', count: 0, offer: true },
    { name: 'tercera respuesta', opening: 3, history: ['Hola', 'Hola, soy Emma, asesora de Studyx. Qué te interesa aprender?', 'Algo creativo', 'Te interesa más la fotografía o el diseño?'], batch: ['Fotografía Profesional, para trabajar en eventos'], preference: 'unknown', count: 0, offer: true },
    { name: 'confianza', history: trust, batch: ['todo', 'tengo miedo que sea una estafa'], preference: 'unknown', count: 0, offer: true },
    { name: 'tiempo y precio', history: ['Me interesa Fotografía Profesional', 'Qué te frena?', 'El precio y el tiempo por mi trabajo', 'Puedes ver las clases grabadas y pagar en 12 cuotas de USD 30.'], batch: ['si no se la verdad'], preference: 'unknown', count: 0, offer: true },
    { name: 'consulta puntual', history: trust.slice(0, 2), batch: ['Cuánto cuesta al mes?'], preference: 'unknown', count: 0, offer: false },
    { name: 'sin curso', history: [], batch: ['hola, estoy con muchas dudas'], preference: 'unknown', count: 0, offer: false },
    { name: 'rechazo', history: trust, batch: ['No quiero llamadas, sigo con dudas'], preference: 'declined', count: 0, offer: false },
    { name: 'prefiere chat', history: trust, batch: ['tengo miedo que sea una estafa, prefiero seguir por acá'], preference: 'chat', count: 0, offer: false },
    { name: 'límite de invitaciones', history: trust, batch: ['tengo miedo que sea una estafa'], preference: 'unknown', count: 2, offer: false },
  ] as const)('$name', async scenario => {
    const { history, batch, preference, count, offer } = scenario;
    const current = context();
    current.customer.memories = [];
    current.catalog.general_facts = STUDYX_GENERAL_FACTS_V1.map(fact => ({ ...fact }));
    if (!history.length || scenario.name === 'segunda sin interés identificado') {
      current.catalog.selected_offering = null;
      current.commercial_state.selected_offering_code = null;
      current.catalog.payment_plans = [];
      current.commercial_state.stage = 'exploring';
      current.obligations = { stage: 'exploring', owes: [], not_yet: [] };
    } else {
      const code = 'fotografia-profesional';
      current.commercial_state.selected_offering_code = code;
      current.catalog.selected_offering = { code, display_name: 'Fotografía Profesional', area_code: 'arte',
        facts: [{ id: 'offering:fotografia-profesional:name:v1', kind: 'offering_name', value: 'Fotografía Profesional' }] };
      current.catalog.payment_plans = [
        { code: 'monthly_12', fact_id: 'payment:fotografia-profesional:monthly_12:label:v1', label: '12 pagos mensuales de USD 30' },
        { code: 'monthly_6', fact_id: 'payment:fotografia-profesional:monthly_6:label:v1', label: '6 pagos mensuales de USD 60' },
        { code: 'one_time', fact_id: 'payment:fotografia-profesional:one_time:label:v1', label: 'Pago único de USD 360' },
      ];
    }
    current.turn.recent_turns = history.map((content, i) => ({ id: 'h' + i, direction: i % 2 ? 'outbound' : 'inbound', content }));
    current.turn.batch_messages = batch.map((text, i) => ({ id: 'm' + i, text }));
    current.commercial_state.call_preference = preference;
    current.commercial_state.call_offer_count = count;
    current.capabilities.may_offer_call = preference === 'unknown' && count < 2;
    current.catalog.areas = [];
    if ('opening' in scenario) current.continuity = { assistant_has_spoken: true, first_name_status: 'missing',
      last_agent_reply: history.at(-1)!, opening_reply: scenario.opening };
    const initial = await generateDeepSeekAgentATurnProposalV1({ context: current, apiKey: process.env.DEEPSEEK_API_KEY!, model: 'deepseek-v4-flash', signal: new AbortController().signal, commercial_planning: false });
    const result = await resolveAgentAPlannerlessProposalV2({
      initial, context: current, repair_enabled: false, semantic_rejections: 'advisory',
      rejection_id: '00000000-0000-4000-8000-000000000001',
      repair: async () => { throw new Error('Unexpected repair'); },
    });
    expect(result.action_rejection).toBeNull();
    expect(result.rejection?.rejections ?? []).toEqual([]);
    const { proposal } = result.effective;
    if (offer) {
      expect(evaluateCallOfferTurnPolicyV1({ context: current, response_messages: proposal.response.messages,
        proposed_course_reference: proposal.move.course_reference }).offer_allowed).toBe(true);
      expect(proposal.proposed_action.type).toBe('none');
    }
    if ('opening' in scenario) console.info(proposal.response);
    expect(Boolean(proposal.response.call_offer)).toBe(offer);
    if (offer) expect(solicitsACallV1(proposal.response.call_offer!, true)).toBe(true);
    expect(proposal.response.messages.some(message => solicitsACallV1(message))).toBe(false);
    expect(proposal.proposed_action.type).not.toBe('request_call_now');
  }, 30000);
});
