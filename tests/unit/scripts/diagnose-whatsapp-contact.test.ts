import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
const script = path.resolve('scripts/diagnose-whatsapp-contact.mts');
const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, ['--import', 'tsx', script, ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, timeout: 15_000 });
describe('diagnose-whatsapp-contact', () => {
  it('never falls back to DATABASE_URL', () => {
    const result = run(['--phone', '15555550123'], { DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/never' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('DIAGNOSE_DATABASE_URL_REQUIRED');
  });
  it('requires a full phone and rejects write-style arguments', () => {
    const env = { DIAGNOSE_DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/never' };
    expect(run([], env).stderr).toContain('DIAGNOSTIC_PHONE_REQUIRED');
    expect(run(['--phone', '15555550123', '--apply', 'true'], env).stderr).toContain('DIAGNOSTIC_READ_ONLY_ARGUMENTS_REQUIRED');
  });
});
