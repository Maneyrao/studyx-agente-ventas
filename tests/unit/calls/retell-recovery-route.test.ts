import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/cron/retell-recovery/route';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('requires cron authorization before touching Retell or the database', async () => {
  vi.stubEnv('CRON_SECRET', 'test');
  expect((await GET(new Request('https://example.invalid'))).status).toBe(401);
});

it('stays disabled without a Retell credential', async () => {
  vi.stubEnv('CRON_SECRET', 'test');
  vi.stubEnv('RETELL_API_KEY', '');
  vi.stubEnv('RETELL_RECOVERY_API_KEY', '');
  const get = vi.fn();
  vi.stubGlobal('fetch',get);
  const response = await GET(new Request('https://example.invalid',{headers:{authorization:'Bearer test'}}));
  expect(await response.json()).toEqual({enabled:false});
  expect(get).not.toHaveBeenCalled();
});
