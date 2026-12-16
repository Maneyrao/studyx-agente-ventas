import { describe, expect, it, vi } from 'vitest';
import { runAgentATurn, type AgentATurnPorts } from '@/features/orchestration/application/run-agent-a-turn';
import { createTurnEvidenceJournal } from '../../../botpress-agent/src/lib/observability/turn-evidence';
import { StudyxHttpError } from '../../../botpress-agent/src/utils/http-portable';
import type { ClaimedTurn, CommitDecisionResponse } from '../../../botpress-agent/src/schemas/contracts';
import type { AgentAContextV1, AgentATurnProposalV1 } from '../../../botpress-agent/src/schemas/agent-a-brain';
const UUID = '18a823e8-27c2-4279-9956-058f45f33cd5';
const NOW = '2026-08-28T12:00:00.000Z';
function claimedTurn(): ClaimedTurn {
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
    policy: { may_respond: true, allowed_response_types: ['commercial_reply'], reason: null },
    contact_intake_missing: [],
    contact: {
      id: UUID,
      status: 'prospecto',
      name: 'Matías',
      blocked: false,
      consent_status: 'allowed',
      opted_in_at: NOW,
    },
    context: {
      batch_messages: [{
        id: UUID,
        conversation_seq: 11,
        content: 'Quiero más información sobre Redes Informáticas',
        created_at: NOW,
        message_type: 'text',
      }],
      recent_turns: Array.from({ length: 20 }, (_, index) => ({
        direction: index % 2 === 0 ? 'inbound' as const : 'outbound' as const,
        content: `turno-${index + 1}`,
        created_at: `2026-08-28T11:${String(index).padStart(2, '0')}:00.000Z`,
      })),
      summary: { text: null, version: 0, updated_at: null },
      selected_memories: [
        ['memory-relevant', 0.99], ['memory-2', 0.95], ['memory-3', 0.9],
        ['memory-4', 0.85], ['memory-5', 0.8], ['memory-dropped', 0.79],
      ].map(([memory_id, similarity], index) => ({
        memory_id: String(memory_id),
        type: index === 0 ? 'study_goal' : 'preference',
        key: index === 0 ? 'career_goal' : `preference_${index}`,
        value: index === 0 ? 'busca salida laboral' : `preferencia ${index}`,
        source_quote: index === 0 ? 'Quiero estudiar para conseguir trabajo' : `prefiero ${index}`,
        similarity: Number(similarity),
        recorded_at: NOW,
      })),
      long_term_memory_available: true,
      knowledge_base: [],
      knowledge_base_available: true,
      knowledge_base_dropped: 0,
      injection_suspected_count: 0,
    },
    sales_context: {
      mode: 'awaiting_call_consent',
      stage: 'course_selected',
      course_of_interest: 'Redes Informáticas',
      offering_code: 'redes-informaticas',
      selected_payment_plan: null,
      open_call_offer: { decision_id: UUID, expires_at: NOW },
      accepted_call_offer: null,
      active_call: null,
      allowed_actions: ['offer_call', 'request_call_now'],
      last_call_result: null,
    },
    features: { agent_loop_v3_mode: 'off', conversation_pipeline_v1_enabled: true },
    conversation_state_v1: {
      selected_offering_code: 'redes-informaticas',
      selected_payment_plan: null,
      stage: 'course_selected',
      call_preference: 'unknown',
      call_offer_status: 'offered',
      call_offer_count: 1,
      awaiting_reply: 'call_or_chat',
      version: 2,
    },
    catalog_resolution: {
      kind: 'exact',
      offeringCode: 'redes-informaticas',
      displayName: 'Redes Informáticas',
      academy: 'Tecnología',
      match: 'canonical',
    },
    catalog_index: {
      as_of: NOW,
      offerings_total: 5,
      offerings: Array.from({ length: 5 }, (_, index) => ({
        code: index === 0 ? 'redes-informaticas' : `curso-${index}`,
        display_name: index === 0 ? 'Redes Informáticas' : `Curso ${index}`,
        academy: 'Tecnología',
        aliases: [],
      })),
      injection_suspected_count: 0,
    },
    deterministic_route: null,
    diagnostics: {
      timings: {
        claim_total_ms: 1,
        core_db_ms: 1,
        shared_embedding_ms: 1,
        memory_search_ms: 1,
        knowledge_search_ms: 1,
        business_snapshot_ms: 1,
      },
      counters: {
        embedding_calls: 1,
        memory_search_calls: 1,
        knowledge_search_calls: 1,
        business_snapshot_calls: 1,
        catalog_calls: 1,
      },
    },
    business_context: {
      as_of: NOW,
      prices_assertable: true,
      workspace: {
        slug: 'studyx',
        display_name: 'StudyX',
        environment: 'production',
        default_locale: 'es',
        timezone: 'America/New_York',
        payment_options: [{
          code: 'monthly_12',
          label: '12 pagos mensuales de USD 30',
          total: { amount: '360.00', currency: 'USD' },
          installments: 12,
          installment_amount: '30.00',
          payment_link: 'https://buy.stripe.com/secret-canonical-link',
        }],
      },
      offerings: [{
        code: 'redes-informaticas',
        display_name: 'Redes Informáticas',
        aliases: [],
        academy: 'Tecnología',
        offering_type: 'course',
        description: 'Aprendé fundamentos de redes.',
        value_proposition: null,
        price_type: 'fixed',
        price: { amount: '360.00', currency: 'USD' },
        price_assertable: true,
        billing_interval: null,
        modality: '100% online',
        schedules: [],
        certification: null,
        hours_per_month: null,
        classes: 38,
        modules: null,
        includes: [],
        syllabus_published: true,
        language: 'Spanish',
        min_age: 18,
        policies: { allowed_promise: null, forbidden_promises: [], price_message: null },
      }],
      qualification_fields: [],
      injection_suspected_count: 0,
      offerings_truncated: 0,
    },
    business_context_available: true,
    existing_result: null,
  } as ClaimedTurn;
}


function proposal(text = 'Qué quieres lograr con lo que aprendas?'): AgentATurnProposalV1 {
  return { schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
    response: { messages: [text], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
    used_fact_ids: [], used_memory_ids: [], memory_candidates: [], profile_updates: [], profile_requests: [], repair_of: null };
}
function fixture(channel: 'botpress' | 'direct') {
  const owned = claimedTurn();
  owned.features = { agent_loop_v3_mode: 'off', conversation_pipeline_v1_enabled: false, ...owned.features, agent_a_brain_v1_enabled: true };
  const commits: Array<Parameters<AgentATurnPorts['commitDecisionUnobserved']['execute']>[0]['input']> = [];
  const contexts: AgentAContextV1[] = [];
  const events: Array<{ kind: string }> = [];
  const receipt: CommitDecisionResponse = { status: 'committed', replayed: false, trace_id: UUID, turn_id: UUID,
    decision_id: UUID, next_state: 'waiting_user', outbound: null, outbounds: [], call_request: null, commercial_followups: [] };
  const step = Object.assign(async <T>(_name: string, run: () => Promise<T>) => run(), { sleep: vi.fn(async () => {}) });
  const ports: AgentATurnPorts = { owned, input: { trace_id: UUID }, state: { phase: 'processing', errorCode: null },
    configuration: { automationEnabled: true, requestTimeoutMs: 8000, agentAAdvisorName: 'Emma', agentAPlannerlessV2Enabled: true,
      agentABrainDeepSeekModel: 'deepseek-v4-flash', agentACommercialPlanningEnabled: false },
    secrets: { DEEPSEEK_API_KEY: 'fixture' }, signal: new AbortController().signal, step,
    journal: createTurnEvidenceJournal(async event => { events.push(event); }), timings: {}, occurredAtMs: Date.now(),
    client: channel === 'botpress' ? { adapter: channel } : undefined, workflow: { id: UUID },
    execute: async () => { throw new Error('unexpected managed provider'); }, DecisionExit: undefined, ComposerExit: undefined,
    commitDecisionUnobserved: { execute: vi.fn(async ({ input }) => { commits.push(input); return receipt; }) },
    captureContactProfile: { execute: vi.fn() }, planConversation: { execute: vi.fn() },
    scheduleTurnRecovery: { execute: vi.fn().mockResolvedValue({ outcome: 'exhausted', attempt: 3, delay_ms: 0 }) },
    getOrCreateEvidenceWorkflow: vi.fn(), emitTimings: vi.fn(), log: vi.fn(),
    generateDeepSeek: vi.fn<NonNullable<AgentATurnPorts['generateDeepSeek']>>(async args => {
      args.on_provider_request?.(); contexts.push(structuredClone(args.context));
      const value = proposal();
      if (args.context.turn_rejection) value.repair_of = { rejection_id: args.context.turn_rejection.rejection_id, attempt: 1 };
      return { proposal: value, provider: 'deepseek-direct', model: 'deepseek-v4-flash', latency_ms: 1, attempt_count: 1 };
    }),
  };
  return { ports, commits, contexts, events, receipt };
}
describe('one portable Agent A motor', () => {
  it.each(['hay alguien que me peuda llamar?', 'hay alguien que me pueda llamar?'])(
    'keeps Emma interpretation after exhausted prose repairs: %s', async text => {
      const f = fixture('direct');
      f.ports.owned.context.batch_messages[0]!.content = text;
      f.ports.owned.conversation_state_v1 = { ...f.ports.owned.conversation_state_v1!,
        call_preference: 'unknown', call_offer_status: 'not_offered', call_offer_count: 2, awaiting_reply: 'none' };
      f.ports.owned.sales_context.open_call_offer = null;
      f.ports.owned.sales_context.allowed_actions = [];
      f.ports.owned.call_intake_readiness = { status: 'ready', requirements: [] };
      f.ports.generateDeepSeek = vi.fn<NonNullable<AgentATurnPorts['generateDeepSeek']>>(async args => {
        args.on_provider_request?.();
        const value = proposal('Te llamo ahora. Coordinamos una llamada?');
        value.move.move = 'request_call';
        value.response.call_offer = 'Coordinamos una llamada?';
        if (args.context.turn_rejection) value.repair_of = { rejection_id: args.context.turn_rejection.rejection_id, attempt: 1 };
        return { proposal: value, provider: 'deepseek-direct', model: 'deepseek-v4-flash', latency_ms: 1, attempt_count: 1 };
      });
      await runAgentATurn(f.ports);
      const last = f.commits.at(-1)!;
      expect(last.agent_turn_v2).toMatchObject({ conversation_only: true, proposal: {
        move: { move: 'request_call' }, proposed_action: { type: 'none' },
        response: { messages: [expect.stringMatching(/puedes atender ahora/iu)], call_offer: null },
      } });
      expect(f.ports.owned.conversation_state_v1!.call_offer_count).toBe(2);
    });

  it('keeps a schema-valid request from the real provider transport when messaging consent is unknown', async () => {
    const f = fixture('direct');
    f.ports.owned.context.batch_messages[0]!.content = 'hay alguien que me peuda llamar?';
    f.ports.owned.contact.consent_status = 'unknown';
    f.ports.owned.call_intake_readiness = { status: 'ready', requirements: [] };
    f.ports.owned.conversation_state_v1 = { ...f.ports.owned.conversation_state_v1!,
      call_preference: 'unknown', call_offer_status: 'not_offered', awaiting_reply: 'none' };
    f.ports.generateDeepSeek = undefined;
    const value = proposal('Con gusto te llamamos.'); value.move.move = 'request_call';
    const transport = vi.fn(async () => Response.json({ output: [{ type: 'message',
      content: [{ type: 'output_text', text: JSON.stringify(value) }] }] }));
    vi.stubGlobal('fetch', transport);
    try {
      await runAgentATurn(f.ports);
      expect(transport).toHaveBeenCalledTimes(3);
      expect(f.commits.every(commit => commit.agent_turn_v2 == null || commit.agent_turn_v2.proposal.proposed_action.type === 'none')).toBe(true);
      expect(f.ports.owned.conversation_state_v1!.call_offer_count).toBe(1);
      expect(f.commits.at(-1)!.agent_turn_v2).toMatchObject({ conversation_only: true, proposal: {
        move: { move: 'request_call' }, response: { messages: [expect.stringMatching(/puedes atender ahora/iu)], call_offer: null },
        proposed_action: { type: 'none' } } });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['botpress', 'direct'] as const)('retains the recognized request after exhausted authoritative backend repairs on %s', async channel => {
    const f = fixture(channel);
    f.ports.owned.context.batch_messages[0]!.content = 'hay alguien que me peuda llamar?';
    f.ports.owned.call_intake_readiness = { status: 'ready', requirements: [] };
    f.ports.owned.conversation_state_v1 = { ...f.ports.owned.conversation_state_v1!,
      call_preference: 'unknown', call_offer_status: 'not_offered', awaiting_reply: 'none' };
    f.ports.generateDeepSeek = vi.fn<NonNullable<AgentATurnPorts['generateDeepSeek']>>(async args => {
      args.on_provider_request?.();
      const value = proposal('Puedes atender ahora?'); value.move.move = 'request_call';
      if (args.context.turn_rejection) value.repair_of = { rejection_id: args.context.turn_rejection.rejection_id, attempt: 1 };
      return { proposal: value, provider: 'deepseek-direct', model: 'deepseek-v4-flash', latency_ms: 1, attempt_count: 1 };
    });
    f.ports.commitDecisionUnobserved.execute = vi.fn(async ({ input }) => {
      f.commits.push(input);
      if (input.model.provider !== 'botpress') throw new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
        { reason: 'AGENT_TURN_V2_REJECTED:CALL_OFFER_MESSAGE_BOUNDARY_INVALID', subjects: ['call_offer'], violations: [] });
      return f.receipt;
    });
    await runAgentATurn(f.ports);
    expect(f.commits.at(-1)!.agent_turn_v2).toMatchObject({ conversation_only: true, proposal: {
      move: { move: 'request_call' }, response: { messages: [expect.stringMatching(/puedes atender ahora/iu)], call_offer: null },
      proposed_action: { type: 'none' } } });
    expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(3);
  });

  it('does not reinterpret or recover a turn after losing WhatsApp route ownership', async () => {
    const f = fixture('direct');
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValue(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'WHATSAPP_ROUTE_NOT_OWNER' }));
    await expect(runAgentATurn(f.ports)).rejects.toThrow('DECISION_REJECTED');
    expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(1);
    expect(f.ports.commitDecisionUnobserved.execute).toHaveBeenCalledTimes(1);
    expect(f.ports.scheduleTurnRecovery.execute).not.toHaveBeenCalled();
  });

  it('persists structured rejection feedback before releasing the claim for another direct job', async () => {
    const f = fixture('direct');
    f.ports.persistRecoveryFeedback=vi.fn(async()=>{});
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValue(new StudyxHttpError('DECISION_REJECTED',false,422,1,
      {reason:'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION',subjects:['price'],violations:[]}));
    vi.mocked(f.ports.scheduleTurnRecovery.execute).mockResolvedValue({outcome:'scheduled',attempt:1,delay_ms:2000});
    await runAgentATurn(f.ports);
    expect(f.ports.persistRecoveryFeedback).toHaveBeenCalledWith(expect.objectContaining({batch_id:UUID,turn_id:UUID,
      rejection:expect.objectContaining({rejections:expect.arrayContaining([{code:'FACT_VALUE_MISMATCH',subject:'price'}])})}));
    expect(vi.mocked(f.ports.persistRecoveryFeedback).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(f.ports.scheduleTurnRecovery.execute).mock.invocationCallOrder[0]!);
    const stored=vi.mocked(f.ports.persistRecoveryFeedback).mock.calls[0]![0];
    expect(stored.rejection.authorized_alternatives).toMatchObject({fact_ids:[],actions:['none']});
  });
  it.each(['BRAIN_DEEPSEEK_HTTP_402', 'BRAIN_DEEPSEEK_TIMEOUT'])('a provider failure (%s) never ends on «no te entendí» and raises the operational signal', async code => {
    const f = fixture('direct');
    f.ports.generateDeepSeek = vi.fn(async () => { throw Object.assign(new Error(code), { code }); });
    await runAgentATurn(f.ports);
    const replies = f.commits.map(commit => commit.decision.response ?? '').join('|');
    expect(replies).not.toMatch(/no te entend/iu);
    expect(f.commits.length).toBeGreaterThan(0);
    expect(f.ports.log).toHaveBeenCalledWith('studyx.turn.llm_provider_unavailable', expect.objectContaining({ ops_alert: true }));
  });
  describe('deterministic policy rejections are not retried identically', () => {
    const reject = (f: ReturnType<typeof fixture>, reason: string, subjects: string[] = []) =>
      vi.mocked(f.ports.commitDecisionUnobserved.execute).mockImplementation(async ({ input }) => {
        f.commits.push(input);
        throw new StudyxHttpError('DECISION_REJECTED', false, 422, 1, { reason, subjects, violations: [] });
      });
    async function firstAttempt(reason: string, subjects: string[], arrange?: (f: ReturnType<typeof fixture>) => void) {
      const f = fixture('direct'); arrange?.(f);
      f.ports.persistRecoveryFeedback = vi.fn(async () => {});
      reject(f, reason, subjects);
      vi.mocked(f.ports.scheduleTurnRecovery.execute).mockResolvedValue({ outcome: 'scheduled', attempt: 1, delay_ms: 2000 });
      await runAgentATurn(f.ports);
      expect(f.ports.scheduleTurnRecovery.execute).toHaveBeenCalledTimes(1);
      return vi.mocked(f.ports.persistRecoveryFeedback).mock.calls[0]![0];
    }
    it('commits a reply instead of scheduling the same retry when the previous attempt had the same fingerprint', async () => {
      const feedback = await firstAttempt('AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['price']);
      const f = fixture('direct');
      f.ports.input = { trace_id: UUID, recovery_feedback: feedback };
      reject(f, 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['price']);
      await runAgentATurn(f.ports);
      expect(f.ports.scheduleTurnRecovery.execute).not.toHaveBeenCalled();
      expect(f.commits.map(commit => commit.decision.response ?? '').join('|')).not.toMatch(/no te entend/iu);
      expect(f.commits.at(-1)!.decision.response).toBe('Recibí tu mensaje, pero tuve una demora para procesarlo.');
    });
    it('asks only for the missing contact data when the same contact rejection repeats', async () => {
      const arrange = (f: ReturnType<typeof fixture>) => { f.ports.owned.contact_intake_missing = ['correo']; };
      const feedback = await firstAttempt('PAYMENT_CONTACT_REQUIRED', [], arrange);
      const f = fixture('direct'); arrange(f);
      f.ports.input = { trace_id: UUID, recovery_feedback: feedback };
      reject(f, 'PAYMENT_CONTACT_REQUIRED');
      await runAgentATurn(f.ports);
      expect(f.ports.scheduleTurnRecovery.execute).not.toHaveBeenCalled();
      expect(f.commits.map(commit => commit.decision)).toContainEqual(expect.objectContaining({ response: expect.stringMatching(/tu correo/u), missing_information: ['correo'] }));
    });
    it('asks only for the confirmation when the contact data was just written in this turn', async () => {
      const feedback = await firstAttempt('PAYMENT_CONTACT_CONFIRMATION_REQUIRED', []);
      expect(feedback.rejection.rejections).toContainEqual(expect.objectContaining({ subject: 'payment_contact_confirmation_required' }));
      const f = fixture('direct');
      f.ports.input = { trace_id: UUID, recovery_feedback: feedback };
      reject(f, 'PAYMENT_CONTACT_CONFIRMATION_REQUIRED');
      await runAgentATurn(f.ports);
      expect(f.ports.scheduleTurnRecovery.execute).not.toHaveBeenCalled();
      expect(f.commits.map(commit => commit.decision.response ?? '').join('|')).toMatch(/confirm/iu);
    });
    it('keeps the first retry for a rejection the previous attempt did not have', async () => {
      const feedback = await firstAttempt('AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['price']);
      const f = fixture('direct');
      f.ports.input = { trace_id: UUID, recovery_feedback: feedback };
      f.ports.persistRecoveryFeedback = vi.fn(async () => {});
      reject(f, 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['logistics']);
      vi.mocked(f.ports.scheduleTurnRecovery.execute).mockResolvedValue({ outcome: 'scheduled', attempt: 2, delay_ms: 2000 });
      await runAgentATurn(f.ports);
      expect(f.ports.scheduleTurnRecovery.execute).toHaveBeenCalledTimes(1);
    });
  });
  it('records the deterministic rejection codes and subjects of the attempt without any text', async () => {
    const f = fixture('direct');
    f.ports.attemptDiagnostics = { rejection_codes: new Set(), rejection_subjects: new Set(), failure_codes: new Set() };
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValue(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', subjects: ['price'], violations: [{ code: 'x', value: 'USD 25', sentence: 'Cuesta USD 25 hoy' }] }));
    await runAgentATurn(f.ports);
    expect([...f.ports.attemptDiagnostics.rejection_codes]).toContain('FACT_VALUE_MISMATCH');
    expect([...f.ports.attemptDiagnostics.rejection_subjects]).toContain('price');
    expect(JSON.stringify([...f.ports.attemptDiagnostics.failure_codes, ...f.ports.attemptDiagnostics.rejection_subjects])).not.toMatch(/USD|Cuesta/u);
  });
  it('records a model timeout by its code', async () => {
    const f = fixture('direct');
    f.ports.attemptDiagnostics = { rejection_codes: new Set(), rejection_subjects: new Set(), failure_codes: new Set() };
    f.ports.generateDeepSeek = vi.fn(async () => { throw Object.assign(new Error('BRAIN_DEEPSEEK_TIMEOUT'), { code: 'BRAIN_DEEPSEEK_TIMEOUT' }); });
    await runAgentATurn(f.ports);
    expect([...f.ports.attemptDiagnostics.failure_codes].join('|')).toMatch(/BRAIN_DEEPSEEK_TIMEOUT/u);
  });
  it('does not sleep inside the function when a scheduled recovery is owned by the durable job (direct)', async () => {
    const f = fixture('direct');
    f.ports.deferRecoveryToQueue = true;
    f.ports.persistRecoveryFeedback = vi.fn(async () => {});
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValue(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', subjects: ['price'], violations: [] }));
    vi.mocked(f.ports.scheduleTurnRecovery.execute).mockResolvedValue({ outcome: 'scheduled', attempt: 1, delay_ms: 10_000 });
    const result = await runAgentATurn(f.ports);
    expect(result.outcome).toBe('finished');
    expect(f.ports.step.sleep).not.toHaveBeenCalledWith(expect.stringContaining('rejected-turn-recovery-wait'), expect.anything());
    expect(f.ports.getOrCreateEvidenceWorkflow).not.toHaveBeenCalled();
  });
  it('replays the identical full context/proposal across both channel ports', async () => {
    const botpress = fixture('botpress'), direct = fixture('direct');
    const first = await runAgentATurn(botpress.ports), second = await runAgentATurn(direct.ports);
    expect(first.outcome).toBe('committed'); expect(second.outcome).toBe('committed');
    expect(direct.contexts).toEqual(botpress.contexts); expect(direct.commits).toEqual(botpress.commits);
    expect(direct.commits[0].agent_turn_v2?.conversation_only).toBeUndefined();
    expect(direct.commits[0].supports_send_fencing).toBe(true);
    expect(direct.ports.planConversation.execute).not.toHaveBeenCalled();
  });
  it.each(['missing_data', 'email_correction', 'course_change', 'current_promotion',
    'requested_material', 'plan_choice', 'alternate_call_destination', 'newer_inbound_suppression'] as const)(
    'replays full claimed context and proposal through both ports: %s', async kind => {
      const botpress = fixture('botpress'), direct = fixture('direct');
      const prepare = (f: ReturnType<typeof fixture>) => {
        const owned = f.ports.owned;
        owned.contact_intake = { nombre: 'Ana', apellido: 'Pérez', correo: 'ana@example.test', telefono: '+5491169004497' };
        owned.contact_intake_missing = [];
        owned.call_intake_readiness = { status: 'ready', requirements: [] };
        const current = owned.context.batch_messages[0]!;
        const value = proposal();
        const state = owned.conversation_state_v1!;
        if (kind === 'missing_data') {
          current.content = 'Quiero pagar, qué datos necesitas?'; owned.contact_intake.correo = null;
          owned.contact_intake_missing = ['correo'];
          value.response.messages = ['Cuál es tu correo electrónico?'];
          value.profile_requests = [{ message_index: 0, fields: ['correo'], purpose: 'payment', mode: 'collect' }];
        } else if (kind === 'email_correction') {
          current.content = 'Corrige mi correo a nueva@example.test';
          owned.contact_profile = { version: 2, sources: [{ id: current.id, text: current.content, sequence: 11 }], pending_requests: [] };
          value.move.move = 'provide_contact_details';
          value.profile_updates = [{ field: 'correo', operation: 'correct', value: 'nueva@example.test', source_message_id: current.id, source_quote: current.content }];
          value.response.messages = ['Ya tengo tu correo corregido.'];
          f.ports.captureContactProfile.execute = vi.fn(async () => ({ version: 3,
            values: { ...owned.contact_intake, correo: 'nueva@example.test' }, accepted_fields: ['correo'], rejections: [] }));
        } else if (kind === 'course_change') {
          current.content = 'Prefiero Curso 1'; value.move.move = 'select_course'; value.move.course_reference = 'Curso 1';
          owned.catalog_resolution = { kind: 'exact', offeringCode: 'curso-1', displayName: 'Curso 1', academy: 'Tecnología', match: 'canonical' };
          value.response.messages = ['Qué te interesa aprender en ese curso?'];
        } else if (kind === 'current_promotion') {
          current.content = 'Qué cursos me quedan con la promoción?';
          owned.course_bonus_capability = { enabled: true, max_bonus_courses: 3, may_offer_bonus: false, status: 'offer_available',
            may_schedule_checkin: false, may_request_review: false, may_accept_offer: true, may_send_promoted_payment: false,
            promotion_code: 'redes-con-curso-1', promotion_cycle_id: UUID, offer_version: 1, package_status: 'offered',
            interest_offering_code: 'redes-informaticas', accepted_at: null,
            bonus_offerings: [{ code: 'curso-1', display_name: 'Curso 1', position: 1, offered_at: NOW }],
            delivered_bonus_offerings: [{ code: 'curso-1', display_name: 'Curso 1', position: 1 }] };
          value.response.messages = ['Tienes Redes Informáticas y Curso 1 en tu promoción.'];
          value.course_mentions = [{ offering_code: 'redes-informaticas', role: 'paid' }, { offering_code: 'curso-1', role: 'bonus' }];
          value.used_fact_ids = ['offering:redes-informaticas:name:v1', 'offering:curso-1:name:v1'];
        } else if (kind === 'requested_material') {
          current.content = 'Envíame el programa de Redes Informáticas';
          owned.course_programs = { available_offering_codes: ['redes-informaticas'], sent_offering_codes: [] };
          value.move.move = 'request_course_program'; value.move.course_reference = 'Redes Informáticas';
          value.response.messages = ['Te comparto el programa.'];
          value.proposed_action = { type: 'send_course_program', offering_code: 'redes-informaticas' };
        } else if (kind === 'plan_choice') {
          current.content = 'Elijo las 12 cuotas, envíame el link'; state.selected_payment_plan = 'monthly_12';
          value.move.move = 'select_payment_plan'; value.move.payment_plan = 'monthly_12';
          value.proposed_action = { type: 'send_payment_link', offering_code: 'redes-informaticas', payment_plan: 'monthly_12' };
          value.response.messages = ['Te comparto el enlace para comenzar.'];
        } else if (kind === 'alternate_call_destination') {
          current.content = 'Sí, ahora puedo, llámame al +5491169004498'; value.move.move = 'request_call';
          Object.assign(state, { call_preference: 'call', call_offer_status: 'accepted', awaiting_reply: 'call_or_chat' });
          owned.call_intake_readiness = { status: 'ready', requirements: [] };
          value.call_destination = { phone_e164: '+5491169004498', source_message_id: current.id, source_quote: current.content };
          value.proposed_action = { type: 'request_call_now', reason: 'direct_request',
            availability: { kind: 'availability_reply', source_message_id: current.id, source_quote: current.content } };
          value.response.messages = ['Te llamo ahora a ese número.'];
        } else {
          f.ports.commitDecisionUnobserved.execute = vi.fn<AgentATurnPorts['commitDecisionUnobserved']['execute']>(async ({ input }) => {
            f.commits.push(input); return { ...f.receipt, status: 'rejected', next_state: 'completed', outbound: null, outbounds: [] };
          });
        }
        f.ports.generateDeepSeek = vi.fn<NonNullable<AgentATurnPorts['generateDeepSeek']>>(async args => {
          args.on_provider_request?.(); f.contexts.push(structuredClone(args.context));
          const replay = structuredClone(value);
          if (args.context.turn_rejection) replay.repair_of = { rejection_id: args.context.turn_rejection.rejection_id, attempt: 1 };
          return { proposal: replay, provider: 'deepseek-direct', model: 'deepseek-v4-flash', latency_ms: 1, attempt_count: 1 };
        });
        return value;
      };
      const expected = prepare(botpress); prepare(direct);
      const first = await runAgentATurn(botpress.ports), second = await runAgentATurn(direct.ports);
      expect(first.outcome).toBe('committed'); expect(second.outcome).toBe('committed');
      expect(direct.contexts).toEqual(botpress.contexts); expect(direct.commits).toEqual(botpress.commits);
      const committed = direct.commits.at(-1)!;
      expect(committed.supports_turn_supersession).toBe(true);
      expect(committed.agent_turn_v2?.proposal.proposed_action).toEqual(expected.proposed_action);
      expect(committed.agent_turn_v2?.proposal.profile_updates).toEqual(expected.profile_updates);
      if (kind === 'course_change') expect(committed.agent_turn_v2?.proposal.move.course_reference).toBe('Curso 1');
      if (kind === 'alternate_call_destination') expect(committed.agent_turn_v2?.proposal.call_destination).toEqual(expected.call_destination);
      if (kind === 'email_correction') expect(direct.ports.owned.contact_intake?.correo).toBe('nueva@example.test');
      if (kind === 'current_promotion') expect(direct.ports.owned.course_bonus_capability).toEqual(botpress.ports.owned.course_bonus_capability);
      if (first.outcome === 'committed' && second.outcome === 'committed') {
        expect(second.committed.outbounds).toEqual(first.committed.outbounds);
        if (kind === 'newer_inbound_suppression') expect(second.committed).toMatchObject({ status: 'rejected', outbounds: [] });
      }
    });
  it('preserves the authoritative rejection repair and observes both commit attempts', async () => {
    const f = fixture('direct');
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValueOnce(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', subjects: ['price'], violations: [] }));
    const result = await runAgentATurn(f.ports);
    expect(result.outcome).toBe('committed'); expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(2);
    expect(f.contexts.at(-1)?.turn_rejection?.rejections).toContainEqual({ code: 'FACT_VALUE_MISMATCH', subject: 'price' });
    expect(f.events.filter(e => e.kind === 'commit_proposed')).toHaveLength(2);
    expect(f.events.some(e => e.kind === 'backend_rejection')).toBe(true);
  });
  it('carries support evidence through a backend rejection when the rewrite omits it', async () => {
    const f = fixture('direct');
    const support = { status: 'open' as const, source_message_id: UUID, source_quote: 'Soy alumna y no puedo entrar al campus' };
    f.ports.owned.context.batch_messages[0]!.content = support.source_quote;
    const generate = f.ports.generateDeepSeek!;
    f.ports.generateDeepSeek = vi.fn(async args => {
      const generated = await generate(args);
      return args.context.turn_rejection ? generated : { ...generated, proposal: { ...generated.proposal, support_issue: support } };
    });
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValueOnce(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', subjects: ['price'], violations: [] }));
    const result = await runAgentATurn(f.ports);
    expect(result.outcome).toBe('committed');
    expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(2);
    expect(f.commits.at(-1)?.agent_turn_v2?.proposal.support_issue).toEqual(support);
  });

  it('preserves safe authored conversation after payment reservation rejection without executing an effect', async () => {
    const f = fixture('direct');
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValueOnce(new StudyxHttpError('DECISION_REJECTED', false, 422, 1,
      { reason: 'LINK_CONFIG_MISSING', subjects: ['send_payment_link'], violations: [] }));
    const result = await runAgentATurn(f.ports);
    expect(result.outcome).toBe('committed');
    expect(f.commits.at(-1)?.agent_turn_v2?.proposal.response.messages).toEqual(proposal().response.messages);
    expect(f.commits.at(-1)?.agent_turn_v2?.proposal.proposed_action).toEqual({ type: 'none' });
    expect(f.events.some(e => e.kind === 'backend_rejection')).toBe(true);
  });
  it('propagates a newer signed inbound before any profile or commit repair can run', async () => {
    const f = fixture('direct');
    const stale = Object.assign(new Error('WHATSAPP_NEWER_INBOUND'), { code: 'WHATSAPP_NEWER_INBOUND' });
    vi.mocked(f.ports.commitDecisionUnobserved.execute).mockRejectedValueOnce(stale);
    await expect(runAgentATurn(f.ports)).rejects.toThrow('WHATSAPP_NEWER_INBOUND');
    expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(1);
    expect(f.ports.commitDecisionUnobserved.execute).toHaveBeenCalledTimes(1);
    expect(f.ports.scheduleTurnRecovery.execute).not.toHaveBeenCalled();
  });
  it('keeps actual provider backoff and caps a transient retry at two physical requests', async () => {
    const f = fixture('direct');
    vi.mocked(f.ports.generateDeepSeek!).mockRejectedValueOnce(new Error('BRAIN_DEEPSEEK_HTTP_503'));
    expect((await runAgentATurn(f.ports)).outcome).toBe('committed');
    expect(f.ports.step.sleep).toHaveBeenCalledWith('agent-a-provider-backoff', 2500);
    expect(f.ports.generateDeepSeek).toHaveBeenCalledTimes(2);
  });
});
