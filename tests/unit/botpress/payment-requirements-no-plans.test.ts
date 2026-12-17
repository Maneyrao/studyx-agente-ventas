import { describe, expect, it } from 'vitest';
import { paymentRequirementsQuestionDecision, validationExhaustedNotice } from '../../../botpress-agent/src/utils/decision-policy';

const claim = (options: { plans: string[]; paymentOptions: unknown[] | undefined }) => ({
  policy: { allowed_response_types: ['commercial_reply'] },
  contact_intake_missing: [], context: { batch_messages: [{ content: 'y cuanto sale' }] },
  business_context: options.paymentOptions === undefined ? null : { workspace: { payment_options: options.paymentOptions } },
  conversation_state_v1: { selected_offering_code: 'ingles_1', selected_payment_plan: null },
  sales_context: { offering_code: 'ingles_1', selected_payment_plan: null },
  action_requirements: [{ action: 'send_payment_link', ready: false, missing: ['payment_plan'],
    options: { course_selection_kind: 'levels', course_selection: [], payment_plan: options.plans } }],
}) as never;

describe('plan question when the workspace has no payment options', () => {
  it('still asks the plan when the plans exist', () => {
    const decision = paymentRequirementsQuestionDecision(claim({ plans: ['monthly_12', 'monthly_6', 'one_time'], paymentOptions: [{}] }));
    expect(decision?.reason_code).toBe('PAYMENT_PLAN_REQUIRED');
  });

  it('does not ask the customer to choose among plans nobody can show', () => {
    expect(paymentRequirementsQuestionDecision(claim({ plans: [], paymentOptions: [] }))).toBeNull();
  });

  it('the exhaustion notice does not ask to pick a plan either', () => {
    const claimed = claim({ plans: [], paymentOptions: [] });
    const decision = validationExhaustedNotice('commercial_reply', {
      claimed, failure_codes: ['PLAN_NOT_SELECTED:payment_plan'],
    });
    expect(decision.reason_code).not.toBe('PAYMENT_PLAN_REQUIRED');
  });

  it('keeps the exhaustion plan question when the business context is unknown (legacy claim)', () => {
    const decision = validationExhaustedNotice('commercial_reply', {
      claimed: claim({ plans: ['one_time'], paymentOptions: undefined }), failure_codes: ['PLAN_NOT_SELECTED:payment_plan'],
    });
    expect(decision.reason_code).toBe('PAYMENT_PLAN_REQUIRED');
  });
});
