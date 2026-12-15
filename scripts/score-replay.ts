/**
 * Scores replay outputs with deterministic checks and writes a comparative markdown report.
 *
 *   npx tsx scripts/score-replay.ts --fixture .eval/fixtures/charlas-11-13dic.json \
 *       --candidate candidato [--baseline baseline] [--judge] [--out .eval/replay/reporte.md] [--fail-on-regression]
 *
 * External judging is disabled pending privacy review; scoring is entirely local.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExportFixture } from './lib/conversation-export';
import { buildReport, findRegressions, scoreFiles, type ReplayFile } from './lib/replay-report';

function loadLabel(label: string): ReplayFile[] {
  if (!/^[a-zA-Z0-9][\w.-]*$/u.test(label)) throw new Error('SCORE_INVALID_LABEL');
  const dir = resolve('.eval/replay', label);
  if (!existsSync(dir)) throw new Error(`No existe ${dir}`);
  return readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    const raw = JSON.parse(readFileSync(resolve(dir, f), 'utf8')) as ReplayFile;
    return { ...raw, label };
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--judge')) throw new Error('JUDGE_DISABLED_PENDING_PRIVACY_REVIEW');
  const get = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const candidateLabel = get('--candidate');
  if (!candidateLabel) throw new Error('--candidate es obligatorio');
  const baselineLabel = get('--baseline');
  const fixture = JSON.parse(readFileSync(resolve(get('--fixture') ?? '.eval/fixtures/charlas-11-13dic.json'), 'utf8')) as ExportFixture;
  const candidate = loadLabel(candidateLabel);
  const baseline = baselineLabel ? loadLabel(baselineLabel) : undefined;
  const turns = scoreFiles(fixture.conversations, { baseline, candidate });

  const report = buildReport({ candidateLabel, baselineLabel, turns });
  const out = resolve(get('--out') ?? `.eval/replay/reporte-${candidateLabel}${baselineLabel ? `-vs-${baselineLabel}` : ''}.md`);
  if (!out.startsWith(`${resolve('.eval')}/`)) throw new Error('SCORE_OUTPUT_MUST_STAY_IN_EVAL');
  writeFileSync(out, report);
  console.info(`Reporte: ${out}`);
  if (args.includes('--fail-on-regression') && findRegressions(turns).length > 0) process.exit(2);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'score failed');
  process.exit(1);
});
