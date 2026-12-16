import { TECHNICAL_CONTINUITY_TEXT_V1 } from '@/features/conversation/domain/technical-fallback';
import { captureCallRecoveryInterpretationV1 } from '../../../botpress-agent/src/lib/conversation/customer-call-interpretation';
import { describe, expect, it } from 'vitest';
import {
  applyDecisionPolicy,
  classifyBrainFailureReason,
  constrainModelToAdvisory,
  modelUnavailableFallback,
  policyRejectedStateFallback,
  technicalContinuityFallback,
  validationExhaustedNotice,
  paymentRequirementsQuestionDecision,
} from '../../../botpress-agent/src/utils/decision-policy';
import type { ClaimedTurn, Decision } from '../../../botpress-agent/src/schemas/contracts';

/**
 * Parity guarantee: both decision providers (the Botpress-managed model call
 * and the direct Gemini provider) MUST pass their raw model output through
 * this same `applyDecisionPolicy` gate before it is ever committed. These
 * tests exercise the gate directly, independent of either provider, so a
 * regression here fails regardless of which provider produced the decision.
 *
 * Fixtures mirror the shape used by
 * `tests/unit/botpress/process-inbound-turn-hot-path.test.ts`'s
 * `claimedResponse()` / `runModelDecision()` helpers, trimmed to what the
 * policy actually reads.
 */

const UUID = '18a823e8-27c2-4279-9956-058f45f33cd5';
const NOW = '2026-08-21T12:00:00.000Z';

function claimedTurn(overrides: {
  allowed_response_types?: string[];
  allowed_actions?: string[];
  batch_message_content?: string;
  recent_turns?: Array<{ direction: 'inbound' | 'outbound'; content: string; created_at: string }>;
  offering_names?: string[];
  offering_areas?: string[];
  knowledge_names?: string[];
  course_of_interest?: string | null;
  offering_code?: string | null;
  selected_payment_plan?: ClaimedTurn['sales_context']['selected_payment_plan'];
  catalog_resolution?: ClaimedTurn['catalog_resolution'];
  payment_options?: NonNullable<ClaimedTurn['business_context']>['workspace']['payment_options'];
} = {}): ClaimedTurn {
  return {
    outcome: 'claimed',
    trace_id: UUID,
    batch: {
      id: UUID,
      claim_token: UUID,
      conversation_id: UUID,
      contact_id: UUID,
      lease_until: NOW,
      hard_deadline_at: NOW,
      message_count: 1,
      stolen: false,
    },
    turn_id: UUID,
    policy: {
      may_respond: true,
      allowed_response_types: overrides.allowed_response_types ?? ['commercial_reply'],
      reason: null,
    },
    contact: {
      id: UUID,
      status: 'prospecto',
      name: null,
      blocked: false,
      consent_status: 'allowed',
      opted_in_at: NOW,
    },
    context: {
      batch_messages: [{
        id: UUID,
        conversation_seq: 1,
        content: overrides.batch_message_content ?? '¿Cuánto sale el curso?',
        created_at: NOW,
        message_type: 'text',
      }],
      recent_turns: overrides.recent_turns ?? [],
      summary: { text: null, version: 0, updated_at: null },
      selected_memories: [],
      long_term_memory_available: true,
      knowledge_base: (overrides.knowledge_names ?? []).map((name) => ({
        id: UUID,
        document_id: UUID,
        source_uri: `studyx://manual/${name}`,
        title: `Manual StudyX — ${name}`,
        content: `Curso oficial ${name}.`,
        similarity: 0.9,
      })),
      knowledge_base_available: true,
      knowledge_base_dropped: 0,
      injection_suspected_count: 0,
    },
    sales_context: {
      mode: 'advising',
      course_of_interest: overrides.course_of_interest ?? null,
      offering_code: overrides.offering_code ?? null,
      selected_payment_plan: overrides.selected_payment_plan ?? null,
      open_call_offer: null,
      active_call: null,
      allowed_actions: overrides.allowed_actions ?? ['offer_call'],
      last_call_result: null,
    },
    catalog_resolution: overrides.catalog_resolution ?? { kind: 'no_catalog_intent' },
    deterministic_route: null,
    diagnostics: {
      timings: {
        claim_total_ms: 7,
        core_db_ms: 2,
        shared_embedding_ms: 1,
        memory_search_ms: 1,
        knowledge_search_ms: 1,
        business_snapshot_ms: 2,
      },
      counters: {
        embedding_calls: 1,
        memory_search_calls: 1,
        knowledge_search_calls: 1,
        business_snapshot_calls: 1,
        catalog_calls: 0,
      },
    },
    business_context: overrides.offering_names ? {
      as_of: NOW,
      prices_assertable: true,
      workspace: { slug: 'studyx', display_name: 'StudyX', environment: 'sandbox',
        default_locale: 'es-AR', timezone: 'America/Argentina/Buenos_Aires',
        payment_options: overrides.payment_options ?? [] },
      offerings: overrides.offering_names.map((display_name, index) => ({
        code: `course_${index}`, display_name,
        academy: overrides.offering_areas?.[index] ?? null,
        offering_type: 'course',
        description: null, value_proposition: null, price_type: 'fixed',
        price: { amount: '360.00', currency: 'USD' }, price_assertable: true,
        billing_interval: null, modality: null, schedules: [], certification: null,
        hours_per_month: null, classes: 16, modules: null, includes: [], syllabus_published: null,
        language: null, min_age: null,
        policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
      })),
      qualification_fields: [], injection_suspected_count: 0, offerings_truncated: 0,
    } : null,
    business_context_available: Boolean(overrides.offering_names),
    existing_result: null,
  } as unknown as ClaimedTurn;
}

function modelDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: 'Te cuento.',
    response_type: 'commercial_reply',
    confidence: 0.9,
    reason_code: 'ANSWER',
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user',
    retrieval_used: null,
    ...overrides,
  } as Decision;
}

describe('applyDecisionPolicy — provider parity', () => {
  it('removes inverted opening punctuation from every customer-visible route', () => {
    const decision = applyDecisionPolicy(modelDecision({
      response: '¡Claro! ¿Qué te gustaría aprender?',
    }), claimedTurn())

    expect(decision.response).toBe('Claro! Qué te gustaría aprender?')
  })

  it('asks for the missing plan when payment-link validation is exhausted', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply'],
      batch_message_content: 'Dale, pasame un pago puede ser?',
      course_of_interest: 'Inglés 3',
      offering_code: 'ingles_3',
      selected_payment_plan: null,
    });
    claimed.contact_intake_missing = [];

    const decision = validationExhaustedNotice('commercial_reply', {
      claimed,
      failure_codes: [
        'PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:send_payment_link',
      ],
    });

    expect(decision).toMatchObject({
      intent: 'commercial',
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      missing_information: ['payment_plan'],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_PLAN_REQUIRED',
    });
    expect(decision.response).toContain('12 cuotas');
    expect(decision.response).toContain('6 cuotas');
    expect(decision.response).toContain('pago único');
  });

  it('asks for missing contact data when payment-link validation is exhausted', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply'],
      batch_message_content: 'Pasame el link de pago',
      course_of_interest: 'Inglés 3',
      offering_code: 'ingles_3',
      selected_payment_plan: 'monthly_12',
    });
    claimed.contact_intake_missing = ['correo'];

    const decision = validationExhaustedNotice('commercial_reply', {
      claimed,
      failure_codes: [
        'PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:send_payment_link',
      ],
    });

    expect(decision).toMatchObject({
      intent: 'commercial',
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      missing_information: ['correo'],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_CONTACT_REQUIRED',
    });
    expect(decision.response).toContain('correo');
  });

  it('asks for the course before the plan when payment-link validation has no selection', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply'],
      batch_message_content: 'Pasame un link de pago',
      course_of_interest: null,
      offering_code: null,
      selected_payment_plan: null,
    });
    claimed.contact_intake_missing = [];

    const decision = validationExhaustedNotice('commercial_reply', {
      claimed,
      failure_codes: [
        'PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:send_payment_link',
      ],
    });

    expect(decision).toMatchObject({
      intent: 'commercial',
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      missing_information: ['course_of_interest'],
      next_state: 'waiting_user',
      reason_code: 'PAYMENT_COURSE_REQUIRED',
    });
    expect(decision.response).toContain('qué curso');
  });

  it('asks which courses to compare instead of exposing a validation failure', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'technical_fallback'],
      batch_message_content: '¿Es igual que el otro curso?',
      course_of_interest: 'Inglés 3',
      offering_code: 'ingles_3',
    });

    const decision = validationExhaustedNotice('technical_fallback', {
      claimed,
      failure_codes: ['FACT_VALUE_MISMATCH'],
    });

    expect(decision).toMatchObject({
      intent: 'commercial',
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      next_state: 'waiting_user',
      reason_code: 'AGENT_A_VALIDATION_EXHAUSTED',
    });
    expect(decision.response).toBe(
      'Qué dos cursos comparamos?',
    );
    expect(decision.response).not.toMatch(/aviso del sistema|validar|error/iu);
  });

  it('uses a useful clarification when an arbitrary safe reply is rejected twice', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'technical_fallback'],
      batch_message_content: 'No sé, contame otra cosa',
    });

    const decision = validationExhaustedNotice('technical_fallback', {
      claimed,
      failure_codes: ['FACT_VALUE_MISMATCH'],
    });

    expect(decision.response).toBe(TECHNICAL_CONTINUITY_TEXT_V1);
    expect(decision.response_type).toBe('commercial_reply');
  });

  it('continues a direct call request with the missing intake instead of the generic fallback', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'technical_fallback'],
      batch_message_content: 'Me puedes llamar?',
    });
    claimed.deterministic_route = null;
    claimed.contact_intake_missing = ['nombre', 'apellido', 'correo'];
    claimed.call_intake_readiness = {
      status: 'needs_input',
      requirements: [
        { field: 'nombre', reason: 'missing' },
        { field: 'apellido', reason: 'missing' },
        { field: 'correo', reason: 'missing' },
      ],
    };

    const decisions = [
      technicalContinuityFallback(claimed),
      validationExhaustedNotice('technical_fallback', {
        claimed,
        failure_codes: ['PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:request_call_now'],
      }),
      modelUnavailableFallback(claimed, 'timeout'),
      applyDecisionPolicy({
        ...modelDecision(), response: null, response_type: null,
      } as never, claimed),
    ];

    for (const decision of decisions) {
      expect(decision).toMatchObject({
        intent: 'commercial',
        kind: 'reply',
        response_type: 'commercial_reply',
        business_action: null,
        missing_information: ['nombre', 'apellido', 'correo'],
        next_state: 'waiting_user',
        reason_code: 'CALL_CONTACT_REQUIRED',
      });
      expect(decision.response).toMatch(/nombre/iu);
      expect(decision.response).toMatch(/apellido/iu);
      expect(decision.response).toMatch(/correo/iu);
      expect(decision.response).not.toBe(TECHNICAL_CONTINUITY_TEXT_V1);
    }
  });

  it('does not reopen call intake after the customer explicitly chooses chat', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'technical_fallback'],
      batch_message_content: 'Prefiero seguir por chat',
    });
    claimed.conversation_state_v1 = {
      selected_offering_code: null,
      selected_payment_plan: null,
      stage: 'exploring',
      call_preference: 'call',
      call_offer_status: 'accepted',
      call_offer_count: 1,
      awaiting_reply: 'call_or_chat',
      version: 2,
    };
    claimed.contact_intake_missing = ['nombre', 'apellido', 'correo'];
    claimed.call_intake_readiness = {
      status: 'needs_input',
      requirements: [
        { field: 'nombre', reason: 'missing' },
        { field: 'apellido', reason: 'missing' },
        { field: 'correo', reason: 'missing' },
      ],
    };

    const decision = modelUnavailableFallback(claimed, 'timeout');

    expect(decision.reason_code).not.toBe('CALL_CONTACT_REQUIRED');
    expect(decision.response).toMatch(/seguimos por chat/iu);
    expect(decision.response).not.toMatch(/nombre|apellido|correo/iu);
  });

  it.each(['active', 'closed', 'historical'] as const)(
    'does not reopen a %s call checkpoint after an unrelated provider failure',
    (callState) => {
      const claimed = claimedTurn({
        allowed_response_types: ['commercial_reply', 'technical_fallback'],
        batch_message_content: 'Mmm, contame otra cosa',
      });
      claimed.conversation_state_v1 = {
        selected_offering_code: null,
        selected_payment_plan: null,
        stage: callState === 'closed' ? 'closed' : 'exploring',
        call_preference: 'call',
        call_offer_status: 'accepted',
        call_offer_count: 1,
        awaiting_reply: callState === 'historical' ? 'none' : 'call_or_chat',
        version: 2,
      };
      claimed.sales_context.active_call = callState === 'active'
        ? { call_id: UUID, status: 'in_progress' }
        : null;
      claimed.call_intake_readiness = { status: 'ready', requirements: [] };

      const decision = modelUnavailableFallback(claimed, 'timeout');

      expect(decision.reason_code).not.toBe('CALL_AVAILABILITY_REQUIRED');
      expect(decision.response).not.toMatch(/puedes atender ahora/iu);
    },
  );

  it('normalizes a clarification with no missing field before the backend boundary', () => {
    const decision = applyDecisionPolicy(modelDecision({
      kind: 'clarify',
      response: '¿Querés que te muestre otras opciones?',
      response_type: 'clarification',
      missing_information: [],
      next_state: 'waiting_user',
    }), claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: '¿Tenés más cursos disponibles?',
    }));

    expect(decision).toMatchObject({
      kind: 'reply',
      response: 'Querés que te muestre otras opciones?',
      response_type: 'commercial_reply',
      missing_information: [],
      next_state: 'waiting_user',
    });
  });

  it.each([
    ['BRAIN_TIMEOUT', true, 'timeout'],
    ['BRAIN_RATE_LIMITED', true, 'rate_limited'],
    ['BRAIN_OPENAI_RATE_LIMITED', true, 'rate_limited'],
    ['BRAIN_OPENAI_TIMEOUT', true, 'timeout'],
    ['BRAIN_OPENAI_INVALID_JSON', true, 'invalid_schema'],
    ['BRAIN_DEEPSEEK_RATE_LIMITED', true, 'rate_limited'],
    ['BRAIN_DEEPSEEK_TIMEOUT', true, 'timeout'],
    ['BRAIN_DEEPSEEK_INVALID_JSON', true, 'invalid_schema'],
    ['BRAIN_INVALID_SCHEMA', true, 'invalid_schema'],
    ['BRAIN_UNKNOWN_FACT_ID', true, 'policy_rejected'],
    ['BRAIN_TIMEOUT', false, 'catalog_unavailable'],
  ] as const)('classifies %s without inspecting customer text', (code, catalogAvailable, expected) => {
    expect(classifyBrainFailureReason(code, catalogAvailable)).toBe(expected);
  });

  describe('contextual model-unavailable fallback', () => {
    const catalogNames = [
      'Inglés Inicial',
      'Diseño Gráfico',
      'Marketing Digital',
      'Publicidad en Redes',
      'Ventas por Internet',
      'Copywriting Comercial',
      'Cocina Profesional',
    ];
    const catalogAreas = [
      'Academia Cultural',
      'Academia de Diseño Informático',
      'Academia de Marketing',
      'Academia de Marketing',
      'Academia de Marketing',
      'Academia de Marketing',
      'Academia Gastronómica',
    ];

    it('answers a generic catalog question from canonical areas without exposing course names', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'Información de los cursos?',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
        catalog_resolution: {
          kind: 'not_found',
          requestedText: 'Información de los cursos?',
          requestedArea: null,
          alternativeCodes: [],
        },
      }));

      expect(fallback.response).toMatch(/Cultural.*Diseño Informático.*Marketing.*Gastronómica/u);
      expect(fallback.response).not.toMatch(/Inglés Inicial|Diseño Gráfico|Marketing Digital/u);
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });

    it('answers an area choice with at most three canonical courses', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'Me interesa marketing',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toMatch(/Marketing Digital.*Publicidad en Redes.*Ventas por Internet/u);
      expect(fallback.response).not.toMatch(/Copywriting Comercial|Cocina Profesional/u);
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });

    it('keeps the selected canonical course and asks one concrete follow-up', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: '¿Tiene certificado?',
        course_of_interest: 'Marketing Digital',
        offering_code: 'course_2',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toContain('Marketing Digital');
      expect(fallback.response).not.toContain('Quiero ayudarte con la consulta');
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });

    it.each([
      ['Holaa', /hola/iu],
      ['¿Quién sos?', /parte del equipo de StudyX/iu],
      ['¿De dónde me hablás?', /StudyX/iu],
      ['¿Cómo estás?', /bien|gracias/iu],
    ])('answers the current social message %j without reviving a stale course', (message, expected) => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: message,
        course_of_interest: 'Especialista en Ventas',
        offering_code: 'course_2',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toMatch(expected);
      expect(fallback.response).not.toContain('Especialista en Ventas');
      expect(fallback.business_action).toBeNull();
    });

    it('does not revive a stale course for a generic information request', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'Quiero información',
        course_of_interest: 'Especialista en Ventas',
        offering_code: 'course_2',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).not.toContain('Especialista en Ventas');
      expect(fallback.response).toMatch(/qué.*(?:aprender|estudiar)|área/iu);
      expect(fallback.business_action).toBeNull();
    });

    it('preserves a non-catalog objection instead of asking what datum to confirm', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'Es caro, no sé si me conviene',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toMatch(/precio|opciones de pago|presupuesto/iu);
      expect(fallback.response).not.toContain('¿Qué dato querés confirmar?');
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });

    it('respects a call rejection and keeps the conversation in chat', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'Prefiero seguir por chat, no quiero llamada',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toMatch(/seguimos|continuamos/iu);
      expect(fallback.response).toMatch(/chat|acá/iu);
      expect(fallback.response).not.toMatch(/llamamos|te llamo|agendar/iu);
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });

    it('keeps a negated topic excluded when the provider is unavailable', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'En realidad quiero algo que no tenga que ver con inglés',
        course_of_interest: 'Inglés Inicial',
        offering_code: 'course_0',
        offering_names: catalogNames,
        offering_areas: catalogAreas,
      }));

      expect(fallback.response).toMatch(/dejamos ingl[eé]s de lado/iu);
      expect(fallback.response).not.toMatch(/Inglés Inicial/u);
      expect(fallback.response?.match(/\?/gu) ?? []).toHaveLength(1);
    });
  });

  describe('policy rejection fallback', () => {
    it('answers a contact-data status question from canonical missing fields', () => {
      const claimed = claimedTurn({
        batch_message_content: 'Tenes mis datos?',
      }) as ClaimedTurn;
      claimed.contact_intake_missing = ['apellido', 'telefono'];
      claimed.contact_intake = {
        nombre: 'Thiago',
        apellido: null,
        correo: 'thiago@example.com',
        telefono: null,
      };

      const fallback = policyRejectedStateFallback(claimed);

      expect(fallback).not.toBeNull();
      expect(fallback?.response).toContain('apellido');
      expect(fallback?.response).toContain('teléfono');
      expect(fallback?.response).not.toContain('problema');
      expect(fallback?.reason_code).toBe('BRAIN_FALLBACK_POLICY_REJECTED_CURRENT_STATE');
    });

    it('does not replace unrelated policy failures with canned sales copy', () => {
      expect(policyRejectedStateFallback(claimedTurn({
        batch_message_content: 'Quiero información de Inglés 1',
      }))).toBeNull();
    });
  });

  it.each([
    { type: 'mark_hot_lead', score: 0.9 } as const,
    { type: 'log_objection', objection_key: 'price', quote: 'Es caro' } as const,
    { type: 'request_call_now', reason: 'direct_request' } as const,
    { type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: 'course_0' } as const,
  ])('treats model action $type as advisory and never executable', (businessAction) => {
    const constrained = constrainModelToAdvisory(modelDecision({
      business_action: businessAction,
    }), claimedTurn({ allowed_response_types: ['commercial_reply', 'clarification'] }));

    expect(constrained.business_action).toBeNull();
  });

  it('keeps a deterministic link action when the current turn requests the durably selected plan', () => {
    const claimed = claimedTurn({
      batch_message_content: 'Ahora sí, pasame el link',
      course_of_interest: 'Marketing Digital',
      offering_code: 'course_0',
      selected_payment_plan: 'monthly_12',
      offering_names: ['Marketing Digital'],
    });
    const deterministic = modelDecision({
      business_action: {
        type: 'send_payment_link',
        plan_code: 'monthly_12',
        offering_sku: 'course_0',
      },
    });

    expect(applyDecisionPolicy(deterministic, claimed).business_action).toEqual({
      type: 'send_payment_link',
      plan_code: 'monthly_12',
      offering_sku: 'course_0',
    });
  });

  it('replaces a model-authored call confirmation with an allowed non-action reply', () => {
    const constrained = constrainModelToAdvisory(modelDecision({
      response: 'Te llamo ahora.',
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'direct_request' },
    }), claimedTurn({
      allowed_response_types: ['commercial_reply'],
      allowed_actions: ['request_call_now'],
    }));

    expect(constrained).toMatchObject({
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      reason_code: 'MODEL_ADVISORY_ONLY',
    });
    expect(constrained.response).not.toContain('llamo');
  });

  it('suppress válido: a suppress decision passes through as a clean suppress', () => {
    const claimed = claimedTurn();
    const decision = applyDecisionPolicy(
      modelDecision({
        kind: 'suppress',
        response: null,
        response_type: null,
        business_action: null,
        reason_code: 'OPT_OUT',
        next_state: 'completed',
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'suppress',
      response: null,
      response_type: null,
      reason_code: 'OPT_OUT',
    });
  });

  it('response type prohibido: an unauthorized response_type downgrades to an allowed text reply', () => {
    const claimed = claimedTurn({ allowed_response_types: ['commercial_reply'], allowed_actions: [] });
    const decision = applyDecisionPolicy(
      modelDecision({
        response: 'Te llamamos ahora.',
        response_type: 'call_offer',
        reason_code: 'UNAUTHORIZED_CALL_OFFER',
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'reply',
      response_type: 'commercial_reply',
      reason_code: 'RESPONSE_TYPE_NOT_ALLOWED',
    });
    expect(decision.response).toBeTruthy();
  });

  it('pago ambiguo: send_payment_link downgrades to clarification when the batch names no plan', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: '¿Cuánto sale el curso?',
    });
    const decision = applyDecisionPolicy(
      modelDecision({
        response: 'Te mando el link del plan de 12 cuotas.',
        reason_code: 'PAYMENT_LINK',
        business_action: { type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: null },
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'clarify',
      response_type: 'clarification',
      business_action: null,
      reason_code: 'AMBIGUOUS_OR_ABSENT_CHOICE',
      next_state: 'waiting_user',
    });
  });

  it('plan discordante: send_payment_link downgrades to clarification when the model plan contradicts the batch', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: 'Quiero las 12 cuotas de 30 dólares',
    });
    const decision = applyDecisionPolicy(
      modelDecision({
        response: 'Perfecto, te paso el plan de 6 cuotas.',
        reason_code: 'PAYMENT_LINK',
        business_action: { type: 'send_payment_link', plan_code: 'monthly_6', offering_sku: null },
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'clarify',
      response_type: 'clarification',
      business_action: null,
      reason_code: 'PLAN_MISMATCH',
    });
  });

  it('pago sin curso canónico: clarifies instead of emitting an unscoped payment action', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: 'Confirmo pago único de 360 dólares',
    });
    const decision = applyDecisionPolicy(
      modelDecision({
        response: 'Perfecto, avanzamos con el pago único.',
        reason_code: 'PAYMENT_LINK',
        business_action: { type: 'send_payment_link', plan_code: 'one_time', offering_sku: null },
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'clarify',
      response_type: 'clarification',
      business_action: null,
      reason_code: 'OFFERING_REQUIRED',
    });
  });

  it('derives the exact canonical SKU before preserving a payment action', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: 'Confirmo pago único de 360 dólares',
      offering_names: ['Redes Informáticas'],
      course_of_interest: 'Redes Informáticas',
      catalog_resolution: {
        kind: 'exact',
        offeringCode: 'course_0',
        displayName: 'Redes Informáticas',
        academy: 'Oficios',
        match: 'canonical',
      },
    });

    const decision = applyDecisionPolicy(
      modelDecision({
        business_action: {
          type: 'send_payment_link',
          plan_code: 'one_time',
          offering_sku: null,
        },
      }),
      claimed,
    );

    expect(decision.business_action).toEqual({
      type: 'send_payment_link',
      plan_code: 'one_time',
      offering_sku: 'course_0',
    });
  });

  it('replaces a model-selected SKU with the active canonical course', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: 'Confirmo pago único',
      offering_names: ['Redes Informáticas', 'Excel Integral'],
      course_of_interest: 'Redes Informáticas',
      catalog_resolution: { kind: 'no_catalog_intent' },
    });

    const decision = applyDecisionPolicy(
      modelDecision({
        business_action: {
          type: 'send_payment_link',
          plan_code: 'one_time',
          offering_sku: 'course_1',
        },
      }),
      claimed,
    );

    expect(decision.business_action).toMatchObject({ offering_sku: 'course_0' });
  });

  it('uses the durable offering code rather than guessing between homonymous courses', () => {
    const claimed = claimedTurn({
      allowed_response_types: ['commercial_reply', 'clarification'],
      batch_message_content: 'Confirmo pago único',
      offering_names: ['Inglés Inicial', 'Inglés Inicial'],
      course_of_interest: 'Inglés Inicial',
      offering_code: 'course_1',
      catalog_resolution: { kind: 'no_catalog_intent' },
    });

    const decision = applyDecisionPolicy(
      modelDecision({
        business_action: {
          type: 'send_payment_link',
          plan_code: 'one_time',
          offering_sku: 'course_0',
        },
      }),
      claimed,
    );

    expect(decision.business_action).toMatchObject({ offering_sku: 'course_1' });
  });

  it('llamada permitida: a call_offer stays intact when the sales context explicitly allows offer_call', () => {
    const claimed = claimedTurn({ allowed_response_types: ['commercial_reply'], allowed_actions: ['offer_call'] });
    const decision = applyDecisionPolicy(
      modelDecision({
        response: 'Querés que nuestra asesora te llame y te oriente?',
        response_type: 'call_offer',
        reason_code: 'CALL_OFFER',
      }),
      claimed,
    );

    expect(decision).toMatchObject({
      kind: 'reply',
      response_type: 'call_offer',
      reason_code: 'CALL_OFFER',
    });
  });

  it('persists one exact catalog course mention even when the model omitted memory', () => {
    const claimed = claimedTurn({
      batch_message_content: 'Me interesa Fotografía Profesional, pero todavía estoy comparando pagos.',
      offering_names: ['Fotografía Profesional', 'Fotografía con Celulares'],
    });

    const decision = applyDecisionPolicy(modelDecision(), claimed);

    expect(decision.memory_candidates).toContainEqual({
      type: 'study_goal',
      key: 'target_course',
      value: 'Fotografía Profesional',
      source_quote: 'Fotografía Profesional',
      confidence: 1,
    });
  });

  it.each([
    {
      text: 'Me interesa Excel Integral. Trabajo con turnos rotativos y sólo puedo estudiar de noche.',
      expected: { type: 'constraint', key: 'schedule_constraint', value: 'turnos rotativos y sólo puedo estudiar de noche' },
    },
    {
      text: 'Quiero aprender Marketing Digital, pero tengo un presupuesto muy ajustado.',
      expected: { type: 'constraint', key: 'budget_constraint', value: 'presupuesto muy ajustado' },
    },
    {
      text: 'Me interesa Community Manager. Prefiero seguir por texto y sin llamadas.',
      expected: { type: 'contact_preference', key: 'preferred_contact_channel', value: 'Prefiero seguir por texto y sin llamadas' },
    },
    {
      text: 'Me interesa Especialista en Ventas, pero me preocupa no tener experiencia previa.',
      expected: { type: 'objection', key: 'experience_concern', value: 'no tener experiencia previa' },
    },
  ])('keeps a literal personal $expected.type even on a deterministic commercial reply', ({ text, expected }) => {
    const decision = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: text,
      offering_names: ['Excel Integral', 'Marketing Digital', 'Community Manager', 'Especialista en Ventas'],
    }));

    expect(decision.memory_candidates).toContainEqual(expect.objectContaining({
      ...expected,
      source_quote: expect.stringContaining(expected.value),
      confidence: 1,
    }));
  });

  it('does not guess a course when two catalog names occur or the mention is explicitly negative', () => {
    const ambiguous = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: 'Comparo Fotografía Profesional con Fotografía con Celulares.',
      offering_names: ['Fotografía Profesional', 'Fotografía con Celulares'],
    }));
    const negative = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: 'Ya no me interesa Fotografía Profesional.',
      offering_names: ['Fotografía Profesional'],
    }));

    expect(ambiguous.memory_candidates).toEqual([]);
    expect(negative.memory_candidates).toEqual([]);
  });

  it('persists an exact course named by a canonical manual chunk outside the offering window', () => {
    const decision = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: 'Estoy entre pagar Especialista en Marketing en cuotas o de una sola vez.',
      knowledge_names: ['Especialista en Marketing'],
    }));

    expect(decision.memory_candidates).toContainEqual(expect.objectContaining({
      type: 'study_goal',
      key: 'target_course',
      value: 'Especialista en Marketing',
      confidence: 1,
    }));
  });

  it('maps a short literal alias only when it identifies one unique catalog course', () => {
    const decision = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: 'Quiero saber todo sobre el curso de AutoCAD antes de decidir.',
      offering_names: ['AutoCAD orientado al Diseño de Interiores', 'Diseño Gráfico con Corel Draw'],
    }));

    expect(decision.memory_candidates).toContainEqual(expect.objectContaining({
      key: 'target_course',
      value: 'AutoCAD',
      source_quote: 'AutoCAD',
    }));
  });

  it('maps a colloquial prefix only when it resolves to one unique catalog course', () => {
    const decision = applyDecisionPolicy(modelDecision(), claimedTurn({
      batch_message_content: 'ola quiero aprender a reparar celu',
      offering_names: ['Reparación de Celulares', 'Armado y Reparación de PC'],
    }));

    expect(decision.memory_candidates).toContainEqual(expect.objectContaining({
      key: 'target_course',
      value: 'reparar celu',
      source_quote: 'reparar celu',
    }));
  });

  it('keeps exact course memory when an invalid payment action is downgraded', () => {
    const decision = applyDecisionPolicy(modelDecision({
      business_action: { type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: null },
    }), claimedTurn({
      batch_message_content: 'Mejor Introducción al Catering.',
      offering_names: ['Introducción al Catering'],
    }));

    expect(decision.reason_code).toBe('AMBIGUOUS_OR_ABSENT_CHOICE');
    expect(decision.memory_candidates).toContainEqual(expect.objectContaining({
      key: 'target_course',
      value: 'Introducción al Catering',
    }));
  });

  describe('owner P0 (2026-11-03): price question during a provider outage', () => {
    const plans = [
      { code: 'monthly_12' as const, label: '12 cuotas', total: { amount: '360.00' as const, currency: 'USD' as const },
        installments: 12, installment_amount: '30.00' as const, payment_link: 'https://pay.example/12' },
      { code: 'monthly_6' as const, label: '6 cuotas', total: { amount: '360.00' as const, currency: 'USD' as const },
        installments: 6, installment_amount: '60.00' as const, payment_link: 'https://pay.example/6' },
      { code: 'one_time' as const, label: 'Contado', total: { amount: '360.00' as const, currency: 'USD' as const },
        installments: 1, installment_amount: '360.00' as const, payment_link: 'https://pay.example/1' },
    ];

    it('answers the canonical price and plans and asks for the course when none is chosen', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'quiero saber como es el tema del pago',
        offering_names: ['Inglés 1'], payment_options: plans,
      }));
      expect(fallback.response).toBe('El valor es USD 360 y lo puedes pagar en 12 cuotas de USD 30, '
        + '6 cuotas de USD 60 o un pago único de USD 360. Qué curso te interesa?');
      expect(fallback.response).not.toMatch(/Qué dato o qué curso|no te entendí|https?:/u);
    });

    it('with a course in focus answers canonical data only: no fixed closing question (owner 2026-11-04)', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'cuanto sale?', course_of_interest: 'Inglés 1', offering_code: 'course_1',
        offering_names: ['Inglés 1'], payment_options: plans,
      }));
      expect(fallback.response).toBe('Inglés 1: El valor es USD 360 y lo puedes pagar en 12 cuotas de USD 30, '
        + '6 cuotas de USD 60 o un pago único de USD 360.');
    });

    it.each(['cuanto sale?', 'quiero saber como es el tema del pago', 'ingles quiero saber el precio', 'mmm', 'hola'])(
      'no live-path fallback ends with a removed prefab CTA or the old technical text: %s', (text) => {
        for (const course_of_interest of [undefined, 'Inglés 1']) {
          const fallback = modelUnavailableFallback(claimedTurn({
            batch_message_content: text, course_of_interest, offering_code: course_of_interest ? 'course_1' : undefined,
            offering_names: ['Inglés 1'], payment_options: plans,
          } as never));
          expect(fallback.response).not.toMatch(/Con cuál plan te gustaría avanzar\?|Así te cuento todo sobre ese|Hubo un problema/u);
        }
        const invalid = applyDecisionPolicy({ ...modelUnavailableFallback(claimedTurn({ batch_message_content: text, offering_names: ['Inglés 1'] })),
          response: null, response_type: null } as never, claimedTurn({ batch_message_content: text, offering_names: ['Inglés 1'] }));
        expect(invalid.response).toBe(TECHNICAL_CONTINUITY_TEXT_V1);
      });

    it('never asserts a price the backend did not authorize', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'cuanto sale?', offering_names: ['Inglés 1'], payment_options: [],
      }));
      expect(fallback.response).not.toMatch(/USD|\d/u);
    });

    it.each(['ya pagué y no me llegó nada', 'no puedo pagar ahora', 'te mandé el comprobante del pago'])(
      'never answers a payment report with the price pitch: %s', (text) => {
        const fallback = modelUnavailableFallback(claimedTurn({
          batch_message_content: text, offering_names: ['Inglés 1'], payment_options: plans,
        }));
        expect(fallback.response).not.toMatch(/USD/u);
      });

    it('a price question whose drafts were all rejected still gets the canonical price (golden 21)', () => {
      const decision = validationExhaustedNotice('technical_fallback', { claimed: claimedTurn({
        allowed_response_types: ['commercial_reply', 'technical_fallback'],
        batch_message_content: 'ingles quiero saber el precio', offering_names: ['Inglés 1'], payment_options: plans,
      }), failure_codes: ['FACT_VALUE_MISMATCH'] });
      expect(decision.response).toMatch(/^El valor es USD 360 y lo puedes pagar en 12 cuotas de USD 30/u);
      expect(decision.reason_code).toBe('AGENT_A_VALIDATION_EXHAUSTED');
    });

    it.each(['Me dan detalles sobre el plan de USD 25?', 'cuánto cuesta el plan de 25 dólares', 'me interesa el plan de US$25', 'quiero info del plan de us$ 25', 'cuánto es el plan de US$ 25'])(
      'a question about a plan with an amount is a price question and never echoes the amount: %s', (text) => {
        const claimed = claimedTurn({
          allowed_response_types: ['commercial_reply', 'technical_fallback'],
          batch_message_content: text, offering_names: ['Inglés 1'], payment_options: plans,
        });
        const decision = technicalContinuityFallback(claimed, undefined, 'AGENT_A_VALIDATION_EXHAUSTED', true);
        expect(decision.response).toMatch(/^El valor es USD 360 y lo puedes pagar en 12 cuotas de USD 30/u);
        expect(decision.response).not.toMatch(/\b25\b/u);
        expect(decision.reason_code).toBe('AGENT_A_VALIDATION_EXHAUSTED');
      });

    it('without authorized prices the same question asks which course, never «no te entendí»', () => {
      const decision = technicalContinuityFallback(claimedTurn({
        allowed_response_types: ['commercial_reply', 'technical_fallback'],
        batch_message_content: 'Me dan detalles sobre el plan de USD 25?', offering_names: ['Inglés 1'], payment_options: [],
      }), undefined, 'AGENT_A_VALIDATION_EXHAUSTED', true);
      expect(decision.response).toBe('De qué curso te interesa conocer el precio?');
      expect(decision.reason_code).toBe('AGENT_A_VALIDATION_EXHAUSTED');
    });

    it('keeps the technical floor, with its real reason, when the rejection was not about fact wording', () => {
      const claimed = claimedTurn({
        allowed_response_types: ['commercial_reply', 'technical_fallback'],
        batch_message_content: 'Me dan detalles sobre el plan de USD 25?', offering_names: ['Inglés 1'], payment_options: plans,
      });
      expect(technicalContinuityFallback(claimed, undefined, 'AGENT_A_VALIDATION_EXHAUSTED')).toMatchObject({
        response: TECHNICAL_CONTINUITY_TEXT_V1, reason_code: 'AGENT_A_VALIDATION_EXHAUSTED' });
      expect(technicalContinuityFallback(claimed).reason_code).toBe('MODEL_UNAVAILABLE');
    });

    it('a payment report that names a plan amount keeps its precedence over the price answer', () => {
      const decision = technicalContinuityFallback(claimedTurn({
        allowed_response_types: ['commercial_reply', 'technical_fallback'],
        batch_message_content: 'ya pagué el plan de USD 30', offering_names: ['Inglés 1'], payment_options: plans,
      }), undefined, 'AGENT_A_VALIDATION_EXHAUSTED', true);
      expect(decision.response).not.toMatch(/USD/u);
    });

    it('an unclassifiable message ends on the technical continuity text, never «no te entendí» (owner 2026-12-16)', () => {
      const fallback = modelUnavailableFallback(claimedTurn({
        batch_message_content: 'mmm', offering_names: ['Inglés 1'], payment_options: plans,
      }));
      expect(fallback.response).toBe(TECHNICAL_CONTINUITY_TEXT_V1);
    });
  });
});

describe('paymentRequirementsQuestionDecision (owner D2, 2026-11-18)', () => {
  const english = [['ingles_1', 'Inglés 1'], ['ingles_2', 'Inglés 2'], ['ingles_3', 'Inglés 3'], ['ingles_4', 'Inglés IV']]
    .map(([code, display_name]) => ({ code: code!, display_name: display_name! }));
  const withRequirement = (missing: Array<'course_selection' | 'payment_plan'>, levels = english) => {
    const claimed = claimedTurn({ allowed_response_types: ['commercial_reply'], batch_message_content: 'Pero mandame el link',
      course_of_interest: null, offering_code: null, selected_payment_plan: null });
    claimed.action_requirements = [{ action: 'send_payment_link', ready: false, missing,
      options: { course_selection_kind: 'levels' as const, course_selection: levels, payment_plan: ['monthly_12', 'monthly_6', 'one_time'] } }];
    return claimed;
  };
  it('asks the level with every canonical option: tuteo, no opening question mark, no «no te entendí»', () => {
    const decision = paymentRequirementsQuestionDecision(withRequirement(['course_selection', 'payment_plan']))!;
    expect(decision).toMatchObject({ kind: 'reply', business_action: null, missing_information: ['course_selection'],
      reason_code: 'PAYMENT_COURSE_REQUIRED' });
    expect(decision.response).toBe('Desde qué nivel arrancas: Inglés 1, Inglés 2, Inglés 3 o Inglés IV?');
    expect(decision.response).not.toMatch(/¿|no te entend/u);
  });
  it('asks the plan when only the plan is missing', () => {
    const decision = paymentRequirementsQuestionDecision(withRequirement(['payment_plan']))!;
    expect(decision.response).toBe('Cómo prefieres pagar: en cuotas mensuales o en un solo pago?');
    expect(decision.reason_code).toBe('PAYMENT_PLAN_REQUIRED');
  });
  it('with no enumerable family it still asks which course, and with no requirement it stays null', () => {
    expect(paymentRequirementsQuestionDecision(withRequirement(['course_selection'], []))!.response).toBe('Qué curso quieres comprar?');
    const none = claimedTurn({ allowed_response_types: ['commercial_reply'], batch_message_content: 'hola',
      course_of_interest: null, offering_code: null, selected_payment_plan: null });
    expect(paymentRequirementsQuestionDecision(none)).toBeNull();
  });
  it('asks which of several unrelated courses, never a level', () => {
    const claimed = withRequirement(['course_selection']);
    claimed.action_requirements![0]!.options.course_selection_kind = 'courses';
    claimed.action_requirements![0]!.options.course_selection = [
      { code: 'a', display_name: 'Introducción al Catering' }, { code: 'b', display_name: 'Introducción al Ecommerce' },
      { code: 'c', display_name: 'Introducción a las Criptomonedas' }];
    expect(paymentRequirementsQuestionDecision(claimed)!.response)
      .toBe('Cuál de estos cursos te interesa: Introducción al Catering, Introducción al Ecommerce o Introducción a las Criptomonedas?');
  });
  it('with level and plan settled, asks the missing contact data by field name', () => {
    const claimed = claimedTurn({ allowed_response_types: ['commercial_reply'], batch_message_content: 'mandame el link',
      course_of_interest: 'Inglés 3', offering_code: 'ingles_3', selected_payment_plan: 'monthly_12' });
    claimed.contact_intake_missing = ['correo', 'telefono'];
    const decision = paymentRequirementsQuestionDecision(claimed)!;
    expect(decision.response).toBe('Para preparar el enlace me falta tu correo y tu teléfono con código de país. Me lo compartes?');
    expect(decision.reason_code).toBe('PAYMENT_CONTACT_REQUIRED');
  });
});

describe('scoped model call recovery interpretation', () => {
  const candidate = { schema_version: 1,
    move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
    response: { messages: ['Coordinamos una llamada?'], call_offer: null }, proposed_action: { type: 'none' },
    used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null };
  it.each(['hay alguien que me peuda llamar?', 'hay alguien que me pueda llamar?'])(
    'keeps the understood request without effects or invitation permission: %s', text => {
      const claimed = claimedTurn({ batch_message_content: text, allowed_actions: [] });
      claimed.call_intake_readiness = { status: 'ready', requirements: [] };
      const evidence = captureCallRecoveryInterpretationV1(claimed, candidate);
      const result = technicalContinuityFallback(claimed, evidence);
      expect(result).toMatchObject({ reason_code: 'CALL_AVAILABILITY_REQUIRED', business_action: null,
        missing_information: ['call_availability'] });
      expect(result.response).toMatch(/puedes atender ahora/iu);
      expect(validationExhaustedNotice('commercial_reply', { claimed, failure_codes: [], call_interpretation: evidence })).toMatchObject({
        reason_code: 'CALL_AVAILABILITY_REQUIRED', business_action: null });
    });
  it.each(['turn', 'batch', 'owner', 'message', 'negative', 'chat', 'optout', 'revoked', 'may_respond', 'active'])(
    'invalidates recovery at %s boundary', boundary => {
      const claimed = claimedTurn({ batch_message_content: 'hay alguien que me peuda llamar?' });
      claimed.call_intake_readiness = { status: 'ready', requirements: [] };
      const evidence = captureCallRecoveryInterpretationV1(claimed, candidate);
      if (boundary === 'turn') claimed.turn_id += '-new';
      if (boundary === 'batch') claimed.batch.id += '-new';
      if (boundary === 'owner') claimed.batch.claim_token += '-new';
      if (boundary === 'message') claimed.context.batch_messages[0]!.content += ' más';
      if (boundary === 'negative') claimed.context.batch_messages.push({ ...claimed.context.batch_messages[0]!, id: 'new', content: 'no me llamen' });
      if (boundary === 'chat') claimed.context.batch_messages[0]!.content = 'prefiero chat';
      if (boundary === 'optout') claimed.contact.blocked = true;
      if (boundary === 'revoked') claimed.contact.consent_status = 'revoked';
      if (boundary === 'may_respond') claimed.policy.may_respond = false;
      if (boundary === 'active') claimed.sales_context.active_call = { call_id: UUID, status: 'in_progress' };
      expect(technicalContinuityFallback(claimed, evidence).reason_code).not.toBe('CALL_AVAILABILITY_REQUIRED');
    });
  it('asks only for written email and never resurrects rejected action data', () => {
    const claimed = claimedTurn({ batch_message_content: 'hay alguien que me peuda llamar?' });
    claimed.call_intake_readiness = { status: 'needs_input', requirements: [{ field: 'correo', reason: 'written_whatsapp_confirmation_required' }] };
    const evidence = captureCallRecoveryInterpretationV1(claimed, { ...candidate,
      proposed_action: { type: 'request_call_now', reason: 'direct_request' } });
    expect(evidence).toBeDefined();
    expect(evidence).not.toHaveProperty('proposed_action');
    expect(technicalContinuityFallback(claimed, evidence)).toMatchObject({ business_action: null, missing_information: ['correo'] });
    expect(technicalContinuityFallback(claimed, evidence).response).toContain('escribas tu correo');
  });
  it.each(['schema', 'veto', 'decline', 'chat'])(
    'does not capture an invalid or conflicting %s candidate', kind => {
      const claimed = claimedTurn();
      const value = structuredClone(candidate);
      if (kind === 'schema') value.schema_version = 99;
      if (kind === 'veto') value.move.vetoes = ['call'] as never;
      if (kind === 'decline') value.move.secondary_moves = ['decline_call'] as never;
      if (kind === 'chat') value.move.secondary_moves = ['continue_by_chat'] as never;
      expect(captureCallRecoveryInterpretationV1(claimed, value)).toBeUndefined();
    });
});

it('does not recover a recognized call when the same batch already contains a later now-no', () => {
  const claimed = claimedTurn({ batch_message_content: 'hay alguien que me peuda llamar?' });
  claimed.context.batch_messages.push({ ...claimed.context.batch_messages[0]!, id: 'last', content: 'ahora no' });
  claimed.call_intake_readiness = { status: 'ready', requirements: [] };
  const candidate = { schema_version: 1, move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
    response: { messages: ['Puedes atender ahora?'], call_offer: null }, proposed_action: { type: 'none' }, used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null };
  expect(technicalContinuityFallback(claimed, captureCallRecoveryInterpretationV1(claimed, candidate)).reason_code)
    .not.toBe('CALL_AVAILABILITY_REQUIRED');
});
it.each(['requested', 'in_progress'] as const)('keeps a recognized request factual while an existing call is %s', status => {
  const claimed = claimedTurn({ batch_message_content: 'hay alguien que me peuda llamar?' });
  claimed.sales_context.active_call = { call_id: UUID, status };
  claimed.conversation_state_v1 = { selected_offering_code: null, selected_payment_plan: null, stage: 'handoff',
    call_preference: 'call', call_offer_status: 'accepted', call_offer_count: 2, awaiting_reply: 'none', version: 3 };
  const candidate = { schema_version: 1, move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [], confidence: 1 },
    response: { messages: ['Puedes atender ahora?'], call_offer: null }, proposed_action: { type: 'none' }, used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null };
  expect(technicalContinuityFallback(claimed, captureCallRecoveryInterpretationV1(claimed, candidate))).toMatchObject({
    reason_code: 'CALL_ALREADY_ACTIVE', business_action: null, missing_information: [],
    response: status === 'in_progress' ? 'La llamada figura en curso.' : 'La solicitud de llamada ya está registrada.',
  });
});
