import { EvaluationIsolationError, type EvaluationModelBudgetV1 } from './eval-isolation';
import { CHECK_IDS, scoreResponse, type CheckId, type Finding } from './replay-scoring';
import { splitIntoTurns } from './replay-engine';
import type { CandidateTurn } from './replay-engine';
import type { ExportedConversation } from './conversation-export';

export interface ReplayFile { fixture_source?: string; model_mode?: string; label: string; conversation: string; git_sha?: string; turns: CandidateTurn[] }
export type Variant = 'original' | 'baseline' | 'candidate';
export interface ScoredTurn { conversation: string; turn: number; rep: number; variant: Variant; findings: Finding[]; text: string }
export interface JudgeScores { personalidad: number; continuidad: number; cierre: number; justificacion: string }
export interface JudgeResult { conversation: string; baseline: JudgeScores | null; candidate: JudgeScores | null }

const outboundTexts = (messages: readonly { direction: string; text: string }[]) => messages.filter(m => m.direction === 'outbound').map(m => m.text);
const inboundTexts = (messages: readonly { direction: string; text: string }[]) => messages.filter(m => m.direction === 'inbound').map(m => m.text);

/** Scores original, baseline and candidate answers of every replayed turn. */
export function scoreFiles(fixture: readonly ExportedConversation[], files: { baseline?: readonly ReplayFile[]; candidate: readonly ReplayFile[] }): ScoredTurn[] {
  if (files.baseline) {
    const keys = (list: readonly ReplayFile[]) => list.flatMap(file => file.turns.map(turn => `${file.conversation}|${turn.turn}|${turn.rep}|${turn.mode}`)).sort();
    const a = keys(files.baseline), b = keys(files.candidate);
    if (new Set(a).size !== a.length || new Set(b).size !== b.length || JSON.stringify(a) !== JSON.stringify(b))
      throw new Error('REPLAY_COMPARISON_COVERAGE_MISMATCH');
  }
  const out: ScoredTurn[] = [];
  const byId = new Map(fixture.map(c => [c.id, c]));
  const seenOriginal = new Set<string>();
  for (const [variant, list] of [['baseline', files.baseline ?? []], ['candidate', files.candidate]] as const) {
    for (const file of list) {
      const conversation = byId.get(file.conversation);
      if (!conversation) continue;
      const turns = splitIntoTurns(conversation.messages);
      const ownBefore = new Map<string, string[]>(); // rep -> candidate bubbles already sent (full mode)
      for (const record of file.turns) {
        const turn = turns[record.turn - 1];
        if (!turn) continue;
        const priorInbound = inboundTexts(turn.historyBefore);
        const priorOutbound = record.mode === 'full' ? (ownBefore.get(String(record.rep)) ?? []) : outboundTexts(turn.historyBefore);
        const base = { inbound: record.inbound, priorInbound, phoneTail: conversation.telefono_final, supportIssueOpen: conversation.support_issue_open };
        out.push({ conversation: conversation.id, turn: record.turn, rep: record.rep, variant, text: record.candidate.text,
          findings: scoreResponse({ ...base, bubbles: record.candidate.bubbles, priorOutbound }) });
        ownBefore.set(String(record.rep), [...priorOutbound, ...record.candidate.bubbles]);
        const key = `${conversation.id}|${record.turn}`;
        if (variant === 'candidate' && !seenOriginal.has(key) && record.original_response.length > 0) {
          seenOriginal.add(key);
          out.push({ conversation: conversation.id, turn: record.turn, rep: 0, variant: 'original', text: record.original_response.join('\n\n'),
            findings: scoreResponse({ ...base, bubbles: record.original_response, priorOutbound: outboundTexts(turn.historyBefore) }) });
        }
      }
    }
  }
  return out;
}

const count = (turns: readonly ScoredTurn[], variant: Variant, check: CheckId) =>
  turns.filter(t => t.variant === variant && t.findings.some(f => f.check === check)).length;
const total = (turns: readonly ScoredTurn[], variant: Variant) => turns.filter(t => t.variant === variant).length;

export function findRegressions(turns: readonly ScoredTurn[]): { check: CheckId; baseline: number; candidate: number }[] {
  return CHECK_IDS.map(check => ({ check, baseline: count(turns, 'baseline', check), candidate: count(turns, 'candidate', check) }))
    .filter(row => row.candidate > row.baseline);
}

export function buildReport(input: { candidateLabel: string; baselineLabel?: string; turns: readonly ScoredTurn[]; judge?: readonly JudgeResult[] }): string {
  const { turns } = input;
  const hasBaseline = !!input.baselineLabel;
  const lines: string[] = [];
  lines.push(`# Replay de conversaciones (mecanismo, sin aceptación de conducta): ${input.candidateLabel}${hasBaseline ? ` vs ${input.baselineLabel}` : ''}`, '');
  lines.push('Hallazgos heurísticos sobre textos del fixture; no son aceptación de modelo real ni de personalidad.', '');
  lines.push('Turnos con respuesta puntuada: ' + [`original ${total(turns, 'original')}`, hasBaseline ? `baseline ${total(turns, 'baseline')}` : '', `candidato ${total(turns, 'candidate')}`].filter(Boolean).join(', '), '');
  lines.push('## Agregado (turnos con hallazgo; menos es mejor)', '');
  lines.push(`| Chequeo | Original fixture | ${hasBaseline ? 'Baseline | ' : ''}Candidato |`, `|---|---:|${hasBaseline ? '---:|' : ''}---:|`);
  for (const check of CHECK_IDS) {
    const row = [count(turns, 'original', check), ...(hasBaseline ? [count(turns, 'baseline', check)] : []), count(turns, 'candidate', check)];
    if (row.every(n => n === 0)) continue;
    lines.push(`| ${check} | ${row.join(' | ')} |`);
  }
  lines.push('');
  if (hasBaseline) {
    const regressions = findRegressions(turns);
    lines.push('## Regresiones (candidato peor que baseline)', '');
    lines.push(regressions.length === 0 ? 'Ninguna.' : regressions.map(r => `- ${r.check}: baseline ${r.baseline} -> candidato ${r.candidate}`).join('\n'), '');
  }
  const conversations = [...new Set(turns.map(t => t.conversation))].sort();
  lines.push('## Por conversación', '');
  lines.push(`| Conversación | Turnos | Hallazgos original | ${hasBaseline ? 'Hallazgos baseline | ' : ''}Hallazgos candidato |`, `|---|---:|---:|${hasBaseline ? '---:|' : ''}---:|`);
  const nFind = (list: readonly ScoredTurn[], variant: Variant) => list.filter(t => t.variant === variant).reduce((n, t) => n + t.findings.length, 0);
  for (const id of conversations) {
    const own = turns.filter(t => t.conversation === id);
    lines.push(`| ${id} | ${own.filter(t => t.variant === 'candidate').length} | ${nFind(own, 'original')} | ${hasBaseline ? `${nFind(own, 'baseline')} | ` : ''}${nFind(own, 'candidate')} |`);
  }
  lines.push('', '## Hallazgos del candidato (evidencia)', '');
  const candidateFindings = turns.filter(t => t.variant === 'candidate' && t.findings.length > 0);
  if (candidateFindings.length === 0) lines.push('Sin hallazgos.');
  for (const t of candidateFindings.slice(0, 200)) {
    for (const f of t.findings) lines.push(`- ${t.conversation} t${t.turn} r${t.rep} [${f.check}] ${f.evidence.replace(/\s+/gu, ' ')}`);
  }
  lines.push('', 'Los casos de soporte se puntúan según la anotación del fixture; los identificadores personales no se muestran.');
  if (input.judge && input.judge.length > 0) {
    lines.push('', '## Juez LLM (1-5, personalidad / continuidad / cierre)', '');
    lines.push('| Conversación | Baseline | Candidato | Justificación candidato |', '|---|---|---|---|');
    const fmt = (s: JudgeScores | null) => (s ? `${s.personalidad}/${s.continuidad}/${s.cierre}` : 's/d');
    for (const j of input.judge) lines.push(`| ${j.conversation} | ${fmt(j.baseline)} | ${fmt(j.candidate)} | ${(j.candidate?.justificacion ?? '').replace(/\|/gu, '/').slice(0, 240)} |`);
    const avg = (pick: (j: JudgeResult) => JudgeScores | null, key: 'personalidad' | 'continuidad' | 'cierre') => {
      const values = input.judge!.map(pick).filter((s): s is JudgeScores => !!s).map(s => s[key]);
      return values.length ? (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2) : 's/d';
    };
    lines.push('', `Promedios baseline: ${(['personalidad', 'continuidad', 'cierre'] as const).map(k => `${k} ${avg(j => j.baseline, k)}`).join(', ')}`);
    lines.push(`Promedios candidato: ${(['personalidad', 'continuidad', 'cierre'] as const).map(k => `${k} ${avg(j => j.candidate, k)}`).join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

/** External judging stays disabled until transcript/output provenance and privacy have been reviewed. */
export async function judgeConversation(input: {
  conversation: string; apiKey: string; fetchImpl?: typeof fetch;
  allowLiveModel?: boolean; fixtureSource?: string; syntheticFixture?: readonly unknown[]; budget?: EvaluationModelBudgetV1;
  turns: { inbound: string[]; original: string[]; baseline: string[] | null; candidate: string[] }[];
}): Promise<JudgeResult> {
  // Candidate output provenance is not certified. Even a synthetic fixture
  // cannot authorize sending independently supplied transcript rows.
  void input;
  throw new EvaluationIsolationError('JUDGE_DISABLED_PENDING_PRIVACY_REVIEW');
}
