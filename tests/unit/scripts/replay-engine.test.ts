import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvaluationModelBudgetV1 } from '../../../scripts/lib/eval-isolation';
import { installReplayFetchGuardV1, runReplay } from '../../../scripts/lib/replay-engine';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('offline and bounded replay transports', () => {
  it('never forwards implicitly and permits only exact HTTPS responses with a live budget', async () => {
    const real = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', real);
    const restore = installReplayFetchGuardV1({ sends: [], deepseekCalls: 0 }, undefined, new EvaluationModelBudgetV1(1));
    try {
      for (const target of ['http://api.deepseek.com/responses', 'https://api.deepseek.com:8443/responses',
        'https://api.deepseek.com/other', 'https://api.deepseek.com/responses?token=secret', 'https://example.com/exfil'])
        await expect(fetch(target)).rejects.toThrow('REPLAY_FORBIDDEN_EXTERNAL_TRANSPORT');
      await fetch('https://api.deepseek.com/responses');
      await expect(fetch('https://api.deepseek.com/responses')).rejects.toThrow('REPLAY_MODEL_BUDGET_EXHAUSTED');
      expect(real).toHaveBeenCalledTimes(1);
    } finally { restore(); }
    const offline = installReplayFetchGuardV1({ sends: [], deepseekCalls: 0 }, undefined);
    try { await expect(fetch('https://api.deepseek.com/responses')).rejects.toThrow('REPLAY_EXTERNAL_MODEL_DISABLED'); }
    finally { offline(); }
    expect(real).toHaveBeenCalledTimes(1);
  });
  it('blocks real, unknown and falsely labelled synthetic fixtures before database or model use', async () => {
    const real = vi.fn(); vi.stubGlobal('fetch', real);
    for (const fixtureSource of ['real_export', undefined] as const)
      await expect(runReplay({ conversations: [], mode: 'prefix', reps: 1, allowLiveModel: true, fixtureSource, maxModelCalls: 1 }))
        .rejects.toThrow('REPLAY_PRIVACY_REVIEW_REQUIRED');
    await expect(runReplay({ conversations: [], mode: 'prefix', reps: 1, allowLiveModel: true, fixtureSource: 'synthetic', maxModelCalls: 1 }))
      .rejects.toThrow('REPLAY_FIXTURE_NOT_COMMITTED_SYNTHETIC');
    expect(real).not.toHaveBeenCalled();
  });
  it('restores process environment when an inherited remote database is rejected', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://redacted@remote.invalid:55435/studyx');
    vi.stubEnv('DEEPSEEK_API_KEY', 'preexisting-value');
    await expect(runReplay({ conversations: [], mode: 'prefix', reps: 1 })).rejects.toThrow('EVAL_ISOLATION');
    expect(process.env.DEEPSEEK_API_KEY).toBe('preexisting-value');
  });
});
