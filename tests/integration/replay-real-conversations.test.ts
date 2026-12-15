import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { runReplay, splitIntoTurns, type DeepseekHandler } from '../../scripts/lib/replay-engine';
import type { ExportFixture } from '../../scripts/lib/conversation-export';
import { inspectLocalTestDatabaseUrl } from '../helpers/db';

// Replay end to end with the model intercepted (fixed answer). No call leaves the machine.
const run = inspectLocalTestDatabaseUrl(process.env.TEST_DATABASE_URL).allowed ? describe : describe.skip;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/replay-synthetic-2-conversations.json', import.meta.url), 'utf8')) as ExportFixture;
const FIXED = 'Respuesta fija del modelo interceptado.';

function modelStub(instructions: string[]): DeepseekHandler {
  return async (_request, init) => {
    instructions.push(JSON.parse(String(init?.body)).instructions);
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
      schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
      response: { messages: [FIXED], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
      profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
    }) }] }] });
  };
}

describe('splitIntoTurns', () => {
  it('groups consecutive inbound messages and pairs them with the outbound run that answered', () => {
    const [a] = fixture.conversations;
    const turns = splitIntoTurns(a.messages);
    expect(turns).toHaveLength(2);
    expect(turns[1].historyBefore).toHaveLength(2);
    expect(turns[1].originalResponse.map(m => m.text)).toEqual(['Son 14 clases.']);
  });
});

run('replay-real-conversations engine', () => {
  afterAll(async () => { vi.unstubAllEnvs(); await sql.end(); });

  it('prefix mode: seeds the ORIGINAL history, captures the candidate reply and blocks any other host', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    const instructions: string[] = [];
    const results = await runReplay({ conversations: fixture.conversations, mode: 'prefix', reps: 1, deepseekHandler: modelStub(instructions) });
    expect(results).toHaveLength(3);
    for (const turn of results) {
      expect(turn.candidate.error).toBeNull();
      expect(turn.candidate.text).toContain(FIXED);
    }
    const second = results.find(r => r.conversation === 'aaaa0001' && r.turn === 2)!;
    expect(second.original_response).toEqual(['Son 14 clases.']);
    // The model saw the real history of turn 1 (original Emma answer) plus the new inbound.
    expect(instructions.some(text => text.includes('la asistente virtual de Studyx') && text.includes('cuantas clases son?'))).toBe(true);
    // Turn 1 of conversation B must not see conversation A.
    const forB = results.find(r => r.conversation === 'bbbb0002')!;
    expect(forB.inbound).toEqual(['Buenas, vi el plan de 25 dolares']);

  }, 180_000);

  it('defaults to the offline fixed model without a provider key or external fetch', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    const native = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('NETWORK_MUST_NOT_RUN'));
    try {
      const results = await runReplay({ conversations: [fixture.conversations[1]], mode: 'prefix', reps: 1 });
      expect(results[0].candidate.error).toBeNull();
      expect(results[0].candidate.text).toContain('[stub] respuesta fija');
      expect(native).not.toHaveBeenCalled();
    } finally { native.mockRestore(); }
  }, 120_000);

  it('refuses a non-DeepSeek host while the guard is installed', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    let leaked: string | null = null;
    const handler: DeepseekHandler = async () => {
      try { await fetch('https://example.com/exfil'); leaked = 'reached'; } catch (error) { leaked = String(error); }
      return Response.json({ output: [] });
    };
    await runReplay({ conversations: [fixture.conversations[1]], mode: 'prefix', reps: 1, deepseekHandler: handler }).catch(() => undefined);
    expect(leaked).toContain('REPLAY_FORBIDDEN_EXTERNAL_TRANSPORT:example.com');
  }, 120_000);

  it('full mode: feeds the whole conversation as one chat', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    const instructions: string[] = [];
    const results = await runReplay({ conversations: [fixture.conversations[0]], mode: 'full', reps: 1, deepseekHandler: modelStub(instructions) });
    expect(results.map(r => r.turn)).toEqual([1, 2]);
    // In full mode the second turn's history holds the candidate's own first answer, not the original one.
    expect(instructions[instructions.length - 1]).toContain(FIXED);
    expect(instructions[instructions.length - 1]).not.toContain('Te cuento del curso');
  }, 120_000);
});
