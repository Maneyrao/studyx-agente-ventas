import { describe, expect, it } from 'vitest';

/**
 * Decision v4 freezes the call protocol between Agent A and the backend:
 * `call_offer` proposes (no side effect, waits for the customer) and
 * `call_confirmation` + `request_call_now` commits to asking for a call.
 * The model can never smuggle contact identity, call/provider IDs or consent
 * evidence. A one-call destination is allowed only in its evidence-backed
 * structured field and never changes the durable contact.
 */
import {
  DecisionValidationError,
} from '../../../src/features/orchestration/domain/decision';
import {
  parseDecisionAnyVersion,
  parseDecisionV4,
} from '../../../src/features/orchestration/domain/decision-v4';

const CONFIRMATION_RESPONSE =
  'Perfecto. Registré la llamada; nuestra asesora intenta comunicarse ahora.';

function v4(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 4,
    intent: 'commercial',
    kind: 'reply',
    response: CONFIRMATION_RESPONSE,
    response_type: 'call_confirmation',
    confidence: 1,
    reason_code: 'CALL_CONSENT_ACCEPTED',
    business_action: {
      type: 'request_call_now',
      reason: 'accepted_offer',
      course_of_interest: 'Python',
    },
    memory_candidates: [],
    missing_information: [],
    next_state: 'completed',
    retrieval_used: null,
    ...overrides,
  };
}

function callOffer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return v4({
    response: '¿Querés que te llamemos a este número?',
    response_type: 'call_offer',
    reason_code: 'CALL_OFFER_PROPOSED',
    business_action: null,
    next_state: 'waiting_user',
    ...overrides,
  });
}

function codeOf(value: Record<string, unknown>): string {
  try {
    parseDecisionV4(value);
    return 'PARSED';
  } catch (error) {
    if (error instanceof DecisionValidationError) return error.code;
    throw error;
  }
}

describe('parseDecisionV4 — request_call_now', () => {
  it('preserves exact direct promotion identities and rejects partial acceptance', () => {
    const action = {type:'accept_promotion',promotion_code:'p',interest_offering_code:'ingles_1',
      promotion_cycle_id:'11111111-1111-4111-8111-111111111111',offer_version:2};
    expect(parseDecisionV4(callOffer({response_type:'commercial_reply',business_action:action})).business_action).toEqual(action);
    expect(codeOf(callOffer({response_type:'commercial_reply',business_action:{type:'accept_promotion',offer_version:2}})))
      .toBe('INVALID_BUSINESS_ACTION');
    expect(codeOf(callOffer({response_type:'commercial_reply',business_action:{...action,other:true}})))
      .toBe('INVALID_BUSINESS_ACTION');
    for (const promotion_code of ['', '   ', '\t', '\n']) {
      expect(codeOf(callOffer({response_type:'commercial_reply',business_action:{...action,promotion_code}})))
        .toBe('INVALID_BUSINESS_ACTION');
    }
  });
  it('accepts the canonical call_confirmation with an accepted_offer request', () => {
    expect(() => parseDecisionV4(v4())).not.toThrow();
  });

  it('accepts a direct_request without course_of_interest', () => {
    const parsed = parseDecisionV4(
      v4({ business_action: { type: 'request_call_now', reason: 'direct_request' } }),
    );
    expect(parsed.business_action).toEqual({ type: 'request_call_now', reason: 'direct_request' });
    expect(parsed.schema_version).toBe(4);
  });

  it('accepts an evidence-backed one-call destination without changing contact identity', () => {
    const callDestination = {
      phone_e164: '+5491125334541',
      source_message_id: '10000000-0000-4000-8000-000000000001',
      source_quote: 'llamame al +54 9 11 2533-4541',
    };
    expect(parseDecisionV4(v4({
      business_action: {
        type: 'request_call_now', reason: 'direct_request', call_destination: callDestination,
      },
    })).business_action).toEqual({
      type: 'request_call_now', reason: 'direct_request', call_destination: callDestination,
    });
  });

  it('rejects a malformed one-call destination', () => {
    expect(codeOf(v4({
      business_action: {
        type: 'request_call_now', reason: 'direct_request',
        call_destination: {
          phone_e164: '1125334541',
          source_message_id: '10000000-0000-4000-8000-000000000001',
          source_quote: 'llamame al 1125334541',
        },
      },
    }))).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects request_call_now outside call_confirmation', () => {
    for (const responseType of ['clarification', 'commercial_reply', 'automation_only']) {
      const value = v4({
        response_type: responseType,
        kind: responseType === 'clarification' ? 'clarify' : 'reply',
      });
      expect(codeOf(value)).not.toBe('PARSED');
    }
  });

  it('rejects call_confirmation without a request_call_now action', () => {
    expect(codeOf(v4({ business_action: null }))).toBe('INVALID_CALL_REQUEST');
    expect(
      codeOf(v4({ business_action: { type: 'mark_hot_lead', score: 0.9 } })),
    ).toBe('INVALID_CALL_REQUEST');
  });

  it('rejects suppress with a call request', () => {
    expect(
      codeOf(v4({ kind: 'suppress', response: null, response_type: null })),
    ).not.toBe('PARSED');
  });

  it('rejects an unknown reason', () => {
    expect(
      codeOf(v4({ business_action: { type: 'request_call_now', reason: 'model_felt_like_it' } })),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects any identity field chosen by the model', () => {
    const forbidden = [
      { phone_e164: '+5491100000000' },
      { contact_id: '18a823e8-27c2-4279-9956-058f45f33cd5' },
      { call_id: '18a823e8-27c2-4279-9956-058f45f33cd5' },
      { provider_call_id: 'retell:abc' },
      { consent_evidence: { source_message_id: 'x' } },
    ];
    for (const extra of forbidden) {
      const action = { type: 'request_call_now', reason: 'direct_request', ...extra };
      expect(codeOf(v4({ business_action: action }))).toBe('INVALID_BUSINESS_ACTION');
    }
  });

  it('rejects identity fields at the decision top level', () => {
    expect(codeOf(v4({ phone_e164: '+5491100000000' }))).toBe('UNKNOWN_DECISION_FIELD');
  });

  it('rejects v3-only business actions in v4', () => {
    expect(
      codeOf(v4({ business_action: { type: 'escalate_to_human', reason: 'x' } })),
    ).toBe('INVALID_BUSINESS_ACTION');
    expect(
      codeOf(v4({ business_action: { type: 'send_pricing_info', sku: 'PY-101' } })),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('still accepts the observational v4 actions with their v3 shapes', () => {
    const parsed = parseDecisionV4(
      v4({
        response_type: 'commercial_reply',
        business_action: { type: 'mark_hot_lead', score: 0.8 },
      }),
    );
    expect(parsed.business_action).toEqual({ type: 'mark_hot_lead', score: 0.8 });
  });
});

describe('parseDecisionV4 — call_offer', () => {
  it('accepts a reply offer that waits for the customer', () => {
    const parsed = parseDecisionV4(callOffer());
    expect(parsed.response_type).toBe('call_offer');
    expect(parsed.business_action).toBeNull();
    expect(parsed.next_state).toBe('waiting_user');
  });

  it('rejects a call_offer with any business action', () => {
    expect(
      codeOf(callOffer({ business_action: { type: 'mark_hot_lead', score: 1 } })),
    ).toBe('INVALID_CALL_OFFER');
  });

  it('rejects a call_offer that does not wait for the customer', () => {
    expect(codeOf(callOffer({ next_state: 'completed' }))).toBe('INVALID_CALL_OFFER');
  });

  it('rejects a call_offer emitted as clarify or suppress', () => {
    expect(codeOf(callOffer({ kind: 'clarify' }))).not.toBe('PARSED');
    expect(codeOf(callOffer({ kind: 'suppress', response: null }))).not.toBe('PARSED');
  });
});

function paymentLinkDecision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return v4({
    response: 'Perfecto, va tu plan de 12 meses.',
    response_type: 'commercial_reply',
    reason_code: 'PAYMENT_PLAN_CHOSEN',
    business_action: {
      type: 'send_payment_link',
      plan_code: 'monthly_12',
      offering_sku: null,
    },
    ...overrides,
  });
}

describe('parseDecisionV4 — send_payment_link', () => {
  it('accepts the isolated temporary Stripe verification action without a plan code', () => {
    const parsed = parseDecisionV4(paymentLinkDecision({
      business_action: {
        type: 'send_test_payment_link',
        offering_sku: 'redes_informaticas',
      },
    }));
    expect(parsed.business_action).toEqual({
      type: 'send_test_payment_link',
      offering_sku: 'redes_informaticas',
    });
  });

  it('accepts the canonical action with a null offering_sku', () => {
    const parsed = parseDecisionV4(paymentLinkDecision());
    expect(parsed.business_action).toEqual({
      type: 'send_payment_link',
      plan_code: 'monthly_12',
      offering_sku: null,
    });
  });

  it('accepts a canonical string offering_sku', () => {
    const parsed = parseDecisionV4(
      paymentLinkDecision({
        business_action: {
          type: 'send_payment_link',
          plan_code: 'monthly_6',
          offering_sku: 'studyx_course',
        },
      }),
    );
    expect(parsed.business_action).toEqual({
      type: 'send_payment_link',
      plan_code: 'monthly_6',
      offering_sku: 'studyx_course',
    });
  });

  it('accepts an authorized promotion code without accepting gift facts', () => {
    const parsed = parseDecisionV4(paymentLinkDecision({
      business_action: {
        type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: 'ingles_1',
        promotion_code: 'ingles_1_mas_ingles_2',
      },
    }));
    expect(parsed.business_action).toMatchObject({ promotion_code: 'ingles_1_mas_ingles_2' });
    expect(codeOf(paymentLinkDecision({
      business_action: {
        type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: 'ingles_1',
        promotion_code: 'ingles_1_mas_ingles_2', bonus_offering_code: 'ingles_2',
      },
    }))).toBe('INVALID_BUSINESS_ACTION');
  });

  it('accepts every one of the three canonical plan codes', () => {
    for (const plan_code of ['monthly_12', 'monthly_6', 'one_time']) {
      expect(
        codeOf(
          paymentLinkDecision({
            business_action: { type: 'send_payment_link', plan_code, offering_sku: null },
          }),
        ),
      ).toBe('PARSED');
    }
  });

  it('rejects an unknown plan_code', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          business_action: { type: 'send_payment_link', plan_code: 'weekly', offering_sku: null },
        }),
      ),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects a missing plan_code', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          business_action: { type: 'send_payment_link', offering_sku: null },
        }),
      ),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects a URL embedded in offering_sku', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          business_action: {
            type: 'send_payment_link',
            plan_code: 'monthly_12',
            offering_sku: 'https://buy.stripe.com/whatever',
          },
        }),
      ),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects an amount-shaped offering_sku', () => {
    for (const sku of ['30.00', 'USD 360', '$30']) {
      expect(
        codeOf(
          paymentLinkDecision({
            business_action: { type: 'send_payment_link', plan_code: 'monthly_12', offering_sku: sku },
          }),
        ),
      ).toBe('INVALID_BUSINESS_ACTION');
    }
  });

  it('rejects a URL smuggled under an unknown field name', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          business_action: {
            type: 'send_payment_link',
            plan_code: 'monthly_12',
            offering_sku: null,
            payment_link: 'https://buy.stripe.com/hidden',
          },
        }),
      ),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects an amount smuggled under an unknown field name', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          business_action: {
            type: 'send_payment_link',
            plan_code: 'monthly_12',
            offering_sku: null,
            amount: '360.00',
          },
        }),
      ),
    ).toBe('INVALID_BUSINESS_ACTION');
  });

  it('rejects send_payment_link paired with suppress', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          kind: 'suppress',
          response: null,
          response_type: null,
        }),
      ),
    ).toBe('SUPPRESS_HAS_SIDE_EFFECT');
  });

  it('coexists with, but is distinct from, request_call_now — the two never mix', () => {
    expect(
      codeOf(
        paymentLinkDecision({
          response_type: 'call_confirmation',
          business_action: {
            type: 'send_payment_link',
            plan_code: 'monthly_12',
            offering_sku: null,
          },
        }),
      ),
    ).toBe('INVALID_CALL_REQUEST');
  });
});

describe('parseDecisionV4 — promotion lifecycle', () => {
  it.each([
    { type: 'schedule_price_objection_checkin', reason: 'price_objection' },
    {
      type: 'request_promotion_review', reason: 'persistent_price_objection',
      bonus_offering_code: 'fotografia_celulares_tiendas_online',
    },
    { type: 'accept_promotion' },
  ])('accepts the bounded $type action', (business_action) => {
    expect(parseDecisionV4(paymentLinkDecision({ business_action })).business_action).toEqual(business_action);
  });

  it('keeps the selected bonus course but rejects operational review details', () => {
    const selected = {
      type: 'request_promotion_review' as const,
      reason: 'persistent_price_objection' as const,
      bonus_offering_code: 'fotografia_celulares_tiendas_online',
    };
    expect(parseDecisionV4(paymentLinkDecision({ business_action: selected })).business_action)
      .toEqual(selected);

    expect(codeOf(paymentLinkDecision({
      business_action: {
        type: 'request_promotion_review', reason: 'persistent_price_objection',
        bonus_offering_code: 'fotografia_celulares_tiendas_online', delay_seconds: 60,
      },
    }))).toBe('INVALID_BUSINESS_ACTION');
  });
});

describe('parseDecisionAnyVersion — compatibility', () => {
  it('dispatches v2, v3 and v4 by schema_version', () => {
    const base = {
      intent: 'social',
      kind: 'reply',
      response: 'Hola',
      response_type: 'social_reply',
      confidence: 1,
      reason_code: 'GREETING',
      memory_candidates: [],
      missing_information: [],
      next_state: 'completed',
    };
    expect(
      parseDecisionAnyVersion({ ...base, schema_version: 2, business_action: null }).schema_version,
    ).toBe(2);
    expect(
      parseDecisionAnyVersion({
        ...base,
        schema_version: 3,
        business_action: null,
        retrieval_used: null,
      }).schema_version,
    ).toBe(3);
    expect(parseDecisionAnyVersion(v4()).schema_version).toBe(4);
  });

  it('keeps call response types out of v3', () => {
    expect(() =>
      parseDecisionAnyVersion({
        ...v4(),
        schema_version: 3,
        business_action: null,
      }),
    ).toThrow(DecisionValidationError);
  });

  it('rejects unknown schema versions', () => {
    expect(codeOf(v4({ schema_version: 5 }))).toBe('SCHEMA_VERSION_UNSUPPORTED');
  });
});
