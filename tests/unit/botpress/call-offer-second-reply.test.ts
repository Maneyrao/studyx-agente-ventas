import { describe, expect, it, vi } from 'vitest';
import { authorizeAgentTurnV2 } from '@/features/conversation/domain/agent-turn-policy-v2';
import { createDefaultConversationStateV1 } from '@/features/conversation/domain/conversation-planner';
import { mayOfferCallV1 } from '@/shared/conversation/bonus-ladder';
import {
  PROACTIVE_CALL_OFFER_LIMIT_V1,
  SECOND_REPLY_CALL_OFFER_FALLBACK_V1,
} from '@/shared/conversation/call-offer-format';
import { callOfferRequiredForProposalV1, evaluateCallOfferTurnPolicyV1 } from '../../../botpress-agent/src/lib/conversation/call-offer-turn-policy';
import { resolveAgentAPlannerlessProposalV2 } from '../../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless';
import { buildAgentABrainInstructionsV1 } from '../../../botpress-agent/src/prompts/agent-a-brain-v1';
import type { AgentAContextV1, AgentATurnProposalV1 } from '../../../botpress-agent/src/schemas/agent-a-brain';

/**
 * Owner rule 2026-12-16: the second real agent reply MUST close with the optional
 * call invitation (after answering); after that invitation the agent never
 * offers again on its own. The requirement is decided by the backend from
 * durable facts (reply number, ledger, exceptions), never by the model.
 */

const NAME_FACT = 'offering:maquillaje-profesional:name:v1';
const PRICE_FACT = 'payment:maquillaje-profesional:one_time:label:v1';
const REJECTION_ID = '00000000-0000-4000-8000-000000000001';

function context(overrides: {
  readonly replyNumber?: number;
  readonly text?: string;
  readonly state?: Partial<AgentAContextV1['commercial_state']>;
  readonly mayOffer?: boolean;
} = {}): AgentAContextV1 {
  const base: AgentAContextV1 = {
    schema_version: 1,
    turn: { batch_messages: [{ id: 'm1', text: overrides.text ?? '¿Cuánto cuesta?' }], recent_turns: [] },
    customer: { display_name: null, memories: [] },
    identity: null,
    continuity: {
      assistant_has_spoken: (overrides.replyNumber ?? 2) > 1,
      first_name_status: 'missing', last_agent_reply: null,
      ...(overrides.replyNumber === undefined ? { agent_reply_number: 2 } : { agent_reply_number: overrides.replyNumber }),
    },
    commercial_state: {
      selected_offering_code: 'maquillaje-profesional', selected_payment_plan: null,
      stage: 'course_selected', call_preference: 'unknown', call_offer_status: 'not_offered',
      call_offer_count: 0, awaiting_reply: 'none', payment_reported: false,
      ...overrides.state,
    },
    obligations: { stage: 'course_selected', owes: [], not_yet: [] },
    catalog: {
      available_offerings: [],
      selected_offering: {
        code: 'maquillaje-profesional', display_name: 'Maquillaje Profesional', area_code: 'moda-belleza',
        facts: [{ id: NAME_FACT, kind: 'offering_name', value: 'Maquillaje Profesional' }],
      },
      areas: [], candidate_offerings: [],
      payment_plans: [{ code: 'one_time', fact_id: PRICE_FACT, label: '1 pago de USD 360' }],
    },
    capabilities: {
      may_reply: true, may_offer_call: overrides.mayOffer ?? true, may_request_call_now: false,
      may_present_payment_options: true, may_send_payment_link: false,
      authorized_payment_plan: null, intake_status: 'known' as const, intake_missing: [],
    },
  };
  return base;
}

function required(ctx: AgentAContextV1): AgentAContextV1 {
  return { ...ctx, capabilities: { ...ctx.capabilities, call_offer_required: true } };
}

function proposal(overrides: Partial<AgentATurnProposalV1> = {}): AgentATurnProposalV1 {
  return {
    schema_version: 1,
    move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [],
      course_reference: 'Maquillaje Profesional', confidence: 1 },
    response: { messages: ['El curso sale 1 pago de USD 360.'], call_offer: null },
    proposed_action: { type: 'none' },
    used_fact_ids: [NAME_FACT, PRICE_FACT],
    used_memory_ids: [], memory_candidates: [], repair_of: null,
    ...overrides,
  } as AgentATurnProposalV1;
}

function generated(value: AgentATurnProposalV1) {
  return { proposal: value, provider: 'deepseek-direct' as const, model: 'deepseek-v4-flash',
    latency_ms: 100, attempt_count: 1 as const };
}

const withOffer = (call_offer: string, repairOf = false) => proposal({
  response: { messages: ['El curso sale 1 pago de USD 360.'], call_offer },
  ...(repairOf ? { repair_of: { rejection_id: REJECTION_ID, attempt: 1 } } : {}),
});

describe('call offer policy: second reply requirement', () => {
  it('does not require an offer on the first reply', () => {
    expect(evaluateCallOfferTurnPolicyV1({ context: context({ replyNumber: 1 }) }))
      .toMatchObject({ offer_required: false });
  });

  it('requires it on the second reply when nothing blocks it', () => {
    expect(evaluateCallOfferTurnPolicyV1({ context: context() }))
      .toMatchObject({ offer_required: true, offer_allowed: true, reason: 'SECOND_REPLY_OFFER_REQUIRED' });
  });

  it.each([3, 4])('does not require an offer on reply %i (no offer on its own initiative later)', (replyNumber) => {
    expect(evaluateCallOfferTurnPolicyV1({ context: context({ replyNumber }) }).offer_required).toBe(false);
  });

  it('is not required when the reply number is unknown', () => {
    const ctx = context();
    delete (ctx.continuity as { agent_reply_number?: number }).agent_reply_number;
    expect(evaluateCallOfferTurnPolicyV1({ context: ctx }).offer_required).toBe(false);
  });

  it('never allows a proactive offer once one was made', () => {
    const verdict = evaluateCallOfferTurnPolicyV1({ context: context({
      replyNumber: 5, state: { call_offer_count: 1, call_offer_status: 'offered' },
    }) });
    expect(verdict).toMatchObject({ offer_required: false, offer_allowed: false, reason: 'CALL_OFFER_LIMIT_REACHED' });
  });

  it.each([
    ['the customer already asked for a call', { call_preference: 'call' as const }],
    ['the customer already accepted a call', { call_offer_status: 'accepted' as const }],
    ['the customer declined calls', { call_preference: 'declined' as const, call_offer_status: 'declined' as const }],
    ['the customer prefers chat', { call_preference: 'chat' as const }],
    ['a call is active', { active_call: { call_id: '00000000-0000-4000-8000-0000000000c1', status: 'in_progress' } }],
    ['the sale is closed', { stage: 'closed' as const }],
    ['a payment was reported', { payment_reported: true }],
  ])('is not required when %s', (_name, state) => {
    expect(evaluateCallOfferTurnPolicyV1({ context: context({ state }) }).offer_required).toBe(false);
  });

  it('is not required on a support hold or a reserved silence invitation (may_offer_call=false)', () => {
    expect(evaluateCallOfferTurnPolicyV1({ context: context({ mayOffer: false }) }).offer_required).toBe(false);
  });

  it.each(['no quiero recibir más mensajes', 'Prefiero seguir por acá, gracias', 'mandame el link de pago'])(
    'is not required when the customer says "%s"', (text) => {
      expect(evaluateCallOfferTurnPolicyV1({ context: context({ text }) }).offer_required).toBe(false);
    });

  it('shares one proactive limit with the context permission', () => {
    expect(PROACTIVE_CALL_OFFER_LIMIT_V1).toBe(1);
    const facts = { may_respond: true, blocked: false, active_call: null, call_preference: 'unknown',
      call_offer_status: 'not_offered', stage: 'course_selected', payment_reported: false };
    expect(mayOfferCallV1({ ...facts, call_offer_count: 0 })).toBe(true);
    expect(mayOfferCallV1({ ...facts, call_offer_count: 1 })).toBe(false);
  });
});

describe('resolver: mandatory second-reply invitation', () => {
  it('accepts an answer that already closes with the invitation, without a rewrite', async () => {
    const repair = vi.fn();
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(withOffer('Si quieres, coordinamos una llamada con la asesora. Te sirve?')),
      context: required(context()), repair_enabled: true, repair, rejection_id: REJECTION_ID,
    });
    expect(repair).not.toHaveBeenCalled();
    expect(result.effective.proposal.response.call_offer).toBe('Si quieres, coordinamos una llamada con la asesora. Te sirve?');
    expect(result.effective.proposal.response.messages).toEqual(['El curso sale 1 pago de USD 360.']);
  });

  it('rejects a reply without the invitation with CALL_OFFER_REQUIRED and takes the rewrite that includes it', async () => {
    const repair = vi.fn(async (rejection) => {
      expect(rejection.rejections).toEqual([{ code: 'CALL_OFFER_REQUIRED', subject: 'call_offer' }]);
      return generated(withOffer('Si quieres, coordinamos una llamada con la asesora. Te sirve?', true));
    });
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: required(context()), repair_enabled: true, repair,
      rejection_id: REJECTION_ID,
    });
    expect(repair).toHaveBeenCalledTimes(1);
    expect(result.evidence).toMatchObject({ repair_attempted: true, repaired: true });
    expect(result.effective.proposal.response.call_offer).toContain('llamada');
  });

  it('keeps the model answer and appends the fixed invitation when the rewrite still omits it', async () => {
    const repair = vi.fn(async () => generated(proposal({
      response: { messages: ['Son USD 360 en un solo pago, o en cuotas.'], call_offer: null },
      repair_of: { rejection_id: REJECTION_ID, attempt: 1 },
    })));
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: required(context()), repair_enabled: true, repair,
      rejection_id: REJECTION_ID,
    });
    expect(repair).toHaveBeenCalledTimes(1);
    expect(result.effective.proposal.response.messages).toEqual(['Son USD 360 en un solo pago, o en cuotas.']);
    expect(result.effective.proposal.response.call_offer).toBe(SECOND_REPLY_CALL_OFFER_FALLBACK_V1);
    expect(result.rejection?.rejections.map((reason) => reason.code)).toContain('CALL_OFFER_REQUIRED');
  });

  it('appends the fixed invitation when the rewrite fails in transport (never a contingency)', async () => {
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: required(context()), repair_enabled: true,
      repair: async () => { throw new Error('provider down'); }, rejection_id: REJECTION_ID,
    });
    expect(result.effective.proposal.response.messages).toEqual(['El curso sale 1 pago de USD 360.']);
    expect(result.effective.proposal.response.call_offer).toBe(SECOND_REPLY_CALL_OFFER_FALLBACK_V1);
  });

  it('appends the fixed invitation directly when no rewrite is available', async () => {
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: required(context()), repair_enabled: false,
      repair: vi.fn(), rejection_id: REJECTION_ID,
    });
    expect(result.effective.proposal.response.call_offer).toBe(SECOND_REPLY_CALL_OFFER_FALLBACK_V1);
  });

  it('does not demand an invitation when the capability is absent (third reply and later)', async () => {
    const repair = vi.fn();
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: context({ replyNumber: 3 }), repair_enabled: true, repair,
      rejection_id: REJECTION_ID,
    });
    expect(repair).not.toHaveBeenCalled();
    expect(result.effective.proposal.response.call_offer).toBeNull();
  });

  it('does not demand it when the customer asks for the call in this reply', async () => {
    const repair = vi.fn();
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal({
        move: { schema_version: 1, move: 'request_call', secondary_moves: [], vetoes: [],
          course_reference: 'Maquillaje Profesional', confidence: 1 },
        response: { messages: ['Claro. Me dices tu nombre para coordinar?'], call_offer: null },
      })),
      context: required(context({ text: 'llamame por favor' })), repair_enabled: true, repair,
      rejection_id: REJECTION_ID,
    });
    expect(repair).not.toHaveBeenCalled();
    expect(result.effective.proposal.response.call_offer).toBeNull();
  });

  it('does not demand it when the model vetoes the call or moves to checkout', () => {
    const ctx = required(context());
    expect(callOfferRequiredForProposalV1(ctx, proposal())).toBe(true);
    expect(callOfferRequiredForProposalV1(ctx, proposal({
      move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: ['call'],
        course_reference: 'Maquillaje Profesional', confidence: 1 } }))).toBe(false);
    expect(callOfferRequiredForProposalV1(ctx, proposal({
      move: { schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [],
        course_reference: 'Maquillaje Profesional', confidence: 1 } }))).toBe(false);
    expect(callOfferRequiredForProposalV1(ctx, proposal({
      move: { schema_version: 1, move: 'ask_course_information', secondary_moves: ['continue_by_chat'], vetoes: [],
        course_reference: 'Maquillaje Profesional', confidence: 1 } }))).toBe(false);
  });

  it('the fixed invitation is authorized by the backend policy and spends the one proactive offer', async () => {
    const result = await resolveAgentAPlannerlessProposalV2({
      initial: generated(proposal()), context: required(context()), repair_enabled: false,
      repair: vi.fn(), rejection_id: REJECTION_ID,
    });
    const state = {
      ...createDefaultConversationStateV1({ workspace_id: 'w', conversation_id: 'c', contact_id: 'u' }),
      selected_offering_code: 'maquillaje-profesional', stage: 'course_selected' as const,
    };
    const authority = authorizeAgentTurnV2({
      proposal: result.effective.proposal, state,
      offerings: [{ code: 'maquillaje-profesional', display_name: 'Maquillaje Profesional' }],
      facts: [{ id: PRICE_FACT, kind: 'payment_plan_label', source: 'business_snapshot', value: '1 pago de USD 360',
        offering_code: 'maquillaje-profesional', payment_plan: 'one_time' }],
      contact_intake: { nombre: null, apellido: null, correo: null, telefono: null },
      semantic_rejections: 'advisory', call_policy: { may_offer_call: true, may_request_call_now: false },
    });
    expect(authority).toMatchObject({ ok: true, transition: { call_offer_count: 1 } });
  });

  it('after one invitation the backend refuses any further proactive one', () => {
    const state = {
      ...createDefaultConversationStateV1({ workspace_id: 'w', conversation_id: 'c', contact_id: 'u' }),
      selected_offering_code: 'maquillaje-profesional', stage: 'course_selected' as const,
      call_offer_count: 1 as const, call_offer_status: 'offered' as const,
    };
    const authority = authorizeAgentTurnV2({
      proposal: withOffer('Si quieres, coordinamos una llamada con la asesora. Te sirve?'), state,
      offerings: [{ code: 'maquillaje-profesional', display_name: 'Maquillaje Profesional' }],
      facts: [], contact_intake: { nombre: null, apellido: null, correo: null, telefono: null },
      semantic_rejections: 'blocking', call_policy: { may_offer_call: true, may_request_call_now: false },
    });
    expect(authority.ok).toBe(false);
  });
});

describe('model instructions', () => {
  it('state the requirement only when the backend demands it', () => {
    expect(buildAgentABrainInstructionsV1(required(context()))).toContain('<call_offer_required>');
    expect(buildAgentABrainInstructionsV1(context({ replyNumber: 3 }))).not.toContain('<call_offer_required>');
  });
});
