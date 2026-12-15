/** Offline synthetic replay by default. --live-model --max-model-calls 1..16
 * is an explicit future opt-in and accepts only exact committed synthetic fixtures.
 * DATABASE_URL must target disposable loopback ports 55432-55435; never load .env.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExportFixture } from './lib/conversation-export';
import type { CandidateTurn } from './lib/replay-engine';

function parse(argv: string[]) {
  const o = { label: '', full: false, limit: undefined as number | undefined, conversations: undefined as string[] | undefined,
    reps: 1, fixture: 'tests/fixtures/replay-synthetic-2-conversations.json', liveModel: false, maxModelCalls: undefined as number | undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label') o.label = argv[++i] ?? '';
    else if (arg === '--full') o.full = true;
    else if (arg === '--limit') o.limit = Number(argv[++i]);
    else if (arg === '--conversations') o.conversations = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (arg === '--reps') o.reps = Number(argv[++i]);
    else if (arg === '--fixture') o.fixture = argv[++i] ?? o.fixture;
    else if (arg === '--stub-model') o.liveModel = false;
    else if (arg === '--live-model') o.liveModel = true;
    else if (arg === '--max-model-calls') o.maxModelCalls = Number(argv[++i]);
    else throw new Error(`Argumento desconocido: ${arg}`);
  }
  if (!/^[a-zA-Z0-9][\w.-]*$/u.test(o.label)) throw new Error('--label es obligatorio (letras, numeros, . _ -)');
  if (!Number.isInteger(o.reps) || o.reps < 1) throw new Error('--reps debe ser un entero >= 1');
  if (o.limit !== undefined && (!Number.isInteger(o.limit) || o.limit < 1)) throw new Error('--limit debe ser un entero >= 1');
  return o;
}

async function main() {
  const options = parse(process.argv.slice(2));

  const fixture = JSON.parse(readFileSync(resolve(options.fixture), 'utf8')) as ExportFixture;
  const selected = options.conversations
    ? fixture.conversations.filter(c => options.conversations!.some(prefix => c.id.startsWith(prefix)))
    : fixture.conversations;
  if (selected.some(c => !/^[a-zA-Z0-9_-]+$/u.test(c.id))) throw new Error('REPLAY_INVALID_CONVERSATION_ID');
  if (selected.length === 0) throw new Error('Ninguna conversacion seleccionada');

  const { assertCommittedSyntheticConversationsV1, assertExternalModelPolicyV1 } = await import('./lib/eval-isolation');
  let source: 'synthetic' | 'real_export' | undefined = fixture.source;
  try { assertCommittedSyntheticConversationsV1(fixture.conversations); source = 'synthetic'; } catch { /* unknown remains local-only */ }
  if (options.liveModel) assertExternalModelPolicyV1({ enabled: true, source, maxCalls: options.maxModelCalls });

  const sha = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })();
  const outDir = resolve('.eval/replay', options.label);
  mkdirSync(outDir, { recursive: true });
  const byConversation = new Map<string, CandidateTurn[]>();
  const meta = { model_mode: options.liveModel ? 'live' : 'stub', fixture_source: source ?? 'unknown', max_model_calls: options.maxModelCalls ?? 0, label: options.label, git_sha: sha, mode: options.full ? 'full' : 'prefix', reps: options.reps,
    fixture_generated_at: fixture.generated_at, started_at: new Date().toISOString() };

  const { runReplay } = await import('./lib/replay-engine');
  const { sql } = await import('@/lib/db/orchestrator');
  try {
    await runReplay({
      conversations: selected, mode: options.full ? 'full' : 'prefix', reps: options.reps, limit: options.limit,
      fixtureSource: source, allowLiveModel: options.liveModel, maxModelCalls: options.maxModelCalls,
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
