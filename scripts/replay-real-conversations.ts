/**
 * Replays the real 11-13 Dec conversations against THIS checkout and stores candidate vs original answers.
 *
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55445/studyx_test \
 *   DEEPSEEK_API_KEY=... \
 *   npx tsx scripts/replay-real-conversations.ts --label candidato [--full] [--limit 3] \
 *       [--conversations 18cd4784,61ace457] [--reps 2] [--fixture .eval/fixtures/charlas-11-13dic.json]
 *
 * The cluster must be disposable, raised with `scripts/pg-native-up.sh <port> --seed` (ports 55432-55435,
 * 55445, 55446). Run it from each worktree (baseline and candidate) with the same fixture; see
 * docs/runbooks/simulacion-charlas-reales.md. Output: .eval/replay/<label>/<conversation>.json
 *
 * --stub-model answers every model call with a fixed text. It only checks plumbing; it never calls DeepSeek.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExportFixture } from './lib/conversation-export';
import type { CandidateTurn, DeepseekHandler } from './lib/replay-engine';

function parse(argv: string[]) {
  const o = { label: '', full: false, limit: undefined as number | undefined, conversations: undefined as string[] | undefined,
    reps: 1, fixture: '.eval/fixtures/charlas-11-13dic.json', stubModel: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label') o.label = argv[++i] ?? '';
    else if (arg === '--full') o.full = true;
    else if (arg === '--limit') o.limit = Number(argv[++i]);
    else if (arg === '--conversations') o.conversations = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (arg === '--reps') o.reps = Number(argv[++i]);
    else if (arg === '--fixture') o.fixture = argv[++i] ?? o.fixture;
    else if (arg === '--stub-model') o.stubModel = true;
    else throw new Error(`Argumento desconocido: ${arg}`);
  }
  if (!/^[\w.-]+$/u.test(o.label)) throw new Error('--label es obligatorio (letras, numeros, . _ -)');
  if (!Number.isInteger(o.reps) || o.reps < 1) throw new Error('--reps debe ser un entero >= 1');
  if (o.limit !== undefined && (!Number.isInteger(o.limit) || o.limit < 1)) throw new Error('--limit debe ser un entero >= 1');
  return o;
}

const stubHandler: DeepseekHandler = async () => Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
  schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
  response: { messages: ['[stub] respuesta fija'], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
  profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
}) }] }] });

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.stubModel) process.env.DEEPSEEK_API_KEY ||= 'stub';
  const fixture = JSON.parse(readFileSync(resolve(options.fixture), 'utf8')) as ExportFixture;
  const selected = options.conversations
    ? fixture.conversations.filter(c => options.conversations!.some(prefix => c.id.startsWith(prefix)))
    : fixture.conversations;
  if (selected.length === 0) throw new Error('Ninguna conversacion seleccionada');

  const sha = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })();
  const outDir = resolve('.eval/replay', options.label);
  mkdirSync(outDir, { recursive: true });
  const byConversation = new Map<string, CandidateTurn[]>();
  const meta = { label: options.label, git_sha: sha, mode: options.full ? 'full' : 'prefix', reps: options.reps,
    fixture_generated_at: fixture.generated_at, started_at: new Date().toISOString() };

  const { runReplay } = await import('./lib/replay-engine');
  const { sql } = await import('@/lib/db/orchestrator');
  try {
    await runReplay({
      conversations: selected, mode: options.full ? 'full' : 'prefix', reps: options.reps, limit: options.limit,
      deepseekHandler: options.stubModel ? stubHandler : undefined,
      onTurn: (turn) => {
        const list = byConversation.get(turn.conversation) ?? [];
        list.push(turn);
        byConversation.set(turn.conversation, list);
        writeFileSync(resolve(outDir, `${turn.conversation}.json`), `${JSON.stringify({ ...meta, conversation: turn.conversation, turns: list }, null, 2)}\n`);
        console.info(`[${options.label}] ${turn.conversation} turno ${turn.turn} rep ${turn.rep}: ${turn.candidate.error ?? 'ok'}`);
      },
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
  console.info(`Listo: ${byConversation.size} conversaciones en ${outDir}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'replay failed');
  process.exit(1);
});
