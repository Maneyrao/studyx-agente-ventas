import { describe, expect, it } from 'vitest';

/**
 * The deterministic call fast path: unambiguous signals skip catalog and
 * model, everything else falls through, and a negation can never request a
 * call. The emitted decisions are Decision v4 — the backend re-validates
 * consent on commit either way.
 */
import { matchCallHandoffFastPath } from '../../../botpress-agent/src/utils/call-handoff-fast-path';
import type { ClaimedTurn } from '../../../botpress-agent/src/schemas/contracts';

const UUID = '18a823e8-27c2-4279-9956-058f45f33cd5';

function claimed(overrides: {
  texts?: string[];
  recentTexts?: string[];
  allowedActions?: Array<'offer_call' | 'request_call_now'>;
  contactIntakeMissing?: Array<'nombre' | 'apellido' | 'correo' | 'telefono'>;
  openOffer?: boolean;
  acceptedOffer?: boolean;
  course?: string | null;
  route?: ClaimedTurn['deterministic_route'];
  awaitingReply?: NonNullable<ClaimedTurn['conversation_state_v1']>['awaiting_reply'];
  callIntakeStatus?: 'ready' | 'needs_input' | 'unknown';
}): ClaimedTurn {
  const texts = overrides.texts ?? ['Llamame'];
  return {
    outcome: 'claimed',
    trace_id: UUID,
    batch: {
      id: UUID,
      claim_token: UUID,
      conversation_id: UUID,
      contact_id: UUID,
      lease_until: '2026-08-16T00:00:10.000Z',
      hard_deadline_at: '2026-08-16T00:00:04.000Z',
      message_count: texts.length,
      stolen: false,
    },
    turn_id: UUID,
    policy: {
      may_respond: true,
      allowed_response_types: ['social_reply', 'commercial_reply', 'clarification'],
      reason: null,
    },
    contact: {
      id: UUID,
      status: 'prospecto',
      name: null,
      blocked: false,
      consent_status: 'allowed',
      opted_in_at: '2026-08-12T00:00:00.000Z',
    },
    contact_intake_missing: overrides.contactIntakeMissing ?? [],
    call_intake_readiness: {
      status: overrides.callIntakeStatus
        ?? ((overrides.contactIntakeMissing?.length ?? 0) > 0 ? 'needs_input' : 'ready'),
      requirements: (overrides.contactIntakeMissing ?? []).map((field) => ({
        field,
        reason: 'missing' as const,
      })),
    },
    context: {
      batch_messages: texts.map((text, index) => ({
        id: UUID,
        conversation_seq: index + 1,
        content: text,
        created_at: '2026-08-16T00:00:00.000Z',
        message_type: 'text',
      })),
      recent_turns: (overrides.recentTexts ?? []).map((content, index) => ({
        direction: 'inbound' as const,
        content,
        created_at: `2026-08-15T23:59:${String(index).padStart(2, '0')}.000Z`,
      })),
      summary: { text: null, version: 0, updated_at: null },
      selected_memories: [],
      long_term_memory_available: false,
      knowledge_base: [],
      knowledge_base_available: false,
      knowledge_base_dropped: 0,
      injection_suspected_count: 0,
    },
    sales_context: {
      mode: 'advising',
      course_of_interest: overrides.course ?? null,
      open_call_offer: overrides.openOffer
        ? { decision_id: UUID, expires_at: '2026-08-16T00:15:00.000Z' }
        : null,
      accepted_call_offer: overrides.acceptedOffer
        ? { decision_id: UUID, expires_at: '2026-08-16T00:15:00.000Z' }
        : null,
      active_call: null,
      allowed_actions: overrides.allowedActions ?? ['offer_call'],
      last_call_result: null,
    },
    deterministic_route: overrides.route ?? null,
    conversation_state_v1: {
      selected_offering_code: null,
      selected_payment_plan: null,
      stage: 'exploring',
      call_preference: 'unknown',
      call_offer_status: overrides.acceptedOffer ? 'offered' : 'not_offered',
      call_offer_count: overrides.acceptedOffer ? 1 : 0,
      awaiting_reply: overrides.awaitingReply ?? (overrides.acceptedOffer ? 'call_or_chat' : 'none'),
      payment_reported: false,
      version: 1,
    },
    existing_result: null,
  } as unknown as ClaimedTurn;
}

describe('matchCallHandoffFastPath', () => {
  it('a persisted availability answer with request_call_now allowed becomes a v4 request', () => {
    const answered = claimed({
      texts: ['Sí, llamame'],
      allowedActions: ['request_call_now'],
      course: 'Python',
      acceptedOffer: true,
      route: 'call_direct_request',
      awaitingReply: 'call_or_chat',
    });
    Object.assign(answered.conversation_state_v1!, { call_preference: 'call', call_offer_status: 'accepted' });
    const decision = matchCallHandoffFastPath(answered);
    expect(decision).toMatchObject({
      schema_version: 4,
      response: 'Perfecto, te llamo ahora.',
      response_type: 'call_confirmation',
      business_action: {
        type: 'request_call_now',
        reason: 'direct_request',
        course_of_interest: 'Python',
      },
    });
    expect(decision!.response).not.toMatch(/conectad|en línea|sonando/i);
  });

  it('does not dispatch a plain call request before the separate availability confirmation', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Llamame'],
      allowedActions: ['request_call_now'],
      route: 'call_direct_request',
    }))).toBeNull();
  });

  it('lets the model bind an explicit alternate destination in the current batch', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Llamame al +54 9 11 2533-4541'],
      allowedActions: ['request_call_now'],
      route: 'call_direct_request',
    }))).toBeNull();
  });

  it('keeps an earlier explicit alternate destination on the model path during intake', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Sí, puedo atender'],
      recentTexts: ['Llamame al +54 9 11 2533-4541'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      route: 'call_accepted_offer',
      awaitingReply: 'call_or_chat',
    }))).toBeNull();
  });

  it('does not treat accepting an invitation as the later availability confirmation', () => {
    const decision = matchCallHandoffFastPath(
      claimed({
        texts: ['Sí, llamame'],
        allowedActions: ['request_call_now'],
        acceptedOffer: true,
        route: 'call_direct_request',
      }),
    );

    expect(decision).toBeNull();
  });

  it('treats a direct call reply as availability only after the persisted checkpoint', () => {
    const pendingAvailability = claimed({
      texts: ['Sí, llamame'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      route: 'call_direct_request',
      awaitingReply: 'call_or_chat',
    });
    Object.assign(pendingAvailability.conversation_state_v1!, {
      call_preference: 'call',
      call_offer_status: 'accepted',
    });

    expect(matchCallHandoffFastPath(pendingAvailability)).toMatchObject({
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'direct_request' },
    });
  });

  it('accepts Gabi\'s split-key reply only after the persisted availability checkpoint', () => {
    const pendingAvailability = claimed({
      texts: ['si llamam e'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      route: 'call_direct_request',
      awaitingReply: 'call_or_chat',
    });
    Object.assign(pendingAvailability.conversation_state_v1!, {
      call_preference: 'call',
      call_offer_status: 'accepted',
    });

    expect(matchCallHandoffFastPath(pendingAvailability)).toMatchObject({
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'direct_request' },
    });
  });

  it('does not accept Gabi\'s split-key reply outside the availability checkpoint', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['si llamam e'],
      allowedActions: ['request_call_now'],
      route: 'call_direct_request',
    }))).toBeNull();
  });

  it('a direct request without policy permission falls through to the model', () => {
    expect(
      matchCallHandoffFastPath(claimed({
        texts: ['Llamame'],
        allowedActions: [],
        route: 'call_direct_request',
      })),
    ).toBeNull();
  });

  it('a direct request with missing identity falls through so the agent asks for it before calling', () => {
    expect(
      matchCallHandoffFastPath(claimed({
        texts: ['Dale, me llamas?'],
        allowedActions: ['request_call_now'],
        contactIntakeMissing: ['nombre', 'apellido'],
        route: 'call_direct_request',
      })),
    ).toBeNull();
  });

  it('falls through when the backend has not proved call intake readiness', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Llamame ahora'],
      allowedActions: ['request_call_now'],
      callIntakeStatus: 'unknown',
      route: 'call_direct_request',
    }))).toBeNull();
  });

  it('reports an already active call without creating another call action', () => {
    const active = claimed({
      texts: ['Me podes llamar?'],
      allowedActions: [],
      route: 'call_already_active' as ClaimedTurn['deterministic_route'],
    }) as ClaimedTurn;
    active.sales_context.mode = 'in_call';
    active.sales_context.active_call = { call_id: UUID, status: 'in_progress' };

    expect(matchCallHandoffFastPath(active)).toMatchObject({
      kind: 'reply',
      response_type: 'commercial_reply',
      business_action: null,
      reason_code: 'CALL_ALREADY_ACTIVE',
      response: expect.stringMatching(/ya est[aá] en proceso/i),
    });
  });

  it('an exact acceptance over an open offer falls through to ask availability', () => {
    const decision = matchCallHandoffFastPath(
      claimed({
        texts: ['sí'],
        allowedActions: ['request_call_now'],
        acceptedOffer: true,
        route: 'call_accepted_offer',
      }),
    );
    expect(decision).toBeNull();
  });

  it('a later availability confirmation can use the accepted-offer fast path', () => {
    const pendingAvailability = claimed({
      texts: ['sí'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      route: 'call_accepted_offer',
    });
    Object.assign(pendingAvailability.conversation_state_v1!, {
      call_preference: 'call',
      call_offer_status: 'accepted',
      awaiting_reply: 'call_or_chat',
    });

    expect(matchCallHandoffFastPath(pendingAvailability)).toMatchObject({
      response_type: 'call_confirmation',
      business_action: { type: 'request_call_now', reason: 'accepted_offer' },
    });
  });

  it('an accepted call offer with missing identity falls through so the agent asks before calling', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Sí'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      contactIntakeMissing: ['apellido'],
      route: 'call_accepted_offer',
    }))).toBeNull();
  });

  it('does not reinterpret a payment-data confirmation as acceptance of an older call offer', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Sí'],
      allowedActions: ['request_call_now'],
      acceptedOffer: true,
      awaitingReply: 'payment_confirmation',
      route: 'call_accepted_offer',
    }))).toBeNull();
  });

  it('a bare acceptance without an offer asks one clarification and never calls', () => {
    const decision = matchCallHandoffFastPath(
      claimed({
        texts: ['sí'],
        allowedActions: [],
        openOffer: false,
        route: 'call_acceptance_clarification',
      }),
    );
    expect(decision).toMatchObject({
      kind: 'clarify',
      response_type: 'clarification',
      business_action: null,
      next_state: 'waiting_user',
    });
    const questions = (decision!.response ?? '').match(/[?]/g) ?? [];
    expect(questions.length).toBeLessThanOrEqual(1);
  });

  it('a negation wins over the affirmative and never requests a call', () => {
    expect(
      matchCallHandoffFastPath(
        claimed({
          texts: ['Sí, pero no me llames'],
          allowedActions: ['request_call_now'],
          openOffer: true,
        }),
      ),
    ).toBeNull();
  });

  it('an opt-out never requests a call', () => {
    expect(
      matchCallHandoffFastPath(
        claimed({ texts: ['Quiero darme de baja'], allowedActions: ['request_call_now'] }),
      ),
    ).toBeNull();
  });

  it('a multi-message burst goes to the model', () => {
    expect(
      matchCallHandoffFastPath(
        claimed({
          texts: ['¿Cuánto sale Python?', 'Llamame'],
          allowedActions: ['request_call_now'],
        }),
      ),
    ).toBeNull();
  });

  it('anything outside the bounded patterns goes to the model', () => {
    expect(
      matchCallHandoffFastPath(
        claimed({ texts: ['Quiero información'], allowedActions: ['request_call_now'] }),
      ),
    ).toBeNull();
  });

  it('does not reclassify a direct-request phrase when the backend route is null', () => {
    expect(
      matchCallHandoffFastPath(
        claimed({ texts: ['Llamame'], allowedActions: ['request_call_now'], route: null }),
      ),
    ).toBeNull();
  });

  it('an immediacy request never dispatches: Emma must ask availability first', () => {
    expect(matchCallHandoffFastPath(claimed({
      texts: ['Llamame ahora'],
      allowedActions: ['request_call_now'],
      route: 'call_direct_request',
    }))).toBeNull();
  });
});
