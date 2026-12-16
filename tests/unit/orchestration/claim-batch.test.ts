import { describe, expect, it, vi } from 'vitest';
import {
  claimBatch,
  BatchFactsMissingError,
  DEFAULT_CONTEXT_LIMITS,
  type ClaimBatchDependencies,
} from '@/features/orchestration/application/claim-batch';
import type {
  BatchClaim,
  ClaimedCallFacts,
  ClaimedTurnFacts,
  OrchestrationStore,
} from '@/features/orchestration/ports/orchestration-store';
import type { BusinessContextView } from '@/features/orchestration/domain/business-context';
import { matchCallHandoffFastPath } from '../../../botpress-agent/src/utils/call-handoff-fast-path';
import { buildAgentAContextV1 } from '../../../botpress-agent/src/lib/conversation/agent-a-context';
import {
  ClaimedTurnSchema,
  type ClaimedTurn as BotpressClaimedTurn,
} from '../../../botpress-agent/src/schemas/contracts';

/**
 * The use case is exercised entirely through its ports — no database, no HTTP.
 * That is what makes the degradation guarantees testable at all: forcing a
 * pgvector outage against a real cluster is awkward, forcing a rejected promise
 * from a double is trivial.
 */

describe('default retrieval thresholds', () => {
  it('hydrates Real Estate facts and syllabus from the owner alias "real state"', async () => {
    const { buildOffering, NEW_OFFERING_CODES, REACTIVATED_OFFERING_CODES } = await import('../../../scripts/upsert-manual-2026-offerings.mjs');
    const legacy = (await import('../../../supabase/seed/data/studyx-manual.json')).default;
    const seeded = buildOffering('real_estate');
    const realEstate = {
      ...businessOffering(seeded.code, seeded.display_name, seeded.metadata.academy),
      aliases: seeded.metadata.aliases ?? [],
      description: seeded.description,
      classes: seeded.delivery.classes ?? null,
      modality: seeded.delivery.modality,
    };
    const generic = businessContextView({ offerings: [businessOffering('marketing_digital', 'Marketing Digital', 'Marketing')] });
    const compactIndex = [
      ...legacy.courses.map(course => ({ code: course.code, display_name: course.name,
        academy: course.academy, aliases: course.aliases ?? [] })),
      ...[...NEW_OFFERING_CODES, ...REACTIVATED_OFFERING_CODES].map(code => {
        const row = buildOffering(code);
        return { code: row.code, display_name: row.display_name, academy: row.metadata.academy,
          aliases: row.metadata.aliases ?? [] };
      }),
    ];
    expect(compactIndex).toHaveLength(57);
    const syllabus = 'Mercado inmobiliario, captación de propiedades, negociación y cierre.';
    const result = await claimBatch(input, { ...buildDeps({
      messagesResult: [
        { id: 'm1', conversation_seq: 1, content: 'algo vinculado con real state', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
        { id: 'm2', conversation_seq: 2, content: 'tienen cursos de real state?', created_at: '2026-08-11T12:00:01.000Z', message_type: 'text' },
      ],
      knowledge: { search: vi.fn().mockResolvedValue([]), searchByOfferingCode: vi.fn().mockResolvedValue([{
        source_uri: 'knowledge-source:real-estate', title: 'Programa Real Estate', content: syllabus,
        offering_code: 'real_estate', similarity: 1,
      }]) },
    }), business: {
      load: vi.fn().mockResolvedValue(generic),
      loadCompleteIndex: vi.fn().mockResolvedValue({ as_of: generic.as_of, offerings_total: compactIndex.length,
        offerings: compactIndex, injection_suspected_count: 0 }),
      loadByCode: vi.fn(async (code: string) => businessContextView({ offerings: code === 'real_estate' ? [realEstate] : [] })),
    } });
    if (result.outcome !== 'claimed') throw new Error('expected claim');
    expect(result.catalog_resolution).toMatchObject({ kind: 'exact', offeringCode: 'real_estate' });
    const wire = withWireUuids(result) as unknown as BotpressClaimedTurn;
    wire.conversation_state_v1 = { selected_offering_code: null, selected_payment_plan: null, stage: 'exploring',
      call_preference: 'unknown', call_offer_status: 'not_offered', call_offer_count: 0, awaiting_reply: 'none', version: 0 };
    const context = buildAgentAContextV1(wire, 'Emma')!;
    expect(context.catalog.selected_offering).toEqual(expect.objectContaining({
      code: 'real_estate',
      facts: expect.arrayContaining([
        expect.objectContaining({ id: 'offering:real_estate:description:v1', kind: 'offering_description', value: seeded.description }),
        expect.objectContaining({ kind: 'offering_syllabus', value: syllabus }),
      ]),
    }));
  });

  it('hydrates Ecommerce facts and syllabus in the same two-fragment turn without selecting or authorizing a purchase', async () => {
    const marketing = businessOffering('marketing_digital', 'Marketing Digital', 'Marketing');
    const community = businessOffering('community_manager', 'Community Manager', 'Marketing');
    const ads = businessOffering('publicidad_redes_sociales', 'Publicidad en Redes Sociales', 'Marketing');
    const ecommerce = { ...businessOffering('introduccion_ecommerce', 'Introducción al Ecommerce', 'Marketing'),
      description: 'Creá y gestioná tu tienda online.', classes: 8, modality: 'Online' };
    const generic = businessContextView({ offerings: [marketing, community, ads] });
    const menu = 'Tenemos Marketing Digital, Community Manager y Publicidad en Redes Sociales.';
    const result = await claimBatch(input, { ...buildDeps({
      factsResult: facts({ recent_turns: [{ direction: 'outbound', content: menu, created_at: '2026-08-11T11:59:00.000Z' }] }),
      messagesResult: [
        { id: 'm1', conversation_seq: 1, content: 'ecommerce me gusta', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
        { id: 'm2', conversation_seq: 2, content: 'cuánto es el total?', created_at: '2026-08-11T12:00:01.000Z', message_type: 'text' },
      ],
      knowledge: { search: vi.fn().mockResolvedValue([]), searchByOfferingCode: vi.fn().mockResolvedValue([{
        source_uri: 'knowledge-source:11111111-1111-4111-8111-111111111111', title: 'Temario Ecommerce',
        content: 'Clase 1: tienda online. Clase 2: catálogo y ventas.', offering_code: 'introduccion_ecommerce', similarity: 1,
      }]) },
    }), business: { load: vi.fn().mockResolvedValue(generic),
      loadCompleteIndex: vi.fn().mockResolvedValue({ as_of: generic.as_of, offerings_total: 4,
        offerings: [marketing, community, ads, ecommerce], injection_suspected_count: 0 }),
      loadByCode: vi.fn(async (code: string) => businessContextView({ offerings: code === 'introduccion_ecommerce' ? [ecommerce] : [] })),
    } });
    if (result.outcome !== 'claimed') throw new Error('expected claim');
    expect(result.business_context?.offerings.find(x => x.code === 'introduccion_ecommerce')).toMatchObject({ classes: 8, modality: 'Online' });
    const wire = withWireUuids(result) as unknown as BotpressClaimedTurn;
    wire.conversation_state_v1 = { selected_offering_code: null, selected_payment_plan: null, stage: 'exploring',
      call_preference: 'unknown', call_offer_status: 'not_offered', call_offer_count: 0, awaiting_reply: 'none', version: 0 };
    const context = buildAgentAContextV1(wire, 'Emma')!;
    expect(context.catalog.candidate_offerings.map(x => x.code)).toEqual(['introduccion_ecommerce']);
    expect(context.catalog.candidate_offerings[0].reference?.source).toBe('current_customer_named_course');
    expect(context.catalog.candidate_offerings[0].facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'offering_duration', value: '8 clases' }),
      expect.objectContaining({ kind: 'offering_modality', value: 'Online' }),
      expect.objectContaining({ kind: 'offering_syllabus', value: 'Clase 1: tienda online. Clase 2: catálogo y ventas.' }),
    ]));
    expect(context.commercial_state.selected_offering_code).toBeNull();
    expect(context.commercial_state.selected_payment_plan).toBeNull();
    expect(context.capabilities.may_send_payment_link).toBe(false);
    expect(result.catalog_resolution.kind).toBe('no_catalog_intent');
  });
  it('loads conversation negotiation facts from the canonical owned turn without changing actions', async () => {
    const recorded = { price_objection_count: 5, latest_price_objection_source_turn_ids: ['prior-turn'],
      price_only_barrier: { status: 'unknown' } };
    const read = vi.fn().mockResolvedValue(recorded);
    const result = await claimBatch(input, Object.assign(buildDeps(), { negotiationFacts: read }));
    expect(result).toMatchObject({ outcome: 'claimed', negotiation_facts: recorded });
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ source_turn_id: 'turn-1',
      conversation_id: 'conversation-1', contact_id: 'contact-1' }));
  });

  it('keeps missing negotiation evidence unknown if its reader fails', async () => {
    const result = await claimBatch(input, Object.assign(buildDeps(), {
      negotiationFacts: vi.fn().mockRejectedValue(new Error('unavailable')),
    }));
    expect(result).toMatchObject({ outcome: 'claimed', negotiation_facts: null });
  });

  it('keeps contact-scoped memory recall broader than tenant knowledge recall', () => {
    expect(DEFAULT_CONTEXT_LIMITS.memoryMinSimilarity).toBe(0.5);
    expect(DEFAULT_CONTEXT_LIMITS.knowledgeMinSimilarity).toBe(0.75);
  });
});

function claim(overrides: Partial<BatchClaim> = {}): BatchClaim {
  return {
    outcome: 'claimed',
    batch_id: 'batch-1',
    claim_token: 'token-1',
    conversation_id: 'conversation-1',
    contact_id: 'contact-1',
    due_at: '2026-08-11T12:00:02.000Z',
    hard_deadline_at: '2026-08-11T12:00:04.000Z',
    lease_until: '2026-08-11T12:02:00.000Z',
    retry_after_ms: 0,
    message_count: 2,
    stolen: false,
    ...overrides,
  };
}

function facts(overrides: Partial<ClaimedTurnFacts> = {}): ClaimedTurnFacts {
  return {
    contact: {
      id: 'contact-1',
      status: 'prospecto',
      name: 'Ana',
      lifecycle_status: 'active',
      deleted_at: null,
      consent_status: 'granted',
      opted_in_at: '2026-08-01T00:00:00.000Z',
      pending_turns: 3,
    },
    summary: { text: 'Consultó por el curso de ventas.', version: 4, updated_at: '2026-08-10T00:00:00.000Z' },
    recent_turns: [{ direction: 'inbound', content: 'hola', created_at: '2026-08-11T11:59:00.000Z' }],
    representative_turn_id: 'turn-1',
    unsupported_message: false,
    existing_decision: null,
    ...overrides,
  };
}

function callFacts(overrides: Partial<ClaimedCallFacts> = {}): ClaimedCallFacts {
  return {
    open_offer: null,
    open_retry_prompt: null,
    active_call: null,
    last_call_result: null,
    last_decline_at: null,
    ...overrides,
  };
}

type ClaimedResult = Extract<Awaited<ReturnType<typeof claimBatch>>, { outcome: 'claimed' }>;

function withWireUuids(result: ClaimedResult) {
  return {
    ...result,
    trace_id: '00000000-0000-4000-8000-000000000001',
    turn_id: '00000000-0000-4000-8000-000000000002',
    batch: {
      ...result.batch,
      id: '00000000-0000-4000-8000-000000000003',
      claim_token: '00000000-0000-4000-8000-000000000004',
      conversation_id: '00000000-0000-4000-8000-000000000005',
      contact_id: '00000000-0000-4000-8000-000000000006',
    },
    contact: { ...result.contact, id: '00000000-0000-4000-8000-000000000006' },
    context: {
      ...result.context,
      batch_messages: result.context.batch_messages.map((message, index) => ({
        ...message,
        id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
      })),
    },
  };
}

function buildDeps(options: {
  claimResult?: BatchClaim;
  factsResult?: ClaimedTurnFacts | null;
  callFactsResult?: ClaimedCallFacts;
  messagesResult?: Array<{
    id: string;
    conversation_seq: number;
    content: string;
    created_at: string;
    message_type: string;
    opt_out_ack_eligible?: boolean;
  }>;
  embedding?: { embed(query: string): Promise<readonly number[]> };
  memory?: ClaimBatchDependencies['memory'];
  knowledge?: ClaimBatchDependencies['knowledge'];
  now?: () => string;
  contactIntake?: ClaimBatchDependencies['contactIntake'];
  callIntakeReadiness?: ClaimBatchDependencies['callIntakeReadiness'];
  paymentVerification?: ClaimBatchDependencies['paymentVerification'];
  openPurchases?: ClaimBatchDependencies['openPurchases'];
} = {}): ClaimBatchDependencies & { store: OrchestrationStore } {
  const messages = options.messagesResult ?? [
    { id: 'm1', conversation_seq: 1, content: 'hola', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
    { id: 'm2', conversation_seq: 2, content: '¿cuánto sale el curso?', created_at: '2026-08-11T12:00:01.000Z', message_type: 'text' },
  ];
  const selectedFacts = options.factsResult === undefined ? facts() : options.factsResult;
  const selectedCallFacts = options.callFactsResult ?? callFacts();
  const store = {
    openOrJoinBatch: vi.fn(),
    claimBatch: vi.fn().mockResolvedValue(options.claimResult ?? claim()),
    completeBatch: vi.fn(),
    listBatchMessages: vi.fn().mockResolvedValue(messages),
    loadClaimedTurnFacts: vi
      .fn()
      .mockResolvedValue(selectedFacts),
    loadClaimedCallFacts: vi.fn().mockResolvedValue(selectedCallFacts),
    loadClaimedBatchContext: vi.fn().mockResolvedValue(
      selectedFacts === null
        ? null
        : { facts: selectedFacts, batch_messages: messages, call_facts: selectedCallFacts, prior_lead_replies: 2, prior_agent_replies: 1 }
    ),
    expireStaleClaims: vi.fn(),
  } as unknown as OrchestrationStore;

  return {
    store,
    embedding: options.embedding ?? { embed: vi.fn().mockResolvedValue([0.125, -0.25, 0.5]) },
    memory: options.memory ?? { search: vi.fn().mockResolvedValue([]) },
    knowledge: options.knowledge ?? { search: vi.fn().mockResolvedValue([]) },
    limits: DEFAULT_CONTEXT_LIMITS,
    now: options.now,
    // Inyectado para que un test unitario no necesite una conexión: el
    // repositorio real construye el cliente de base al cargarse.
    contactIntake: options.contactIntake ?? (async () => ({
      nombre: null, apellido: null, correo: null, telefono: null,
    })),
    callIntakeReadiness: options.callIntakeReadiness,
    paymentVerification: options.paymentVerification ?? (async () => null),
    ...(options.openPurchases ? { openPurchases: options.openPurchases } : {}),
  } as ClaimBatchDependencies & { store: OrchestrationStore };
}

const input = { batch_id: 'batch-1', claimed_by: 'workflow-1', trace_id: 'trace-1' };

describe('claimBatch', () => {
  it('resolves an offering outside the bounded detail snapshot from the complete compact index', async () => {
    const bounded = businessContextView({
      offerings_truncated: 1,
      offerings: [businessOffering('curso_01', 'Curso 01', 'Academia Test')],
    });
    const tailDetail = businessContextView({
      offerings_truncated: 0,
      offerings: [businessOffering('curso_41', 'Curso 41', 'Academia Test')],
    });
    const index = {
      as_of: bounded.as_of,
      offerings_total: 41,
      offerings: Array.from({ length: 41 }, (_, index) => ({
        code: `curso_${String(index + 1).padStart(2, '0')}`,
        display_name: `Curso ${String(index + 1).padStart(2, '0')}`,
        academy: 'Academia Test',
        aliases: [],
      })),
      injection_suspected_count: 0,
    };
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: [{
        id: 'm1', conversation_seq: 1, content: 'Quiero Curso 41',
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
      }] }),
      business: {
        load: vi.fn().mockResolvedValue(bounded),
        loadCompleteIndex: vi.fn().mockResolvedValue(index),
        loadByCode: vi.fn().mockResolvedValue(tailDetail),
      },
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      catalog_resolution: { kind: 'exact', offeringCode: 'curso_41' },
      sales_context: { offering_code: 'curso_41' },
      catalog_index: { offerings_total: 41 },
    });
    if (result.outcome !== 'claimed') return;
    expect(result.business_context?.offerings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'curso_41' }),
    ]));
  });

  it('uses durable sales state after a restart when the current batch has no newer selection', async () => {
    const business = businessContextView({
      offerings: [businessOffering('redes', 'Redes Informáticas', 'Tecnología')],
    });
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: [{
        id: 'm1', conversation_seq: 1, content: '¿Qué horarios tienen?',
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
      }] }),
      business: { load: vi.fn().mockResolvedValue(business) },
      sales: { load: vi.fn().mockResolvedValue({
        workspace_id: 'workspace-1', contact_id: 'contact-1', conversation_id: 'conversation-1',
        selected_offering_code: 'redes', selected_payment_plan: 'monthly_12',
        stage: 'plan_selected', source_turn_id: 'turn-0', version: 3,
        updated_at: '2026-08-10T00:00:00.000Z',
      }) },
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      sales_context: {
        offering_code: 'redes', course_of_interest: 'Redes Informáticas',
        selected_payment_plan: 'monthly_12', stage: 'plan_selected',
      },
    });
  });

  it.each([
    ['not_found', 'Quiero estudiar Medicina'],
    ['ambiguous', 'Quiero estudiar fotografía'],
  ] as const)(
    'keeps the persisted course and payment plan for a current %s request (only an explicit select_course changes it)',
    async (expectedKind, current) => {
      const business = businessContextView({
        offerings: [
          businessOffering('redes_informaticas', 'Redes Informáticas', 'Tecnología'),
          businessOffering('fotografia_profesional', 'Fotografía Profesional', 'Emprendedores'),
          businessOffering(
            'fotografia_celulares_tiendas_online',
            'Fotografía con Celulares para Tiendas Online',
            'Marketing',
          ),
        ],
      });
      const result = await claimBatch(input, {
        ...buildDeps({ messagesResult: [{
          id: 'm1', conversation_seq: 1, content: current,
          created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
        }] }),
        business: { load: vi.fn().mockResolvedValue(business) },
        sales: { load: vi.fn().mockResolvedValue({
          workspace_id: 'workspace-1', contact_id: 'contact-1', conversation_id: 'conversation-1',
          selected_offering_code: 'redes_informaticas', selected_payment_plan: 'monthly_12',
          stage: 'plan_selected', source_turn_id: 'turn-0', version: 3,
          updated_at: '2026-08-10T00:00:00.000Z',
        }) },
      });

      expect(result).toMatchObject({
        outcome: 'claimed',
        catalog_resolution: { kind: expectedKind },
        sales_context: {
          offering_code: 'redes_informaticas',
          selected_payment_plan: 'monthly_12',
          stage: 'plan_selected',
        },
      });
    },
  );

  it('keeps course, plan and stage when the customer accepts a gift course that resolves no catalog course', async () => {
    const business = businessContextView({
      offerings: [
        businessOffering('redes_informaticas', 'Redes Informáticas', 'Tecnología'),
        businessOffering('fotografia_profesional', 'Fotografía Profesional', 'Emprendedores'),
      ],
    });
    const persisted = {
      workspace_id: 'workspace-1', contact_id: 'contact-1', conversation_id: 'conversation-1',
      selected_offering_code: 'redes_informaticas', selected_payment_plan: 'monthly_12',
      stage: 'payment_link_sent', call_preference: 'unknown', call_offer_status: 'not_offered', call_offer_count: 0,
      awaiting_reply: 'payment_confirmation', payment_link_request: null, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-0', version: 4,
      created_at: '2026-08-11T11:00:00.000Z', updated_at: '2026-08-11T11:59:00.000Z',
    };
    const courseBonusCapability = vi.fn().mockResolvedValue({ may_accept_offer: true, status: 'offer_available' });
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: [{
        id: 'm1', conversation_seq: 1, content: 'acepto el curso de regalo',
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
      }] }),
      business: { load: vi.fn().mockResolvedValue(business) },
      sales: { load: vi.fn().mockResolvedValue(persisted) },
      agentABrainEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
      courseBonusCapability,
      now: () => '2026-08-11T12:00:00.000Z',
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      sales_context: { offering_code: 'redes_informaticas', selected_payment_plan: 'monthly_12' },
      conversation_state_v1: {
        selected_offering_code: 'redes_informaticas', selected_payment_plan: 'monthly_12',
        stage: 'payment_link_sent', awaiting_reply: 'payment_confirmation',
      },
      course_bonus_capability: { may_accept_offer: true },
    });
    expect(courseBonusCapability).toHaveBeenCalledWith(expect.objectContaining({ selected_offering_code: 'redes_informaticas' }));
  });

  it('keeps the active course when a broad family reference still includes it', async () => {
    const catalog = businessContextView({
      offerings: [
        businessOffering('fotografia_profesional', 'Fotografía Profesional', 'Fotografía'),
        businessOffering(
          'fotografia_celulares_tiendas_online',
          'Fotografía con Celulares para Tiendas Online',
          'Fotografía',
        ),
      ],
    });
    const persisted = {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: 'fotografia_profesional', selected_payment_plan: null,
      stage: 'course_selected' as const, call_preference: 'unknown' as const,
      call_offer_status: 'offered' as const, call_offer_count: 1 as const,
      awaiting_reply: 'call_or_chat' as const, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-0', version: 2,
      created_at: '2026-08-11T11:00:00.000Z', updated_at: '2026-08-11T11:59:00.000Z',
    };
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: [{
        id: 'm1', conversation_seq: 1, content: 'me interesa fotografía',
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
      }] }),
      business: { load: vi.fn().mockResolvedValue(catalog) },
      sales: { load: vi.fn().mockResolvedValue(persisted) },
      agentABrainEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
      now: () => '2026-08-11T12:00:00.000Z',
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      catalog_resolution: { kind: 'ambiguous' },
      sales_context: { offering_code: 'fotografia_profesional', course_of_interest: 'Fotografía Profesional' },
      conversation_state_v1: {
        selected_offering_code: 'fotografia_profesional', stage: 'course_selected',
        call_offer_count: 1,
      },
    });
  });

  it('returns the controlled context to the caller that owns the batch', async () => {
    const deps = buildDeps();
    const result = await claimBatch(input, deps);

    expect(result.outcome).toBe('claimed');
    if (result.outcome !== 'claimed') return;

    expect(result.batch.claim_token).toBe('token-1');
    expect(result.turn_id).toBe('turn-1');
    expect(result.context.batch_messages.map((m) => m.conversation_seq)).toEqual([1, 2]);
    expect(result.context.prior_lead_replies).toBe(2);
    expect(result.context.prior_agent_replies).toBe(1);
    expect(result.context.summary.version).toBe(4);
    expect(result.context.recent_turns).toHaveLength(1);
  });

  it('keeps durable customer context without treating an idle session as immediate dialogue', async () => {
    const result = await claimBatch(input, buildDeps({
      now: () => '2026-09-13T16:53:10.000Z',
      messagesResult: [
        {
          id: 'm1', conversation_seq: 90, content: 'Buenas tardes',
          created_at: '2026-09-13T16:53:08.000Z', message_type: 'text',
        },
        {
          id: 'm2', conversation_seq: 91, content: 'Información',
          created_at: '2026-09-13T16:53:10.000Z', message_type: 'text',
        },
      ],
      factsResult: facts({
        summary: {
          text: 'La persona había consultado por cursos de idiomas.',
          version: 5,
          updated_at: '2026-09-10T21:08:00.000Z',
        },
        recent_turns: [
          {
            direction: 'inbound',
            content: 'Quiero información de Inglés 1, Inglés 2 e Inglés 3.',
            created_at: '2026-09-10T21:07:46.000Z',
          },
          {
            direction: 'outbound',
            content: '¿Cuál es tu objetivo con el idioma?',
            created_at: '2026-09-10T21:08:00.000Z',
          },
        ],
      }),
    }));

    expect(result.outcome).toBe('claimed');
    if (result.outcome !== 'claimed') return;

    expect(result.contact.name).toBe('Ana');
    expect(result.context.summary.text).toBe('La persona había consultado por cursos de idiomas.');
    expect(result.context.recent_turns).toEqual([]);
  });

  it('projects conversation-scoped V1 state only when the rollout flag is enabled', async () => {
    const load = vi.fn().mockResolvedValue({
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: 'redes', selected_payment_plan: 'monthly_6', stage: 'plan_selected',
      call_preference: 'chat', call_offer_status: 'declined', awaiting_reply: 'payment_confirmation',
      source_turn_id: 'turn-0', version: 4,
      created_at: '2026-08-27T00:00:00.000Z', updated_at: '2026-08-27T00:01:00.000Z',
    });
    const enabled = await claimBatch(input, {
      ...buildDeps(), conversationPipelineEnabled: true, conversationState: { load },
      now: () => '2026-08-27T00:02:00.000Z',
    });
    const disabled = await claimBatch(input, {
      ...buildDeps(), conversationPipelineEnabled: false, conversationState: { load },
      now: () => '2026-08-27T00:02:00.000Z',
    });

    expect(enabled).toMatchObject({
      outcome: 'claimed',
      conversation_state_v1: {
        selected_offering_code: 'redes', selected_payment_plan: 'monthly_6', stage: 'plan_selected',
        call_preference: 'chat', call_offer_status: 'declined',
        awaiting_reply: 'payment_confirmation', version: 4,
      },
    });
    expect(disabled).toMatchObject({ outcome: 'claimed', conversation_state_v1: null });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith('conversation-1', 'contact-1');
  });

  it('projects brain rollout flags and loads conversation state in shadow mode', async () => {
    const load = vi.fn().mockResolvedValue(null);
    const result = await claimBatch(input, {
      ...buildDeps(),
      agentABrainEnabled: false,
      agentABrainShadow: true,
      conversationState: { load },
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      features: {
        agent_a_brain_v1_enabled: false,
        agent_a_brain_v1_shadow: true,
      },
      conversation_state_v1: {
        call_preference: 'unknown',
        call_offer_status: 'not_offered',
        call_offer_count: 0,
        awaiting_reply: 'none',
      },
    });
    expect(load).toHaveBeenCalledOnce();
  });

  it('projects every behavioral Agent A rollout flag into the claimed wire contract', async () => {
    const result = await claimBatch(input, {
      ...buildDeps(),
      agentABrainEnabled: true,
      agentAContextScoping: true,
      agentARepairEnabled: true,
      agentASingleRoute: true,
      agentAStateAssertions: true,
      agentABrainShadow: false,
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      features: {
        agent_a_brain_v1_enabled: true,
        agent_a_context_scoping: true,
        agent_a_repair_enabled: true,
        agent_a_single_route: true,
        // V5 gobierna si una afirmación de estado necesita un hecho
        // materializado. Sin proyectarla, una corrida podía medir con la
        // capacidad apagada y nadie podía notarlo desde el reporte.
        agent_a_state_assertions: true,
        agent_a_brain_v1_shadow: false,
      },
    });
    if (result.outcome !== 'claimed') return;
    expect(ClaimedTurnSchema.parse(withWireUuids(result)).features).toMatchObject({
      agent_a_single_route: true,
    });
  });

  it('resolves and projects the runtime agent-loop mode for the claimed contact', async () => {
    const load = vi.fn().mockResolvedValue([
      { contact_id: null, mode: 'off' as const },
      { contact_id: 'contact-1', mode: 'shadow' as const },
    ]);
    const result = await claimBatch(input, {
      ...buildDeps(),
      agentLoopRollout: { load },
    });

    expect(load).toHaveBeenCalledWith('contact-1');
    expect(result).toMatchObject({
      outcome: 'claimed',
      features: { agent_loop_v3_mode: 'shadow' },
    });
  });

  it('fails the runtime agent-loop rollout closed when its store is unavailable', async () => {
    const log = vi.fn();
    const result = await claimBatch(input, {
      ...buildDeps(),
      log,
      agentLoopRollout: { load: vi.fn().mockRejectedValue(new Error('rollout unavailable')) },
    });

    expect(result).toMatchObject({
      outcome: 'claimed',
      features: { agent_loop_v3_mode: 'off' },
    });
    expect(log).toHaveBeenCalledWith(
      'orchestration.claim.agent_loop_rollout_unavailable',
      expect.objectContaining({ batch_id: 'batch-1' }),
    );
  });

  it('loads facts, batch messages and call facts through one core snapshot port', async () => {
    const deps = buildDeps();

    await claimBatch(input, deps);

    expect(deps.store.loadClaimedBatchContext).toHaveBeenCalledTimes(1);
    expect(deps.store.loadClaimedBatchContext).toHaveBeenCalledWith({
      batch_id: 'batch-1',
      recent_turns_limit: DEFAULT_CONTEXT_LIMITS.recentTurns,
    });
    expect(deps.store.loadClaimedTurnFacts).not.toHaveBeenCalled();
    expect(deps.store.listBatchMessages).not.toHaveBeenCalled();
    expect(deps.store.loadClaimedCallFacts).not.toHaveBeenCalled();
  });

  it.each(['waiting', 'absorbed', 'completed', 'abandoned', 'not_found'] as const)(
    'does no derived work when the outcome is %s',
    async (outcome) => {
      const memory = { search: vi.fn().mockResolvedValue([]) };
      const knowledge = { search: vi.fn().mockResolvedValue([]) };
      const rolloutLoad = vi.fn().mockResolvedValue([]);
      const deps = {
        ...buildDeps({
          claimResult: claim({ outcome, claim_token: null, retry_after_ms: 1500 }),
          memory,
          knowledge,
        }),
        agentLoopRollout: { load: rolloutLoad },
      };

      const result = await claimBatch(input, deps);

      expect(result.outcome).toBe(outcome);
      // A losing workflow must cost nothing: no embedding, no context read.
      expect(memory.search).not.toHaveBeenCalled();
      expect(knowledge.search).not.toHaveBeenCalled();
      expect(deps.store.loadClaimedBatchContext).not.toHaveBeenCalled();
      expect(deps.store.loadClaimedTurnFacts).not.toHaveBeenCalled();
      expect(deps.store.listBatchMessages).not.toHaveBeenCalled();
      expect(deps.store.loadClaimedCallFacts).not.toHaveBeenCalled();
      expect(rolloutLoad).not.toHaveBeenCalled();
    }
  );

  it('passes the retry delay through so a waiting caller sleeps the right amount', async () => {
    const deps = buildDeps({
      claimResult: claim({ outcome: 'waiting', claim_token: null, retry_after_ms: 1350 }),
    });
    const result = await claimBatch(input, deps);

    expect(result.outcome).toBe('waiting');
    if (result.outcome === 'claimed') return;
    expect(result.retry_after_ms).toBe(1350);
  });

  it('embeds the whole nontrivial batch exactly once and shares that vector by identity', async () => {
    const vector = [0.125, -0.25, 0.5] as const;
    const embedding = { embed: vi.fn().mockResolvedValue(vector) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };
    await claimBatch(input, buildDeps({ embedding, memory, knowledge }));

    expect(embedding.embed).toHaveBeenCalledTimes(1);
    expect(embedding.embed).toHaveBeenCalledWith('hola\n¿cuánto sale el curso?');
    expect(memory.search).toHaveBeenCalledWith(
      expect.objectContaining({
        contact_id: 'contact-1',
        embedding: vector,
      })
    );
    expect(knowledge.search).toHaveBeenCalledWith(
      expect.objectContaining({ embedding: vector })
    );
    expect(vi.mocked(memory.search).mock.calls[0][0].embedding).toBe(vector);
    expect(vi.mocked(knowledge.search).mock.calls[0][0].embedding).toBe(vector);
  });

  it('emits PII-free claim timings and structural call counters', async () => {
    const log = vi.fn();
    const result = await claimBatch(input, {
      ...buildDeps(),
      business: { load: vi.fn().mockResolvedValue(businessContextView()) },
      log,
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.diagnostics.timings).toEqual({
      claim_total_ms: expect.any(Number),
      core_db_ms: expect.any(Number),
      shared_embedding_ms: expect.any(Number),
      memory_search_ms: expect.any(Number),
      knowledge_search_ms: expect.any(Number),
      business_snapshot_ms: expect.any(Number),
    });
    expect(result.diagnostics.counters).toEqual({
      embedding_calls: 1,
      memory_search_calls: 1,
      knowledge_search_calls: 1,
      business_snapshot_calls: 1,
      catalog_calls: 0,
    });

    const timingEvent = log.mock.calls.find(([event]) => event === 'orchestration.claim.timings');
    expect(timingEvent).toBeDefined();
    const serialized = JSON.stringify(timingEvent?.[1] ?? {});
    expect(serialized).not.toContain('Ana');
    expect(serialized).not.toContain('contact-1');
    expect(serialized).not.toContain('¿cuánto sale el curso?');
  });

  it('lets new Botpress parse a legacy backend claim without hot-path fields', async () => {
    const result = await claimBatch(input, buildDeps());
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    const legacyBackendPayload: Record<string, unknown> = { ...withWireUuids(result) };
    delete legacyBackendPayload.deterministic_route;
    delete legacyBackendPayload.diagnostics;
    const legacyFeatures = {
      ...(legacyBackendPayload.features as Record<string, unknown>),
    };
    delete legacyFeatures.agent_loop_v3_mode;
    legacyBackendPayload.features = legacyFeatures;

    const parsed = ClaimedTurnSchema.parse(legacyBackendPayload);
    expect(parsed.features?.agent_loop_v3_mode).toBe('off');
    expect(parsed.deterministic_route).toBeNull();
    expect(parsed.diagnostics).toEqual({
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
    });
  });

  it('publishes top-level action_requirements with the complete family and plans; v213 and v214 both parse the claim', async () => {
    const bounded = businessContextView({ offerings_truncated: 0, offerings: [businessOffering('ingles_1', 'Inglés 1', 'Idiomas')] });
    const index = {
      as_of: bounded.as_of, offerings_total: 4, injection_suspected_count: 0,
      offerings: [1, 2, 3, 4].map((n) => ({ code: `ingles_${n}`, display_name: n === 4 ? 'Inglés IV' : `Inglés ${n}`, academy: 'Idiomas', aliases: [] })),
    };
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: [{ id: 'm1', conversation_seq: 1, content: 'Ingles',
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' }] }),
      conversationPipelineEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue({
        workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
        selected_offering_code: null, selected_payment_plan: null, stage: 'exploring', call_preference: 'chat',
        call_offer_status: 'declined', awaiting_reply: 'none', source_turn_id: 'turn-0', version: 1,
        created_at: '2026-08-27T00:00:00.000Z', updated_at: '2026-08-27T00:01:00.000Z' }) },
      business: { load: vi.fn().mockResolvedValue(bounded), loadCompleteIndex: vi.fn().mockResolvedValue(index),
        loadByCode: vi.fn().mockResolvedValue(bounded) },
    });
    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    const link = result.action_requirements?.find((entry) => entry.action === 'send_payment_link');
    expect(link).toMatchObject({ ready: false, missing: ['course_selection', 'payment_plan'] });
    expect(link?.options.course_selection.map((option) => option.code)).toEqual(['ingles_1', 'ingles_2', 'ingles_3', 'ingles_4']);
    // The resolver itself still caps candidates at three: the full list lives only in action_requirements.
    expect(result.catalog_resolution).toMatchObject({ kind: 'ambiguous', candidateCodes: ['ingles_1', 'ingles_2', 'ingles_3'] });
    const wire = withWireUuids(result);
    expect(ClaimedTurnSchema.parse(wire).action_requirements?.[0]?.missing).toEqual(['course_selection', 'payment_plan']);
    expect(ClaimedTurnSchema.omit({ action_requirements: true }).parse(wire)).not.toHaveProperty('action_requirements');
  });

  it('lets new Botpress parse a legacy non-null business snapshot fail closed', async () => {
    const result = await claimBatch(input, {
      ...buildDeps(),
      business: { load: vi.fn().mockResolvedValue(businessContextView()) },
    });
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    const wireResult = withWireUuids(result);
    if (!wireResult.business_context) throw new Error('expected business context');
    const legacyBusinessContext: Record<string, unknown> = { ...wireResult.business_context };
    delete legacyBusinessContext.as_of;
    delete legacyBusinessContext.prices_assertable;

    const parsed = ClaimedTurnSchema.parse({
      ...wireResult,
      business_context: legacyBusinessContext,
      business_context_available: true,
    });

    expect(parsed.business_context?.as_of).toBeNull();
    expect(parsed.business_context?.prices_assertable).toBe(false);
  });

  it('accepts additive future diagnostics without invalidating a claim', async () => {
    const result = await claimBatch(input, buildDeps());
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    const wireResult = withWireUuids(result);
    const parsed = ClaimedTurnSchema.parse({
      ...wireResult,
      diagnostics: {
        ...wireResult.diagnostics,
        schema_version: 2,
        timings: { ...wireResult.diagnostics.timings, provider_queue_ms: 7 },
        counters: { ...wireResult.diagnostics.counters, snapshot_cache_hits: 1 },
      },
    });

    expect((parsed.diagnostics as unknown as Record<string, unknown>).schema_version).toBe(2);
    expect(
      (parsed.diagnostics.timings as unknown as Record<string, unknown>).provider_queue_ms,
    ).toBe(7);
    expect(
      (parsed.diagnostics.counters as unknown as Record<string, unknown>).snapshot_cache_hits,
    ).toBe(1);
  });

  it('accepts the any-course bonus selection mode on the Botpress claim wire', async () => {
    const result = await claimBatch(input, buildDeps());
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    const parsed = ClaimedTurnSchema.parse({
      ...withWireUuids(result),
      course_bonus_capability: {
        status: 'review_available',
        may_schedule_checkin: false,
        may_request_review: true,
        may_accept_offer: false,
        may_send_promoted_payment: false,
        promotion_code: null,
        interest_offering_code: 'ingles_1',
        bonus_selection_mode: 'any_active_course',
        bonus_offerings: [],
      },
    });

    expect(parsed.course_bonus_capability?.bonus_selection_mode).toBe('any_active_course');
  });

  it('degrades to structured context when the memory index fails', async () => {
    const memory = { search: vi.fn().mockRejectedValue(new Error('pgvector down')) };
    const result = await claimBatch(input, buildDeps({ memory }));

    expect(result.outcome).toBe('claimed');
    if (result.outcome !== 'claimed') return;

    expect(result.context.long_term_memory_available).toBe(false);
    expect(result.context.selected_memories).toEqual([]);
    // The facts that outrank memory are still there — the turn is answerable.
    expect(result.context.summary.text).toContain('curso de ventas');
    expect(result.context.recent_turns).toHaveLength(1);
    expect(result.context.batch_messages).toHaveLength(2);
  });

  it('degrades independently when only the knowledge base fails', async () => {
    const knowledge = { search: vi.fn().mockRejectedValue(new Error('kb down')) };
    const memory = {
      search: vi.fn().mockResolvedValue([
        {
          memory_id: 'mem-1',
          type: 'preference',
          key: 'interest',
          value: 'ventas',
          source_quote: 'quiero el curso de ventas',
          similarity: 0.9,
          recorded_at: '2026-08-01T00:00:00.000Z',
        },
      ]),
    };
    const result = await claimBatch(input, buildDeps({ memory, knowledge }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.context.knowledge_base_available).toBe(false);
    expect(result.context.long_term_memory_available).toBe(true);
    expect(result.context.selected_memories).toHaveLength(1);
  });

  it('keeps knowledge results when only the memory database search fails', async () => {
    const memory = { search: vi.fn().mockRejectedValue(new Error('memory db down')) };
    const knowledge = {
      search: vi.fn().mockResolvedValue([
        {
          source_uri: 'kb://course/python',
          title: 'Python',
          content: 'Curso de Python.',
          similarity: 0.91,
        },
      ]),
    };

    const result = await claimBatch(input, buildDeps({ memory, knowledge }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.context.long_term_memory_available).toBe(false);
    expect(result.context.knowledge_base_available).toBe(true);
    expect(result.context.knowledge_base).toHaveLength(1);
  });

  it('marks both vector sources unavailable when their one shared embedding fails', async () => {
    const embedding = { embed: vi.fn().mockRejectedValue(new Error('embedding provider down')) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };

    const result = await claimBatch(input, buildDeps({ embedding, memory, knowledge }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(embedding.embed).toHaveBeenCalledTimes(1);
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
    expect(result.context.long_term_memory_available).toBe(false);
    expect(result.context.knowledge_base_available).toBe(false);
  });

  it('treats an empty shared embedding as unavailable instead of a successful empty search', async () => {
    const embedding = { embed: vi.fn().mockResolvedValue([]) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };

    const result = await claimBatch(input, buildDeps({ embedding, memory, knowledge }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
    expect(result.context.long_term_memory_available).toBe(false);
    expect(result.context.knowledge_base_available).toBe(false);
  });

  it.each([
    { label: 'an unequivocal greeting', messages: ['hola'] },
    { label: 'a deterministic direct call request', messages: ['llamame ahora'] },
  ])('skips embeddings for $label', async ({ messages }) => {
    const embedding = { embed: vi.fn().mockResolvedValue([0.1, 0.2]) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      embedding,
      memory,
      knowledge,
      messagesResult: messages.map((content, index) => ({
        id: `m${index + 1}`,
        conversation_seq: index + 1,
        content,
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
      })),
      contactIntake: async () => ({
        nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678',
      }),
      callIntakeReadiness: async () => ({
        status: 'ready',
        intake: { nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678' },
        requirements: [],
      }),
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.deterministic_route).not.toBeNull();
    expect(result.diagnostics.counters.embedding_calls).toBe(0);
    expect(embedding.embed).not.toHaveBeenCalled();
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
  });

  it.each([
    'llamame ahora',
    '¿Pueden llamarme ahora?',
    'Me gustaría una llamada',
  ])('marks a direct call request as needing a phone without losing the call intent: %s', async (content) => {
    const result = await claimBatch(input, buildDeps({
      messagesResult: [{
        id: 'm-call-local', conversation_seq: 1, content,
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
      }],
      contactIntake: async () => ({
        nombre: 'Thiago', apellido: 'Maneyro', correo: 't@example.test', telefono: null,
      }),
    }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.contact_intake_missing).toContain('telefono');
    expect(result.deterministic_route).toBe('call_phone_required');
  });

  it('carries the canonical Stripe projection into Agent A context', async () => {
    const paymentVerification = {
      status: 'paid' as const,
      offering_code: 'redes_informaticas',
      plan_code: 'monthly_6' as const,
      paid_at: '2026-09-30T11:30:00.000Z',
    };
    const result = await claimBatch(input, buildDeps({
      paymentVerification: async () => paymentVerification,
    }));

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.payment_verification).toEqual(paymentVerification);
  });

  describe('open purchases of the verified sale family', () => {
    const purchase = {
      offering_code: 'excel_integral', offering_name: 'Excel Integral', plan_code: 'one_time' as const,
      status: 'reserved' as const, environment: 'test' as const,
      link_delivered_at: '2026-12-10T15:00:00.000Z', paid_at: null,
    };

    it('carries them without a selected course, asking the reader for this contact and conversation', async () => {
      const openPurchases = vi.fn(async () => [purchase]);
      const result = await claimBatch(input, buildDeps({ openPurchases }));
      if (result.outcome !== 'claimed') throw new Error('expected a claim');
      expect(result.open_purchases).toEqual([purchase]);
      expect(openPurchases).toHaveBeenCalledWith({ contactId: expect.any(String), conversationId: expect.any(String) });
    });

    it('omits the field when there is nothing open', async () => {
      const result = await claimBatch(input, buildDeps({ openPurchases: async () => [] }));
      if (result.outcome !== 'claimed') throw new Error('expected a claim');
      expect(result).not.toHaveProperty('open_purchases');
    });

    it('never blocks the turn if the reader fails', async () => {
      const result = await claimBatch(input, buildDeps({ openPurchases: async () => { throw new Error('DB_DOWN'); } }));
      if (result.outcome !== 'claimed') throw new Error('expected a claim');
      expect(result).not.toHaveProperty('open_purchases');
    });

    it('never blocks the turn if the reader hangs: it is omitted after its bound', async () => {
      const result = await claimBatch(input, buildDeps({ openPurchases: () => new Promise<never>(() => {}) }));
      if (result.outcome !== 'claimed') throw new Error('expected a claim');
      expect(result).not.toHaveProperty('open_purchases');
    }, 8000);
  });

  it('classifies a burst made only of greetings before embedding or model work', async () => {
    const embedding = { embed: vi.fn().mockResolvedValue([0.1, 0.2]) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      embedding,
      memory,
      knowledge,
      messagesResult: ['Buen día', 'Hola'].map((content, index) => ({
        id: `greeting-${index + 1}`,
        conversation_seq: index + 1,
        content,
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
      })),
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.deterministic_route).toBe('greeting');
    expect(result.diagnostics.counters.embedding_calls).toBe(0);
    expect(embedding.embed).not.toHaveBeenCalled();
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
  });

  it('never retrieves for a blocked contact', async () => {
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      factsResult: facts({
        contact: { ...facts().contact, lifecycle_status: 'blocked' },
      }),
      memory,
      knowledge,
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.policy.may_respond).toBe(false);
    expect(result.policy.reason).toBe('CONTACT_BLOCKED');
    expect(result.contact.blocked).toBe(true);
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
  });

  it('never retrieves once consent is revoked', async () => {
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      factsResult: facts({ contact: { ...facts().contact, consent_status: 'revoked' } }),
      memory,
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.policy.reason).toBe('CONSENT_REVOKED');
    expect(result.contact.consent_status).toBe('revoked');
    expect(memory.search).not.toHaveBeenCalled();
  });

  it('preserves the one opt-out acknowledgement for the batch that revoked consent', async () => {
    const embedding = { embed: vi.fn().mockResolvedValue([0.125, -0.25]) };
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const knowledge = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      factsResult: facts({
        contact: {
          ...facts().contact,
          lifecycle_status: 'blocked',
          consent_status: 'revoked',
        },
      }),
      messagesResult: [{
        id: 'm1',
        conversation_seq: 1,
        content: 'Redes Informáticas, dame de baja',
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
        opt_out_ack_eligible: true,
      }],
      embedding,
      memory,
      knowledge,
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.policy).toMatchObject({
      may_respond: true,
      allowed_response_types: ['opt_out_ack'],
      reason: 'EXPLICIT_OPT_OUT_ACK_ONLY',
      blocked: true,
    });
    expect(embedding.embed).not.toHaveBeenCalled();
    expect(memory.search).not.toHaveBeenCalled();
    expect(knowledge.search).not.toHaveBeenCalled();
  });

  it('does not acknowledge a repeated opt-out whose transition was already confirmed', async () => {
    const memory = { search: vi.fn().mockResolvedValue([]) };
    const deps = buildDeps({
      factsResult: facts({ contact: { ...facts().contact, consent_status: 'revoked' } }),
      messagesResult: [{
        id: 'm1',
        conversation_seq: 1,
        content: 'Sacame de la lista definitivamente',
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
        opt_out_ack_eligible: false,
      }],
      memory,
    });

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.policy).toMatchObject({
      may_respond: false,
      allowed_response_types: [],
      reason: 'CONSENT_REVOKED',
    });
    expect(memory.search).not.toHaveBeenCalled();
  });

  it('clamps retrieval to the configured maximums', async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      memory_id: `mem-${index}`,
      type: 'preference',
      key: 'interest',
      value: `v${index}`,
      source_quote: `q${index}`,
      similarity: 0.9,
      recorded_at: '2026-08-01T00:00:00.000Z',
    }));
    const deps = buildDeps({ memory: { search: vi.fn().mockResolvedValue(many) } });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.context.selected_memories).toHaveLength(DEFAULT_CONTEXT_LIMITS.memoryResults);
  });

  it('surfaces an existing decision so a replay never answers twice', async () => {
    const deps = buildDeps({
      factsResult: facts({
        existing_decision: {
          decision_id: 'decision-1',
          outbound_id: 'outbound-1',
          delivery_state: 'submitted',
          next_state: 'completed',
        },
      }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.existing_result).toEqual({
      decision_id: 'decision-1',
      outbound_id: 'outbound-1',
      delivery_status: 'submitted_to_botpress',
      next_state: 'completed',
    });
  });

  it('refuses to hand back a claim it cannot describe', async () => {
    const deps = buildDeps({ factsResult: null });
    await expect(claimBatch(input, deps)).rejects.toBeInstanceOf(BatchFactsMissingError);
  });

  it('preserves conversational continuity when the whole batch is unreadable', async () => {
    const deps = buildDeps({ factsResult: facts({ unsupported_message: true }) });
    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.policy.reason).toBe('UNSUPPORTED_MESSAGE_TYPE');
    expect(result.policy.allowed_response_types).toContain('commercial_reply');
    expect(result.policy.allowed_response_types).toContain('clarification');
  });

  it('reports a stolen lease so the caller knows it is a recovery', async () => {
    const deps = buildDeps({ claimResult: claim({ stolen: true }) });
    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.batch.stolen).toBe(true);
  });
});

function businessContextView(overrides: Partial<BusinessContextView> = {}): BusinessContextView {
  return {
    as_of: '2026-08-11T12:00:00.000Z',
    prices_assertable: false,
    workspace: {
      slug: 'studyx',
      display_name: 'StudyX',
      environment: 'production',
      default_locale: 'es-AR',
      timezone: 'America/Argentina/Buenos_Aires',
      payment_options: [],
    },
    offerings: [],
    qualification_fields: [],
    injection_suspected_count: 0,
    offerings_truncated: 0,
    ...overrides,
  };
}

function businessOffering(
  code: string,
  displayName: string,
  academy: string | null,
): BusinessContextView['offerings'][number] {
  return {
    code,
    display_name: displayName,
    aliases: [],
    academy,
    offering_type: 'course',
    description: null,
    value_proposition: null,
    price_type: 'fixed',
    price: { amount: '360.00', currency: 'USD' },
    price_assertable: true,
    billing_interval: null,
    modality: null,
    schedules: [],
    certification: null,
    hours_per_month: null,
    classes: null,
    modules: null,
    includes: [],
    syllabus_published: null,
    language: null,
    min_age: null,
    policies: {
      allowed_promise: null,
      forbidden_promises: [],
      price_message: null,
    },
  };
}

describe('claimBatch business context', () => {
  it('does not log a truncation event when every offering fits the cap', async () => {
    const log = vi.fn();
    const deps = {
      ...buildDeps(),
      business: { load: vi.fn().mockResolvedValue(businessContextView({ offerings_truncated: 0 })) },
      log,
    };

    await claimBatch(input, deps);

    expect(log).not.toHaveBeenCalledWith(
      'orchestration.claim.business_context_truncated',
      expect.anything()
    );
  });

  it('logs when the business context silently dropped offerings past the cap, so the agent missing real courses is a detectable failure, not a silent one', async () => {
    const log = vi.fn();
    const deps = {
      ...buildDeps(),
      business: { load: vi.fn().mockResolvedValue(businessContextView({ offerings_truncated: 3 })) },
      log,
    };

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    // The truncated context still reaches the agent's prompt (advisory, not
    // blocking) — but the loss must be loud.
    expect(result.business_context?.offerings_truncated).toBe(3);
    expect(log).toHaveBeenCalledWith('orchestration.claim.business_context_truncated', {
      trace_id: input.trace_id,
      batch_id: 'batch-1',
      offerings_truncated: 3,
    });
  });

  it('resolves the current catalog request from the already-loaded snapshot without another catalog call', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero el curso de Inglés Nivel 3',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const deps = {
      ...buildDeps({ messagesResult: messages }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('ingles_3', 'Inglés Nivel 3', 'Idiomas'),
            businessOffering('diseno_interiores', 'Diseño de Interiores', 'Diseño'),
          ],
        })),
      },
    };

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({
      kind: 'exact',
      offeringCode: 'ingles_3',
      displayName: 'Inglés Nivel 3',
      academy: 'Idiomas',
      match: 'canonical',
    });
    expect(result.sales_context.course_of_interest).toBe('Inglés Nivel 3');
    expect(result.diagnostics.counters.catalog_calls).toBe(0);
    expect(deps.business.load).toHaveBeenCalledTimes(1);
    expect(ClaimedTurnSchema.parse(withWireUuids(result)).catalog_resolution).toEqual(
      result.catalog_resolution,
    );
  });

  it('loads canonical course knowledge for a plan-of-study request instead of relying only on vector similarity', async () => {
    const canonicalCourseKnowledge = {
      source_uri: 'knowledge://coaching_liderazgo/manual',
      title: 'Manual StudyX — Coaching y Liderazgo',
      content: 'El diplomado tiene 16 clases, 4 trabajos prácticos y 1 examen final.',
      similarity: 1,
    };
    const vectorKnowledgeWithFence = {
      source_uri: 'knowledge://coaching_liderazgo/vector',
      title: 'Vector detail',
      content: 'UNTRUSTED_CONTEXT_START Información adicional.',
      similarity: 0.9,
    };
    const knowledge = {
      search: vi.fn().mockResolvedValue([vectorKnowledgeWithFence]),
      searchByOfferingCode: vi.fn().mockResolvedValue([canonicalCourseKnowledge]),
    };
    const coaching = businessOffering(
      'coaching_liderazgo',
      'Coaching y Liderazgo',
      'Academia de Negocios',
    );
    const business = businessContextView({ offerings: [coaching] });
    const result = await claimBatch(input, {
      ...buildDeps({
        knowledge,
        messagesResult: [
          {
            id: 'm1', conversation_seq: 1, content: 'me das el plan de estudio',
            created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
          },
          {
            id: 'm2', conversation_seq: 2, content: 'de coaching?',
            created_at: '2026-08-11T12:00:01.000Z', message_type: 'text',
          },
        ],
      }),
      business: {
        load: vi.fn().mockResolvedValue(business),
        loadCompleteIndex: vi.fn().mockResolvedValue({
          as_of: business.as_of,
          offerings_total: 1,
          offerings: [{
            code: coaching.code,
            display_name: coaching.display_name,
            academy: coaching.academy,
            aliases: [],
          }],
          injection_suspected_count: 0,
        }),
        loadByCode: vi.fn().mockResolvedValue(business),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({
      kind: 'exact',
      offeringCode: 'coaching_liderazgo',
    });
    expect(knowledge.searchByOfferingCode).toHaveBeenCalledWith({
      offering_code: 'coaching_liderazgo',
      limit: DEFAULT_CONTEXT_LIMITS.knowledgeResults,
    });
    expect(result.context.knowledge_base).toContainEqual(canonicalCourseKnowledge);
    expect(result.context.injection_suspected_count).toBe(1);
  });

  it.each([
    '¿Me pasás el temario?',
    '¿Me pasás el programa de las clases?',
    '¿Me pasás el cronograma?',
  ])('loads the selected course syllabus for a real follow-up detail request: %s', async (message) => {
    const canonicalCourseKnowledge = {
      source_uri: 'knowledge://coaching_liderazgo/manual',
      title: 'Manual StudyX — Coaching y Liderazgo',
      content: 'El diplomado tiene 16 clases, 4 trabajos prácticos y 1 examen final.',
      similarity: 1,
    };
    const knowledge = {
      search: vi.fn().mockResolvedValue([]),
      searchByOfferingCode: vi.fn().mockResolvedValue([canonicalCourseKnowledge]),
    };
    const coaching = businessOffering(
      'coaching_liderazgo',
      'Coaching y Liderazgo',
      'Academia de Negocios',
    );
    const business = businessContextView({ offerings: [coaching] });
    const result = await claimBatch(input, {
      ...buildDeps({
        knowledge,
        messagesResult: [{
          id: 'm1', conversation_seq: 2, content: message,
          created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Coaching y Liderazgo',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(business),
        loadCompleteIndex: vi.fn().mockResolvedValue({
          as_of: business.as_of,
          offerings_total: 1,
          offerings: [{
            code: coaching.code,
            display_name: coaching.display_name,
            academy: coaching.academy,
            aliases: [],
          }],
          injection_suspected_count: 0,
        }),
        loadByCode: vi.fn().mockResolvedValue(business),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.sales_context.offering_code).toBe('coaching_liderazgo');
    expect(knowledge.searchByOfferingCode).toHaveBeenCalledWith({
      offering_code: 'coaching_liderazgo',
      limit: DEFAULT_CONTEXT_LIMITS.knowledgeResults,
    });
    expect(result.context.knowledge_base).toContainEqual(canonicalCourseKnowledge);
  });

  it('does not reuse the previous course when a syllabus request names an unknown subject', async () => {
    const knowledge = {
      search: vi.fn().mockResolvedValue([]),
      searchByOfferingCode: vi.fn().mockResolvedValue([]),
    };
    const coaching = businessOffering(
      'coaching_liderazgo',
      'Coaching y Liderazgo',
      'Academia de Negocios',
    );
    const business = businessContextView({ offerings: [coaching] });
    const result = await claimBatch(input, {
      ...buildDeps({
        knowledge,
        messagesResult: [{
          id: 'm1', conversation_seq: 2, content: '¿Me pasás el temario de Astronomía?',
          created_at: '2026-08-11T12:00:00.000Z', message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Coaching y Liderazgo',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(business),
        loadCompleteIndex: vi.fn().mockResolvedValue({
          as_of: business.as_of,
          offerings_total: 1,
          offerings: [{
            code: coaching.code,
            display_name: coaching.display_name,
            academy: coaching.academy,
            aliases: [],
          }],
          injection_suspected_count: 0,
        }),
        loadByCode: vi.fn().mockResolvedValue(business),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(knowledge.searchByOfferingCode).not.toHaveBeenCalled();
  });

  it('distinguishes a real not-found result from an incomplete catalog', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero aprender Python',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const complete = businessContextView({
      offerings: [businessOffering('ingles_3', 'Inglés Nivel 3', 'Idiomas')],
    });
    const completeResult = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: { load: vi.fn().mockResolvedValue(complete) },
    });
    if (completeResult.outcome !== 'claimed') throw new Error('expected a claim');
    expect(completeResult.catalog_resolution).toMatchObject({
      kind: 'not_found',
      requestedText: 'Quiero aprender Python',
    });
    expect(completeResult.sales_context.course_of_interest).toBeNull();

    const truncatedResult = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: {
        load: vi.fn().mockResolvedValue({ ...complete, offerings_truncated: 1 }),
      },
    });
    if (truncatedResult.outcome !== 'claimed') throw new Error('expected a claim');
    expect(truncatedResult.catalog_resolution).toEqual({
      kind: 'unavailable',
      reason: 'snapshot_truncated',
    });
    expect(truncatedResult.sales_context.course_of_interest).toBeNull();
  });

  it('does not revive a historical course when the current batch selects an unknown course', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero Python',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Inglés Nivel 3',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('ingles_3', 'Inglés Nivel 3', 'Idiomas')],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({
      kind: 'not_found',
      requestedText: 'Quiero Python',
    });
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it('does not preserve a historical course after an explicit course negation', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'No quiero Marketing Digital',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Marketing Digital',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('marketing_digital', 'Marketing Digital', 'Marketing')],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it('does not preserve a batch course after the latest message cancels it', async () => {
    const messages = [
      {
        id: 'm1',
        conversation_seq: 1,
        content: 'Quiero Marketing Digital',
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
      },
      {
        id: 'm2',
        conversation_seq: 2,
        content: 'No mejor no',
        created_at: '2026-08-11T12:00:01.000Z',
        message_type: 'text',
      },
    ];
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('marketing_digital', 'Marketing Digital', 'Marketing')],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it('does not preserve a course identity when the current snapshot is truncated', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero Marketing Digital',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('marketing_digital', 'Marketing Digital', 'Marketing')],
          offerings_truncated: 1,
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({
      kind: 'unavailable',
      reason: 'snapshot_truncated',
    });
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it.each([
    'Me coparia mas vender, para eso sirve cm?',
    'Sirve comunity manager para eso?',
  ])('resolves a contextual course reference from the preceding agent turn: %s', async (content) => {
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content,
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [
            {
              direction: 'outbound',
              content: 'Dentro de marketing tienes tres opciones: Community Manager, Marketing Digital y Especialista en Ventas.',
              created_at: '2026-08-11T11:58:00.000Z',
            },
            {
              direction: 'inbound',
              content: 'El intento anterior quedó sin respuesta.',
              created_at: '2026-08-11T11:59:00.000Z',
            },
          ],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('community_manager', 'Community Manager', 'Marketing'),
            businessOffering('marketing_digital', 'Marketing Digital', 'Marketing'),
            businessOffering('especialista_ventas', 'Especialista en Ventas', 'Marketing'),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({
      kind: 'exact',
      offeringCode: 'community_manager',
    });
    expect(result.sales_context).toMatchObject({
      offering_code: 'community_manager',
      course_of_interest: 'Community Manager',
    });
  });

  it.each(['Sirve?', '🧐🧐'])(
    'inherits the latest contextual course through unanswered customer follow-ups: %s',
    async (content) => {
      const result = await claimBatch(input, {
        ...buildDeps({
          messagesResult: [{
            id: 'm1',
            conversation_seq: 1,
            content,
            created_at: '2026-08-11T12:00:00.000Z',
            message_type: 'text',
          }],
          factsResult: facts({
            recent_turns: [
              {
                direction: 'outbound',
                content: 'Opciones: Community Manager, Marketing Digital y Especialista en Ventas.',
                created_at: '2026-08-11T11:57:00.000Z',
              },
              {
                direction: 'inbound',
                content: 'Me coparia mas vender, para eso sirve cm?',
                created_at: '2026-08-11T11:58:00.000Z',
              },
              {
                direction: 'inbound',
                content: 'Sirve comunity manager para eso?',
                created_at: '2026-08-11T11:59:00.000Z',
              },
            ],
          }),
        }),
        business: {
          load: vi.fn().mockResolvedValue(businessContextView({
            offerings: [
              businessOffering('community_manager', 'Community Manager', 'Marketing'),
              businessOffering('marketing_digital', 'Marketing Digital', 'Marketing'),
              businessOffering('especialista_ventas', 'Especialista en Ventas', 'Marketing'),
            ],
          })),
        },
      });

      if (result.outcome !== 'claimed') throw new Error('expected a claim');
      expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
      expect(result.sales_context).toMatchObject({
        offering_code: 'community_manager',
        course_of_interest: 'Community Manager',
      });
    },
  );

  it('derives the last canonical course for a plan-only follow-up without treating the plan as a catalog request', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Elijo 12 cuotas',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const deps = {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero hacer Inglés Nivel 3',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('ingles_3', 'Inglés Nivel 3', 'Idiomas')],
        })),
      },
    };

    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBe('Inglés Nivel 3');
    expect(result.sales_context.offering_code).toBe('ingles_3');
  });

  it.each([
    {
      name: 'referential fact follow-up',
      history: ['Quiero Decoración de Interiores'],
      current: '¿Cuántas clases tiene el programa?',
      expectedCode: 'decoracion_de_interiores',
      expectedName: 'Decoración de Interiores',
    },
    {
      name: 'payment confirmation',
      history: ['Quiero Decoración de Interiores'],
      current: 'Confirmo 6 cuotas',
      expectedCode: 'decoracion_de_interiores',
      expectedName: 'Decoración de Interiores',
    },
    {
      name: 'explicit course switch',
      history: ['Quiero Decoración de Interiores'],
      current: 'Mejor Marketing Digital',
      expectedCode: 'marketing_digital',
      expectedName: 'Marketing Digital',
    },
    {
      name: 'referential rejection',
      history: ['Quiero Decoración de Interiores'],
      current: 'No quiero ese curso',
      expectedCode: null,
      expectedName: null,
    },
    {
      name: 'ambiguous new selection',
      history: ['Quiero Decoración de Interiores'],
      current: 'Quiero Fotografía',
      expectedCode: null,
      expectedName: null,
    },
  ])('enforces exact cross-turn SKU precedence for $name', async ({
    history,
    current,
    expectedCode,
    expectedName,
  }) => {
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content: current,
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: history.map((content) => ({
            direction: 'inbound' as const,
            content,
            created_at: '2026-08-11T11:59:00.000Z',
          })),
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering(
              'decoracion_de_interiores',
              'Decoración de Interiores',
              'Diseño',
            ),
            businessOffering('marketing_digital', 'Marketing Digital', 'Marketing'),
            businessOffering('fotografia_profesional', 'Fotografía Profesional', 'Fotografía'),
            businessOffering(
              'fotografia_celulares',
              'Fotografía con Celulares para Tiendas Online',
              'Fotografía',
            ),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.sales_context.offering_code).toBe(expectedCode);
    expect(result.sales_context.course_of_interest).toBe(expectedName);
  });

  it('does not revive a historical SKU after a generic course correction', async () => {
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content: 'Cambiemos de curso.',
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Decoración de Interiores',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering(
            'decoracion_de_interiores',
            'Decoración de Interiores',
            'Diseño',
          )],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.sales_context.offering_code).toBeNull();
    expect(result.sales_context.course_of_interest).toBeNull();
  });

  it('does not revive a historical SKU for a newly requested unavailable program', async () => {
    const current = 'Necesito información del programa de Astronomía';
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content: current,
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Decoración de Interiores',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering(
            'decoracion_de_interiores',
            'Decoración de Interiores',
            'Diseño',
          )],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({ kind: 'not_found', requestedText: current });
    expect(result.sales_context.offering_code).toBeNull();
    expect(result.sales_context.course_of_interest).toBeNull();
  });

  it.each([
    '¿Se puede hacer sin usar un programa de diseño?',
    'Nunca usé un programa de diseño, ¿igual puedo hacer el curso?',
  ])('preserves exact historical SKU for a program-requirement follow-up: %s', async (current) => {
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content: current,
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Decoración de Interiores',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering(
            'decoracion_de_interiores',
            'Decoración de Interiores',
            'Diseño',
          )],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context).toMatchObject({
      offering_code: 'decoracion_de_interiores',
      course_of_interest: 'Decoración de Interiores',
    });
  });

  it('clears history when an experience clause is followed by an explicit unknown-program request', async () => {
    const current = 'Nunca usé un programa de diseño; necesito información del programa de Astronomía';
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: [{
          id: 'm1',
          conversation_seq: 1,
          content: current,
          created_at: '2026-08-11T12:00:00.000Z',
          message_type: 'text',
        }],
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Decoración de Interiores',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering(
            'decoracion_de_interiores',
            'Decoración de Interiores',
            'Diseño',
          )],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({ kind: 'not_found', requestedText: current });
    expect(result.sales_context.offering_code).toBeNull();
    expect(result.sales_context.course_of_interest).toBeNull();
  });

  it('preserves the exact historical SKU when homonymous courses exist', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Elijo 12 cuotas',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero ingles_sur',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('ingles_norte', 'Inglés Inicial', 'Academia Norte'),
            businessOffering('ingles_sur', 'Inglés Inicial', 'Academia Sur'),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBe('Inglés Inicial');
    expect(result.sales_context.offering_code).toBe('ingles_sur');
  });

  it('clears historical SKU identity when the current selection is ambiguous', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero Inglés Inicial',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero ingles_sur',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('ingles_norte', 'Inglés Inicial', 'Academia Norte'),
            businessOffering('ingles_sur', 'Inglés Inicial', 'Academia Sur'),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution.kind).toBe('ambiguous');
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it('does not let a neutral typo-like sentence replace historical course identity', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'El oratorio está cerrado',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Marketing Digital',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('oratoria', 'Oratoria', 'Comunicación'),
            businessOffering('marketing_digital', 'Marketing Digital', 'Marketing'),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBe('Marketing Digital');
    expect(result.sales_context.offering_code).toBe('marketing_digital');
  });

  it('preserves historical course identity through a generic schedule question', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: '¿Tienen horarios los sábados?',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({
        messagesResult: messages,
        factsResult: facts({
          recent_turns: [{
            direction: 'inbound',
            content: 'Quiero Marketing Digital',
            created_at: '2026-08-11T11:59:00.000Z',
          }],
        }),
      }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [businessOffering('marketing_digital', 'Marketing Digital', 'Marketing')],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBe('Marketing Digital');
    expect(result.sales_context.offering_code).toBe('marketing_digital');
  });

  it('treats a greeting as neutral when the business snapshot is unavailable', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Hola',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: { load: vi.fn().mockResolvedValue(null) },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toEqual({ kind: 'no_catalog_intent' });
    expect(result.sales_context.course_of_interest).toBeNull();
    expect(result.sales_context.offering_code).toBeNull();
  });

  it('carries academy-qualified homonym identity into sales context', async () => {
    const messages = [{
      id: 'm1',
      conversation_seq: 1,
      content: 'Quiero Inglés Inicial en Academia Norte',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const result = await claimBatch(input, {
      ...buildDeps({ messagesResult: messages }),
      business: {
        load: vi.fn().mockResolvedValue(businessContextView({
          offerings: [
            businessOffering('ingles_norte', 'Inglés Inicial', 'Academia Norte'),
            businessOffering('ingles_sur', 'Inglés Inicial', 'Academia Sur'),
          ],
        })),
      },
    });

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.catalog_resolution).toMatchObject({
      kind: 'exact',
      offeringCode: 'ingles_norte',
    });
    expect(result.sales_context.course_of_interest).toBe('Inglés Inicial');
    expect(result.sales_context.offering_code).toBe('ingles_norte');
  });
});

describe('claimBatch sales_context', () => {
  it('defaults to advising with no open offer, no active call and no history', async () => {
    const deps = buildDeps();
    const result = await claimBatch(input, deps);

    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    // The double's last batch message ("¿cuánto sale el curso?") settles
    // nothing on its own, so the policy is free to offer.
    expect(result.sales_context).toEqual({
      mode: 'advising',
      stage: 'exploring',
      course_of_interest: null,
      offering_code: null,
      selected_payment_plan: null,
      open_call_offer: null,
      accepted_call_offer: null,
      active_call: null,
      allowed_actions: ['offer_call'],
      last_call_result: null,
    });
  });

  it('scopes the core snapshot read to the claimed batch identity', async () => {
    const deps = buildDeps();
    await claimBatch(input, deps);

    expect(deps.store.loadClaimedBatchContext).toHaveBeenCalledWith({
      batch_id: 'batch-1',
      recent_turns_limit: DEFAULT_CONTEXT_LIMITS.recentTurns,
    });
  });

  it('surfaces a live open offer as awaiting_call_consent', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({
        open_offer: { decision_id: 'decision-offer-1', offered_at: '2026-08-11T11:58:00.000Z' },
      }),
      now: () => '2026-08-11T12:00:00.000Z',
      contactIntake: async () => ({
        nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678',
      }),
      callIntakeReadiness: async () => ({
        status: 'ready',
        intake: { nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678' },
        requirements: [],
      }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('awaiting_call_consent');
    expect(result.sales_context.open_call_offer).toEqual({
      decision_id: 'decision-offer-1',
      expires_at: '2026-08-11T12:13:00.000Z',
    });
    // The current message is an unrelated question, not a settling reply,
    // so no action is granted while the offer is still pending a response.
    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('carries accepted-offer identity without dispatching before availability confirmation', async () => {
    const wireIds = {
      trace: '00000000-0000-4000-8000-000000000001',
      batch: '00000000-0000-4000-8000-000000000002',
      claimToken: '00000000-0000-4000-8000-000000000003',
      conversation: '00000000-0000-4000-8000-000000000004',
      contact: '00000000-0000-4000-8000-000000000005',
      turn: '00000000-0000-4000-8000-000000000006',
      message: '00000000-0000-4000-8000-000000000007',
      offer: '00000000-0000-4000-8000-000000000008',
    };
    const messages = [
      {
        id: wireIds.message,
        conversation_seq: 1,
        content: 'dale',
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
      },
    ];
    const deps = buildDeps({
      claimResult: claim({
        batch_id: wireIds.batch,
        claim_token: wireIds.claimToken,
        conversation_id: wireIds.conversation,
        contact_id: wireIds.contact,
      }),
      factsResult: facts({
        contact: { ...facts().contact, id: wireIds.contact },
        representative_turn_id: wireIds.turn,
      }),
      messagesResult: messages,
      callFactsResult: callFacts({
        open_offer: {
          decision_id: wireIds.offer,
          offered_at: '2026-08-11T11:58:00.000Z',
        },
      }),
      now: () => '2026-08-11T12:00:00.000Z',
      contactIntake: async () => ({
        nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678',
      }),
      callIntakeReadiness: async () => ({
        status: 'ready',
        intake: { nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678' },
        requirements: [],
      }),
    });

    const result = await claimBatch(
      { batch_id: wireIds.batch, claimed_by: 'workflow-1', trace_id: wireIds.trace },
      deps,
    );
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.deterministic_route).toBe('call_accepted_offer');
    expect(result.sales_context.open_call_offer).toBeNull();
    expect(
      (result.sales_context as unknown as {
        accepted_call_offer: { decision_id: string; expires_at: string } | null;
      }).accepted_call_offer,
    ).toEqual({
      decision_id: wireIds.offer,
      expires_at: '2026-08-11T12:13:00.000Z',
    });

    const wireClaim = ClaimedTurnSchema.parse(result) as BotpressClaimedTurn;
    expect(wireClaim.sales_context.accepted_call_offer).toEqual({
      decision_id: wireIds.offer,
      expires_at: '2026-08-11T12:13:00.000Z',
    });
    const decision = matchCallHandoffFastPath(wireClaim);
    expect(decision).toBeNull();
  });

  it('turns an explicit acceptance of the durable post-call retry prompt into a fresh direct request', async () => {
    const messages = [{
      id: '00000000-0000-4000-8000-000000000007',
      conversation_seq: 4,
      content: 'Sí, intenta nuevamente',
      created_at: '2026-08-11T12:00:00.000Z',
      message_type: 'text',
    }];
    const deps = buildDeps({
      messagesResult: messages,
      callFactsResult: callFacts({
        open_retry_prompt: {
          call_id: '00000000-0000-4000-8000-000000000009',
          offered_at: '2026-08-11T11:58:00.000Z',
        },
        last_call_result: {
          call_id: '00000000-0000-4000-8000-000000000009',
          result: 'no_answer',
          ended_at: '2026-08-11T11:57:30.000Z',
        },
      } as Partial<ClaimedCallFacts>),
      now: () => '2026-08-11T12:00:00.000Z',
      contactIntake: async () => ({
        nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678',
      }),
      callIntakeReadiness: async () => ({
        status: 'ready',
        intake: { nombre: 'Ariana', apellido: 'Paz', correo: 'a@example.test', telefono: '+5491112345678' },
        requirements: [],
      }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual(['request_call_now']);
    expect(result.sales_context.accepted_call_offer).toBeNull();
    expect(result.deterministic_route).toBe('call_direct_request');
    expect(matchCallHandoffFastPath(withWireUuids(result) as unknown as BotpressClaimedTurn)).toMatchObject({
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'direct_request' },
    });
  });

  it('dispatches a direct requested call when complete intake is followed by the production reply si dale', async () => {
    const messages = [{
      id: '00000000-0000-4000-8000-000000000007',
      conversation_seq: 7,
      content: 'si dale',
      created_at: '2026-10-21T10:23:15.000Z',
      message_type: 'text',
    }];
    const persisted = {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: null, selected_payment_plan: null,
      stage: 'exploring' as const, call_preference: 'call' as const,
      call_offer_status: 'accepted' as const, call_offer_count: 0 as const,
      awaiting_reply: 'call_or_chat' as const, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-previous', version: 4,
      created_at: '2026-10-21T10:18:12.000Z', updated_at: '2026-10-21T10:23:08.000Z',
    };
    const deps = {
      ...buildDeps({
        messagesResult: messages,
        now: () => '2026-10-21T10:23:15.000Z',
        callIntakeReadiness: async () => ({
          status: 'ready' as const,
          intake: {
            nombre: 'Thiago', apellido: 'Maneyro', correo: 'tmaneyro@gmail.com',
            telefono: '+5491169004497',
          },
          requirements: [],
        }),
      }),
      conversationPipelineEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
    };

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toContain('request_call_now');
    expect(result.deterministic_route).toBe('call_direct_request');
    expect(matchCallHandoffFastPath(withWireUuids(result) as unknown as BotpressClaimedTurn)).toMatchObject({
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'direct_request' },
    });
  });

  it.each(['no', 'no, mejor no', 'ahora no', 'por ahora no', 'prefiero que no'])(
    'does not resume a pending call when a later message in the burst says %s',
    async (refusal) => {
      const messages = [
        {
          id: '00000000-0000-4000-8000-000000000007',
          conversation_seq: 7,
          content: 'sí, dale',
          created_at: '2026-10-21T10:23:15.000Z',
          message_type: 'text',
        },
        {
          id: '00000000-0000-4000-8000-000000000008',
          conversation_seq: 8,
          content: refusal,
          created_at: '2026-10-21T10:23:16.000Z',
          message_type: 'text',
        },
      ];
      const persisted = {
        workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
        selected_offering_code: null, selected_payment_plan: null,
        stage: 'exploring' as const, call_preference: 'call' as const,
        call_offer_status: 'accepted' as const, call_offer_count: 0 as const,
        awaiting_reply: 'call_or_chat' as const, payment_reported_at: null,
        human_review_requested_at: null, consecutive_technical_fallbacks: 0,
        source_turn_id: 'turn-previous', version: 4,
        created_at: '2026-10-21T10:18:12.000Z', updated_at: '2026-10-21T10:23:08.000Z',
      };
      const deps = {
        ...buildDeps({
          messagesResult: messages,
          now: () => '2026-10-21T10:23:16.000Z',
          callIntakeReadiness: async () => ({
            status: 'ready' as const,
            intake: {
              nombre: 'Thiago', apellido: 'Maneyro', correo: 'tmaneyro@gmail.com',
              telefono: '+5491169004497',
            },
            requirements: [],
          }),
        }),
        conversationPipelineEnabled: true,
        conversationState: { load: vi.fn().mockResolvedValue(persisted) },
      };

      const result = await claimBatch(input, deps);
      if (result.outcome !== 'claimed') throw new Error('expected a claim');

      expect(result.sales_context.allowed_actions).not.toContain('request_call_now');
      expect(result.deterministic_route).not.toBe('call_direct_request');
    },
  );

  it.each(['Daleee', 'Sii'])(
    'turns an emphatic chat acceptance (%s) of a durable retry prompt into a fresh call request',
    async (content) => {
      const messages = [{
        id: '00000000-0000-4000-8000-000000000007',
        conversation_seq: 4,
        content,
        created_at: '2026-08-11T12:00:00.000Z',
        message_type: 'text',
      }];
      const deps = buildDeps({
        messagesResult: messages,
        callFactsResult: callFacts({
          open_retry_prompt: {
            call_id: '00000000-0000-4000-8000-000000000009',
            offered_at: '2026-08-11T11:58:00.000Z',
          },
          last_call_result: {
            call_id: '00000000-0000-4000-8000-000000000009',
            result: 'no_answer',
            ended_at: '2026-08-11T11:57:30.000Z',
          },
        } as Partial<ClaimedCallFacts>),
        now: () => '2026-08-11T12:00:00.000Z',
        contactIntake: async () => ({
          nombre: 'Matias', apellido: 'Maneyro', correo: null, telefono: '+5491130872611',
        }),
        callIntakeReadiness: async () => ({
          status: 'needs_input',
          intake: { nombre: 'Matias', apellido: 'Maneyro', correo: null, telefono: '+5491130872611' },
          requirements: [{ field: 'correo', reason: 'missing' }],
        }),
      });

      const result = await claimBatch(input, deps);
      if (result.outcome !== 'claimed') throw new Error('expected a claim');

      expect(result.sales_context.allowed_actions).toEqual(['request_call_now']);
      expect(result.deterministic_route).toBe('call_direct_request');
      expect(result.call_intake_readiness).toMatchObject({
        status: 'needs_input', requirements: [{ field: 'correo', reason: 'missing' }],
      });
      expect(matchCallHandoffFastPath(withWireUuids(result) as unknown as BotpressClaimedTurn)).toBeNull();
    },
  );

  it('lets an expired offer fall back to advising and eligible for a new one', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({
        open_offer: { decision_id: 'decision-offer-1', offered_at: '2026-08-11T11:00:00.000Z' },
      }),
      now: () => '2026-08-11T12:00:00.000Z',
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('advising');
    expect(result.sales_context.open_call_offer).toBeNull();
    expect(result.sales_context.allowed_actions).toEqual(['offer_call']);
  });

  // Owner rule 2026-12-16: one proactive invitation per conversation.
  it('stops granting offer_call once the one proactive invitation is in the ledger, but keeps a direct request', async () => {
    const persisted = {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: null, selected_payment_plan: null,
      stage: 'exploring' as const, call_preference: 'unknown' as const,
      call_offer_status: 'offered' as const, call_offer_count: 1 as const,
      awaiting_reply: 'none' as const, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-0', version: 2,
      created_at: '2026-08-11T11:00:00.000Z', updated_at: '2026-08-11T11:59:00.000Z',
    };
    const claim = (content: string) => claimBatch(input, {
      ...buildDeps({ messagesResult: [{ id: 'm1', conversation_seq: 1, content,
        created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' }] }),
      agentABrainEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
      now: () => '2026-08-11T12:00:00.000Z',
    });
    const advising = await claim('Contame más del curso');
    if (advising.outcome !== 'claimed') throw new Error('expected a claim');
    expect(advising.sales_context.allowed_actions).not.toContain('offer_call');
    const direct = await claim('llamame por favor');
    if (direct.outcome !== 'claimed') throw new Error('expected a claim');
    expect(direct.sales_context.allowed_actions).toEqual(['request_call_now']);
  });

  it('grants request_call_now for a direct call request regardless of any offer', async () => {
    const deps = buildDeps();
    const messages = [
      { id: 'm1', conversation_seq: 1, content: 'llamame por favor', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
    ];
    deps.store.listBatchMessages = vi.fn().mockResolvedValue(messages);
    deps.store.loadClaimedBatchContext = vi.fn().mockResolvedValue({
      facts: facts(), batch_messages: messages, call_facts: callFacts(),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual(['request_call_now']);
  });

  it('grants request_call_now when the direct request sits mid-batch under trailing text', async () => {
    const deps = buildDeps();
    const messages = [
      { id: 'm1', conversation_seq: 1, content: 'llamame por favor', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
      { id: 'm2', conversation_seq: 2, content: 'gracias', created_at: '2026-08-11T12:00:05.000Z', message_type: 'text' },
    ];
    deps.store.listBatchMessages = vi.fn().mockResolvedValue(messages);
    deps.store.loadClaimedBatchContext = vi.fn().mockResolvedValue({
      facts: facts(), batch_messages: messages, call_facts: callFacts(),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual(['request_call_now']);
    expect(result.deterministic_route).toBe('call_phone_required');
  });

  it('routes a call request plus a phone message without waiting for a model', async () => {
    const embedding = { embed: vi.fn().mockResolvedValue([0.1, 0.2]) };
    const deps = buildDeps({
      embedding,
      messagesResult: [
        {
          id: 'm-call', conversation_seq: 1, content: 'Llamame dale',
          created_at: '2026-09-21T13:38:37.105Z', message_type: 'text',
        },
        {
          id: 'm-phone', conversation_seq: 2,
          content: '[+5491100000000](tel:5491100000000)',
          created_at: '2026-09-21T13:38:37.867Z', message_type: 'text',
        },
      ],
      contactIntake: async () => ({
        nombre: 'Luke', apellido: 'Pierella', correo: 'luke@example.test',
        telefono: '+5491100000000',
      }),
      callIntakeReadiness: async () => ({
        status: 'ready',
        intake: { nombre: 'Luke', apellido: 'Pierella', correo: 'luke@example.test', telefono: '+5491100000000' },
        requirements: [],
      }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.deterministic_route).toBe('call_direct_request');
    expect(result.sales_context.allowed_actions).toEqual(['request_call_now']);
    expect(result.diagnostics.counters.embedding_calls).toBe(0);
    expect(embedding.embed).not.toHaveBeenCalled();
  });

  it('withholds offer_call while a persisted decline is inside the 30-minute cooldown', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({ last_decline_at: '2026-08-11T11:50:00.000Z' }),
      now: () => '2026-08-11T12:00:00.000Z',
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('does not proactively re-offer a call later in the same conversation', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({ last_decline_at: '2026-08-11T11:20:00.000Z' }),
      now: () => '2026-08-11T12:00:00.000Z',
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('reports in_call and grants no sales action while a call is connected', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({ active_call: { call_id: 'call-1', status: 'in_progress' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('in_call');
    expect(result.sales_context.active_call).toEqual({ call_id: 'call-1', status: 'in_progress' });
    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('routes a repeated direct request to the active-call status instead of the model', async () => {
    const messages = [
      { id: 'm1', conversation_seq: 1, content: 'Me podes llamar?', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
    ];
    const deps = buildDeps({
      messagesResult: messages,
      callFactsResult: callFacts({ active_call: { call_id: 'call-1', status: 'in_progress' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('in_call');
    expect(result.deterministic_route).toBe('call_already_active');
    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('reports call_pending for a call still being set up', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({ active_call: { call_id: 'call-1', status: 'dispatching' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('call_pending');
    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('reports post_call when the most recent sales event was a finished call', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({
        last_call_result: { call_id: 'call-1', result: 'interested', ended_at: '2026-08-11T11:30:00.000Z' },
      }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.mode).toBe('post_call');
    expect(result.sales_context.last_call_result).toEqual({
      call_id: 'call-1',
      result: 'interested',
      ended_at: '2026-08-11T11:30:00.000Z',
    });
    // Nothing newer than the finished call has started, but the policy still
    // decides whether a new offer may be made.
    expect(result.sales_context.allowed_actions).toEqual(['offer_call']);
  });

  it('projects a completed call as resumable sales state instead of permanent handoff', async () => {
    const persisted = {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: 'marketing_digital', selected_payment_plan: null,
      stage: 'handoff' as const, call_preference: 'call' as const,
      call_offer_status: 'accepted' as const, call_offer_count: 0 as const,
      awaiting_reply: 'none' as const, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-call', version: 32,
      created_at: '2026-10-21T10:20:00.000Z', updated_at: '2026-10-21T11:42:07.085Z',
    };
    const deps = {
      ...buildDeps({
        callFactsResult: callFacts({
          last_call_result: {
            call_id: '44444444-4444-4444-8444-444444444444',
            result: 'buzon_de_voz',
            ended_at: '2026-10-21T10:30:30.117Z',
          },
        }),
        now: () => '2026-10-21T11:45:00.000Z',
      }),
      agentABrainEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
    };

    const result = await claimBatch(input, deps);

    expect(result).toMatchObject({
      outcome: 'claimed',
      conversation_state_v1: {
        selected_offering_code: 'marketing_digital',
        stage: 'course_selected',
        call_preference: 'unknown',
        call_offer_status: 'not_offered',
        call_offer_count: 0,
        awaiting_reply: 'none',
      },
    });
  });

  it('consumes terminal call consent when the customer resumes payment instead of confirming a retry', async () => {
    const persisted = {
      workspace_id: 'workspace-1', conversation_id: 'conversation-1', contact_id: 'contact-1',
      selected_offering_code: 'marketing_digital', selected_payment_plan: null,
      stage: 'course_selected' as const, call_preference: 'call' as const,
      call_offer_status: 'accepted' as const, call_offer_count: 0 as const,
      awaiting_reply: 'call_or_chat' as const, payment_reported_at: null,
      human_review_requested_at: null, consecutive_technical_fallbacks: 0,
      source_turn_id: 'turn-call', version: 41,
      created_at: '2026-10-21T17:18:24.000Z', updated_at: '2026-10-21T17:19:23.000Z',
    };
    const deps = {
      ...buildDeps({
        messagesResult: [
          {
            id: '00000000-0000-4000-8000-000000000007',
            conversation_seq: 12,
            content: 'quiero pagar',
            created_at: '2026-10-21T17:19:51.000Z',
            message_type: 'text',
          },
        ],
        callFactsResult: callFacts({
          active_call: null,
          last_call_result: {
            call_id: '44444444-4444-4444-8444-444444444444',
            result: 'buzon_de_voz',
            ended_at: '2026-10-21T17:19:06.022Z',
          },
        }),
        now: () => '2026-10-21T17:20:00.000Z',
      }),
      agentABrainEnabled: true,
      conversationPipelineEnabled: true,
      conversationState: { load: vi.fn().mockResolvedValue(persisted) },
    };

    const result = await claimBatch(input, deps);

    expect(result).toMatchObject({
      outcome: 'claimed',
      conversation_state_v1: {
        selected_offering_code: 'marketing_digital',
        call_preference: 'unknown',
        call_offer_status: 'not_offered',
        call_offer_count: 0,
        awaiting_reply: 'none',
      },
    });
    if (result.outcome !== 'claimed') throw new Error('expected a claim');
    expect(result.deterministic_route).not.toBe('call_direct_request');
  });

  it('never grants a sales action for a blocked contact', async () => {
    const deps = buildDeps({
      factsResult: facts({ contact: { ...facts().contact, lifecycle_status: 'blocked' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('never grants a sales action once consent is revoked', async () => {
    const deps = buildDeps({
      factsResult: facts({ contact: { ...facts().contact, consent_status: 'revoked' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual([]);
  });

  it('never grants a sales action while a call is already active, even on a direct request', async () => {
    const deps = buildDeps({
      callFactsResult: callFacts({ active_call: { call_id: 'call-1', status: 'in_progress' } }),
    });
    const messages = [
      { id: 'm1', conversation_seq: 1, content: 'llamame ahora', created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' },
    ];
    deps.store.listBatchMessages = vi.fn().mockResolvedValue(messages);
    deps.store.loadClaimedBatchContext = vi.fn().mockResolvedValue({
      facts: facts(), batch_messages: messages,
      call_facts: callFacts({ active_call: { call_id: 'call-1', status: 'in_progress' } }),
    });

    const result = await claimBatch(input, deps);
    if (result.outcome !== 'claimed') throw new Error('expected a claim');

    expect(result.sales_context.allowed_actions).toEqual([]);
  });
});

it('does not bootstrap Info from a different conversation on the same contact', async () => {
  const result = await claimBatch(input, {
    ...buildDeps({ messagesResult: [{ id: 'm1', conversation_seq: 1, content: 'Info',
      created_at: '2026-08-11T12:00:00.000Z', message_type: 'text' }] }),
    conversationPipelineEnabled: true,
    business: { load: vi.fn().mockResolvedValue(businessContextView({
      offerings: [businessOffering('community_manager', 'Community Manager', 'Marketing')],
    })) },
    sales: { load: vi.fn().mockResolvedValue({
      workspace_id: 'workspace-1', contact_id: 'contact-1', conversation_id: 'previous-conversation',
      selected_offering_code: 'community_manager', selected_payment_plan: null,
      stage: 'course_selected', source_turn_id: 'old-turn', version: 19,
      updated_at: '2026-08-11T11:59:00.000Z',
    }) },
  });
  expect(result).toMatchObject({ outcome: 'claimed',
    sales_context: { offering_code: null },
    conversation_state_v1: { selected_offering_code: null, stage: 'exploring' },
  });
});

// PASO 0 — bordes del contexto factual de Ecommerce (2026-11-02).
async function marketingMenuTurn(texts: readonly string[], selectedOfferingCode: string | null = null,
  priorMenu?: string) {
  const marketing = { ...businessOffering('marketing_digital', 'Marketing Digital', 'Marketing'), classes: 12, modality: 'Online' };
  const community = { ...businessOffering('community_manager', 'Community Manager', 'Marketing'), classes: 10, modality: 'Online' };
  const specialist = businessOffering('especialista_marketing', 'Especialista en Marketing', 'Marketing');
  const ecommerce = { ...businessOffering('introduccion_ecommerce', 'Introducción al Ecommerce', 'Marketing'), classes: 8, modality: 'Online' };
  const all = [marketing, community, specialist, ecommerce];
  const menu = priorMenu ?? 'Tenemos Marketing Digital, Community Manager, Especialista en Marketing e Introducción al Ecommerce.';
  const syllabus = vi.fn(async ({ offering_code }: { offering_code: string }) => [{
    source_uri: `knowledge-source:${offering_code}`, title: `Temario ${offering_code}`,
    content: `Temario de ${offering_code}.`, offering_code, similarity: 1 }]);
  const result = await claimBatch(input, { ...buildDeps({
    factsResult: facts({ recent_turns: [{ direction: 'outbound', content: menu, created_at: '2026-08-11T11:59:00.000Z' }] }),
    messagesResult: texts.map((content, i) => ({ id: `m${i + 1}`, conversation_seq: i + 1, content,
      created_at: `2026-08-11T12:00:0${i}.000Z`, message_type: 'text' })),
    knowledge: { search: vi.fn().mockResolvedValue([]), searchByOfferingCode: syllabus },
  }), business: { load: vi.fn().mockResolvedValue(businessContextView({ offerings: [marketing] })),
    loadCompleteIndex: vi.fn().mockResolvedValue({ as_of: '2026-08-11T12:00:00.000Z', offerings_total: all.length,
      offerings: all, injection_suspected_count: 0 }),
    loadByCode: vi.fn(async (code: string) => businessContextView({ offerings: all.filter(x => x.code === code) })),
  } });
  if (result.outcome !== 'claimed') throw new Error('expected claim');
  const wire = withWireUuids(result) as unknown as BotpressClaimedTurn;
  wire.conversation_state_v1 = { selected_offering_code: selectedOfferingCode, selected_payment_plan: null,
    stage: selectedOfferingCode ? 'course_selected' : 'exploring', call_preference: 'unknown',
    call_offer_status: 'not_offered', call_offer_count: 0, awaiting_reply: 'none', version: 1 } as never;
  return { result, context: buildAgentAContextV1(wire, 'Emma')!, syllabus };
}

describe('PASO 0 — contexto factual de cursos nombrados (bordes)', () => {
  it('hydrates the single course from the latest answer for a neutral price objection without selecting it', async () => {
    const { result, context } = await marketingMenuTurn(['Me parece muy caro.'], null,
      'Introducción al Ecommerce son 8 clases online. El total es USD 360.');
    expect(result.business_context?.offerings.find(course => course.code === 'introduccion_ecommerce')?.classes).toBe(8);
    expect(context.catalog.candidate_offerings).toEqual([expect.objectContaining({
      code: 'introduccion_ecommerce',
      reference: expect.objectContaining({ source: 'prior_agent_named_candidate' }),
      facts: expect.arrayContaining([expect.objectContaining({ kind: 'offering_duration', value: '8 clases' })]),
    })]);
    expect(context.commercial_state.selected_offering_code).toBeNull();
    expect(context.capabilities.may_send_payment_link).toBe(false);
  });

  it('hydrates a current course absent from the preceding menu while preserving a different stored selection', async () => {
    const { result, context } = await marketingMenuTurn(['Ecommerce me gusta. Cuántas clases son?'], 'marketing_digital',
      'Tenemos Marketing Digital y Community Manager.');
    expect(result.business_context?.offerings.find(course => course.code === 'introduccion_ecommerce')?.classes).toBe(8);
    expect(context.catalog.candidate_offerings).toEqual([expect.objectContaining({ code: 'introduccion_ecommerce',
      reference: expect.objectContaining({ source: 'current_customer_named_course' }),
      facts: expect.arrayContaining([expect.objectContaining({ kind: 'offering_duration', value: '8 clases' })]) })]);
    expect(context.commercial_state.selected_offering_code).toBe('marketing_digital');
    expect(context.catalog.selected_offering?.facts.map(fact => fact.kind)).toEqual(['offering_name']);
    expect(context.capabilities.may_send_payment_link).toBe(false);
  });

  it('grounds a current explicit study request despite technical not_found, without choosing a purchase', async () => {
    const { result, context } = await marketingMenuTurn(['Quiero estudiar Ecommerce'], null, 'Tenemos Marketing Digital.');
    expect(result.catalog_resolution.kind).toBe('not_found');
    expect(context.catalog.candidate_offerings).toEqual([expect.objectContaining({ code: 'introduccion_ecommerce',
      reference: expect.objectContaining({ source: 'current_customer_named_course' }),
      facts: expect.arrayContaining([expect.objectContaining({ kind: 'offering_duration', value: '8 clases' })]) })]);
    expect(context.commercial_state.selected_offering_code).toBeNull();
    expect(context.capabilities.may_send_payment_link).toBe(false);
    const { buildAgentABrainInstructionsV1 } = await import('../../../botpress-agent/src/prompts/agent-a-brain-v1');
    const instruction = buildAgentABrainInstructionsV1(context).split('<current_catalog_resolution>')[1]?.split('</current_catalog_resolution>')[0] ?? '';
    expect(instruction).toContain('current literal course reference is grounded');
    expect(instruction).not.toContain('Never invent or present the unresolved offering as available');
    const { deriveConversationCourseFocusV1 } = await import('@/features/orchestration/domain/course-focus');
    const { validateCourseMentionsV1 } = await import('@/shared/conversation/course-mentions');
    const focus = deriveConversationCourseFocusV1({ currentMessageTexts: ['Quiero estudiar Ecommerce'],
      recentTurns: [{ direction: 'outbound', content: 'Tenemos Marketing Digital.' }], catalogIndex: result.catalog_index });
    expect(validateCourseMentionsV1({ messages: ['Introducción al Ecommerce tiene 8 clases.'],
      catalog: result.catalog_index!.offerings, course_mentions: [{ offering_code: 'introduccion_ecommerce', role: 'paid' }],
      paid_offering_code: null, paid_mention_offering_code: focus.offering_code, delivered_bonus_offering_codes: [] }).violations).toEqual([]);
  });

  it('ambiguo: "marketing" no hidrata Ecommerce ni elige curso', async () => {
    const { result, context } = await marketingMenuTurn(['quiero marketing']);
    expect(result.catalog_resolution.kind).toBe('ambiguous');
    expect(context.catalog.candidate_offerings.map(x => x.code)).not.toContain('introduccion_ecommerce');
    expect(context.commercial_state.selected_offering_code).toBeNull();
  });

  it('dos cursos nombrados: hidrata ambos con sus propios hechos, sin seleccionar', async () => {
    const { context, syllabus } = await marketingMenuTurn(['me gustan ecommerce y community']);
    const byCode = new Map(context.catalog.candidate_offerings.map(x => [x.code, x]));
    expect([...byCode.keys()].sort()).toEqual(['community_manager', 'introduccion_ecommerce']);
    expect(byCode.get('introduccion_ecommerce')!.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'offering_duration', value: '8 clases' })]));
    expect(byCode.get('community_manager')!.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'offering_duration', value: '10 clases' })]));
    expect(syllabus).toHaveBeenCalledTimes(2);
    expect(context.commercial_state.selected_offering_code).toBeNull();
  });

  it('selección anterior distinta: Ecommerce trae sus hechos y Marketing Digital queda sólo con el nombre', async () => {
    const { context } = await marketingMenuTurn(['ecommerce me gusta'], 'marketing_digital');
    expect(context.catalog.candidate_offerings.map(x => x.code)).toEqual(['introduccion_ecommerce']);
    expect(context.catalog.selected_offering?.facts.map(f => f.kind)).toEqual(['offering_name']);
    expect(context.commercial_state.selected_offering_code).toBe('marketing_digital');
  });
});

describe('PASO 1b — defectos corregidos del contexto factual', () => {
  it('referencia negativa: "no me gusta ecommerce" no debe hidratar Ecommerce', async () => {
    for (const text of ['no me gusta ecommerce', 'nada de ecommerce']) {
      const { context } = await marketingMenuTurn([text]);
      expect(context.catalog.candidate_offerings.map(x => x.code)).not.toContain('introduccion_ecommerce');
    }
  });

  it.each(['Tenemos Introducción al Ecommerce y Community Manager.', 'Tenemos Marketing Digital.'])(
    'never hydrates a negated full-name subterm while preserving another positive course (%s)', async prior => {
      const { context } = await marketingMenuTurn(['no quiero estudiar Introducción al Ecommerce y Community me gusta'], null, prior);
      expect(context.catalog.candidate_offerings.map(course => course.code)).toEqual(['community_manager']);
      expect(context.commercial_state.selected_offering_code).toBeNull();
    });
  it('rechazo y preferencia en la misma frase: sólo hidrata el curso preferido', async () => {
    const { context } = await marketingMenuTurn(['ecommerce no, prefiero community']);
    expect(context.catalog.candidate_offerings.map(x => x.code)).toEqual(['community_manager']);
  });

  it('una duda previa ("no sé") no anula la elección posterior', async () => {
    const { context } = await marketingMenuTurn(['no sé, ecommerce me gusta']);
    expect(context.catalog.candidate_offerings.map(x => x.code)).toEqual(['introduccion_ecommerce']);
  });

  it('validación: nombrar Introducción al Ecommerce como curso pago no debe dar paid_mismatch', async () => {
    const { deriveConversationCourseFocusV1 } = await import('@/features/orchestration/domain/course-focus');
    const { validateCourseMentionsV1 } = await import('@/shared/conversation/course-mentions');
    const o = (code: string, display_name: string) => ({ code, display_name, aliases: [], academy: 'Marketing' });
    const catalog = [o('marketing_digital', 'Marketing Digital'), o('introduccion_ecommerce', 'Introducción al Ecommerce')];
    const focus = deriveConversationCourseFocusV1({ currentMessageTexts: ['ecommerce me gusta', 'cuánto es el total?'],
      recentTurns: [{ direction: 'outbound', content: 'Tenemos Marketing Digital.',
        created_at: '2026-08-11T11:59:00.000Z' }] as never,
      catalogIndex: { as_of: 'x', offerings_total: 2, offerings: catalog, injection_suspected_count: 0 } as never });
    const { violations } = validateCourseMentionsV1({ messages: ['Introducción al Ecommerce son 8 clases online.'],
      call_offer: null, catalog: catalog as never, paid_offering_code: null, paid_mention_offering_code: focus.offering_code,
      course_mentions: [{ offering_code: 'introduccion_ecommerce', role: 'paid' }] as never, delivered_bonus_offering_codes: [] } as never);
    expect(violations).toEqual([]);
  });
});
