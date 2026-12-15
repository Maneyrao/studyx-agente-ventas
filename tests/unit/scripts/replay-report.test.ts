import fixture from '../../fixtures/replay-synthetic-2-conversations.json';
import { EvaluationModelBudgetV1 } from '../../../scripts/lib/eval-isolation';
import { describe, expect, it } from 'vitest';
import { buildReport, findRegressions, judgeConversation, scoreFiles, type ReplayFile } from '../../../scripts/lib/replay-report';
import type { ExportedConversation } from '../../../scripts/lib/conversation-export';
import type { CandidateTurn } from '../../../scripts/lib/replay-engine';

const at = (n: number) => new Date(Date.UTC(2026, 11, 11, 15, n)).toISOString();
const conversation: ExportedConversation = { id: 'abcd1234', telefono_final: '9439', day: '2026-12-11', messages: [
  { direction: 'inbound', text: 'No puedo entrar al campus', created_at: at(0), message_type: 'text' },
  { direction: 'outbound', text: 'Escribí a asistencia al +18662177282.', created_at: at(1), message_type: 'text' },
  { direction: 'inbound', text: 'ok gracias', created_at: at(2), message_type: 'text' },
  { direction: 'outbound', text: 'Quedo atenta.', created_at: at(3), message_type: 'text' },
] };
const turn = (n: number, inbound: string[], bubbles: string[]): CandidateTurn => ({ conversation: 'abcd1234', turn: n, mode: 'prefix', rep: 1,
  inbound, original_response: ['x'], candidate: { bubbles, text: bubbles.join('\n\n'), sends: ['text'], decision: null, error: null } });
const file = (label: string, turns: CandidateTurn[]): ReplayFile => ({ label, conversation: 'abcd1234', turns });

describe('replay report', () => {
  it('detects a regression of the candidate over the baseline and renders it', () => {
    const baseline = file('base', [turn(1, ['No puedo entrar al campus'], ['Escribí a asistencia.']), turn(2, ['ok gracias'], ['Quedo atenta.'])]);
    const candidate = file('cand', [turn(1, ['No puedo entrar al campus'], ['Escribí a asistencia.']),
      turn(2, ['ok gracias'], ['Te cuento el plan de 12 cuotas en https://buy.stripe.com/x. Te van a contactar en 24 horas.'])]);
    const turns = scoreFiles([conversation], { baseline: [baseline], candidate: [candidate] });
    const regressions = findRegressions(turns).map(r => r.check);
    expect(regressions).toEqual(expect.arrayContaining(['sells_to_open_issue_student', 'promises_contact_or_deadline', 'link_without_written_email']));
    const report = buildReport({ candidateLabel: 'cand', baselineLabel: 'base', turns });
    expect(report).toContain('## Regresiones');
    expect(report).toContain('sells_to_open_issue_student: baseline 0 -> candidato 1');
    expect(report).toContain('abcd1234');
  });

  it('rejects an incomplete comparison rather than reporting fewer findings as an improvement', () => {
    expect(() => scoreFiles([conversation], { baseline: [file('base', [turn(1, ['x'], ['x'])])], candidate: [] }))
      .toThrow('REPLAY_COMPARISON_COVERAGE_MISMATCH');
  });
  it('never sends independently supplied private rows, even with a certified synthetic fixture', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return Response.json({}); };
    for (const fixtureSource of ['synthetic', 'real_export', undefined]) {
      await expect(judgeConversation({ conversation: 'aaaa0001', apiKey: 'unused',
        turns: [{ inbound: ['PRIVATE_PERSON_MARKER'], original: [], baseline: null, candidate: [] }], fetchImpl,
        allowLiveModel: true, fixtureSource, syntheticFixture: fixture.conversations, budget: new EvaluationModelBudgetV1(1) }))
        .rejects.toThrow('JUDGE_DISABLED_PENDING_PRIVACY_REVIEW');
    }
    expect(calls).toBe(0);
  });
});
