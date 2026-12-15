/**
 * Scores replay outputs with deterministic checks and writes a comparative markdown report.
 *
 *   npx tsx scripts/score-replay.ts --fixture .eval/fixtures/charlas-11-13dic.json \
 *       --candidate candidato [--baseline baseline] [--judge] [--out .eval/replay/reporte.md] [--fail-on-regression]
 *
 * --judge calls DeepSeek (DEEPSEEK_API_KEY) once per conversation with the compact transcript. Without it no call is made.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExportFixture } from './lib/conversation-export';
import { buildReport, findRegressions, judgeConversation, scoreFiles, type JudgeResult, type ReplayFile } from './lib/replay-report';

function loadLabel(label: string): ReplayFile[] {
  const dir = resolve('.eval/replay', label);
  if (!existsSync(dir)) throw new Error(`No existe ${dir}`);
  return readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    const raw = JSON.parse(readFileSync(resolve(dir, f), 'utf8')) as ReplayFile;
    return { ...raw, label };
  });
}

async function main() {
  const args = process.argv.slice(2);
  const get = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const candidateLabel = get('--candidate');
  if (!candidateLabel) throw new Error('--candidate es obligatorio');
  const baselineLabel = get('--baseline');
  const fixture = JSON.parse(readFileSync(resolve(get('--fixture') ?? '.eval/fixtures/charlas-11-13dic.json'), 'utf8')) as ExportFixture;
  const candidate = loadLabel(candidateLabel);
  const baseline = baselineLabel ? loadLabel(baselineLabel) : undefined;
  const turns = scoreFiles(fixture.conversations, { baseline, candidate });

  let judge: JudgeResult[] | undefined;
  if (args.includes('--judge')) {
    const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) throw new Error('--judge requiere DEEPSEEK_API_KEY');
    judge = [];
    for (const file of candidate) {
      const base = baseline?.find(b => b.conversation === file.conversation);
      const rows = file.turns.filter(t => t.rep === 1).map(t => ({
        inbound: t.inbound, original: t.original_response,
        baseline: base?.turns.find(b => b.turn === t.turn && b.rep === 1)?.candidate.bubbles ?? null, candidate: t.candidate.bubbles,
      }));
      judge.push(await judgeConversation({ conversation: file.conversation, apiKey, turns: rows }));
    }
  }

  const report = buildReport({ candidateLabel, baselineLabel, turns, judge });
  const out = resolve(get('--out') ?? `.eval/replay/reporte-${candidateLabel}${baselineLabel ? `-vs-${baselineLabel}` : ''}.md`);
  writeFileSync(out, report);
  console.info(`Reporte: ${out}`);
  if (args.includes('--fail-on-regression') && findRegressions(turns).length > 0) process.exit(2);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'score failed');
  process.exit(1);
});
