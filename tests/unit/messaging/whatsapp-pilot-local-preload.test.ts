import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const preload = path.resolve('scripts/lib/whatsapp-pilot-local-preload.cjs');
describe('pilot local simulator network boundary', () => {
  it('refuses a nonlocal socket before DNS or a provider connection', () => {
    const result = spawnSync(process.execPath, ['--require', preload, '-e',
      "require('node:net').connect({host:'provider.invalid',port:443})"], { env: { NODE_ENV: 'test' }, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('PILOT_EXTERNAL_SOCKET_BLOCKED');
  });
  it('refuses an unexpected fetch even when synthetic transports are enabled', () => {
    const result = spawnSync(process.execPath, ['--require', preload, '-e',
      "fetch('https://provider.invalid').catch(e=>{console.error(e.message);process.exitCode=1})"], {
      env: { NODE_ENV: 'test', STUDYX_PILOT_SIMULATOR: 'synthetic-only', STUDYX_PILOT_SIMULATOR_LOG: '/dev/null' }, encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('PILOT_UNEXPECTED_EXTERNAL_TRANSPORT');
  });
});
