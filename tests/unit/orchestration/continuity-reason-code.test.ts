import { describe, expect, it } from 'vitest';
import { continuityReasonCodeV1, factWordingRejectedOnlyV1 } from '@/features/orchestration/application/run-agent-a-turn';

// Production 11/12: three validation failures were persisted as MODEL_UNAVAILABLE and the real cause only survived in
// turn diagnostics. The reason code now names the cause; MODEL_UNAVAILABLE stays for a genuine provider outage.
describe('continuity reason code', () => {
  it.each([
    [['PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:price'], 'AGENT_A_VALIDATION_EXHAUSTED'],
    [['PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:send_payment_link'], 'AGENT_A_VALIDATION_EXHAUSTED'],
    [['DECISION_REJECTED'], 'AGENT_A_VALIDATION_EXHAUSTED'],
    [[], 'AGENT_A_VALIDATION_EXHAUSTED'],
    [['BRAIN_DEEPSEEK_TIMEOUT'], 'MODEL_UNAVAILABLE'],
    [['PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:price', 'BRAIN_DEEPSEEK_HTTP_503'], 'MODEL_UNAVAILABLE'],
    [['BRAIN_DEEPSEEK_NETWORK_ERROR'], 'MODEL_UNAVAILABLE'],
    [['GEMINI_API_KEY_MISSING'], 'AGENT_A_CONFIGURATION_MISSING'],
    [['GROQ_API_KEY_MISSING'], 'AGENT_A_CONFIGURATION_MISSING'],
    [['DECISION_EXIT_NOT_REACHED'], 'AGENT_A_CONFIGURATION_MISSING'],
  ] as const)('%j -> %s', (codes, expected) => {
    expect(continuityReasonCodeV1(codes)).toBe(expected);
  });

  it('allows an authorized backend answer only when every rejection is about fact wording', () => {
    expect(factWordingRejectedOnlyV1(['PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:price'])).toBe(true);
    expect(factWordingRejectedOnlyV1([])).toBe(false);
    expect(factWordingRejectedOnlyV1([
      'PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:price',
      'PLANNERLESS_PROPOSAL_REJECTED:ACTION_NOT_AUTHORIZED:send_payment_link'])).toBe(false);
    expect(factWordingRejectedOnlyV1(['DECISION_REJECTED'])).toBe(false);
    // Other fact mismatches (logistics, bonus, prerequisites...) keep the technical continuity fallback.
    expect(factWordingRejectedOnlyV1(['PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:course_logistics'])).toBe(false);
    expect(factWordingRejectedOnlyV1(['PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:prerequisites',
      'PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:candidate_course_detail'])).toBe(false);
    expect(factWordingRejectedOnlyV1([
      'PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:candidate_course_detail',
      'PLANNERLESS_PROPOSAL_REJECTED:FACT_VALUE_MISMATCH:price'])).toBe(true);
  });
});
