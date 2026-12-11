import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:net';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { inspectLocalTestDatabaseUrl } from '../helpers/db';
import { seedTerminalCall } from '../helpers/post-call-http-seed';

const run = process.env.POST_CALL_HTTP_DATABASE_URL ? describe : describe.skip;
const secret = 'synthetic-post-call-http-secret';
const apiKey = 'synthetic-post-call-http-retell';
let server: ChildProcess | undefined;
let base: string;
let output = '';
const eventTimes = new Map<string, number>();
const measurements: Array<Record<string, unknown>> = [];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, timeout = 15_000) {
  const start = Date.now();
  while (!await check()) {
    if (Date.now() - start > timeout) throw new Error('HTTP_FIXTURE_CONDITION_TIMEOUT');
    await delay(25);
  }
}
async function count(callId: string, table = 'outbound_deliveries') {
  if (table === 'channel_events') {
    const [row] = await sql`SELECT count(*)::int n FROM channel_events WHERE external_event_id = ${'system:call_result:' + callId}`;
    return row.n as number;
  }
  const [row] = await sql`SELECT count(*)::int n FROM outbound_deliveries WHERE idempotency_key = ${'post-call:' + callId} AND state IN ('submitted', 'delivered')`;
  return row.n as number;
}
async function fixture() {
  const call = await seedTerminalCall({ status: 'in_progress', provider: 'retell', analysis_status: 'pending', ageMinutes: 0 });
  await sql`UPDATE call_sessions SET completed_at = NULL WHERE id = ${call.callId}::uuid`;
  return call;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function event(call: Fixture, kind: 'call_ended' | 'call_analyzed', transport: 'xendra' | 'direct', result = 'buzon_de_voz') {
  const endTimestamp = eventTimes.get(call.callId) ?? Date.now();
  eventTimes.set(call.callId, endTimestamp);
  const raw = JSON.stringify({ event: kind, call: {
    end_timestamp: endTimestamp,
    call_id: call.providerCallId, metadata: { internal_call_id: call.callId },
    ...(kind === 'call_ended' ? { disconnection_reason: 'user_hangup' }
      : { call_analysis: { custom_analysis_data: { resultado: result } } }),
  } });
  const timestamp = Date.now();
  const signature = createHmac('sha256', apiKey).update(raw + String(timestamp)).digest('hex');
  return fetch(base + '/retell/eventos', { method: 'POST', body: raw,
    headers: transport === 'xendra'
      ? { 'x-studyx-orchestrator-secret': secret, 'x-studyx-event': kind }
      : { 'x-retell-signature': `v=${timestamp},d=${signature}` } });
}

run('real Next HTTP after() + disposable PostgreSQL (simulated composer/provider)', () => {
  beforeAll(async () => {
    const runtimeDatabase = inspectLocalTestDatabaseUrl(process.env.POST_CALL_HTTP_DATABASE_URL);
    if (!runtimeDatabase.allowed) throw new Error(runtimeDatabase.reason);
    const fixtureUrl = new URL(process.env.TEST_DATABASE_URL!);
    const runtimeUrl = new URL(runtimeDatabase.url);
    if (fixtureUrl.host !== runtimeUrl.host || fixtureUrl.pathname !== runtimeUrl.pathname) throw new Error('HTTP_FIXTURE_DATABASE_MISMATCH');
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('LOCAL_PORT_UNAVAILABLE');
    const port = address.port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    base = `http://127.0.0.1:${port}`;
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const app = root + '.local-evidence/block-b-http-app';
    await mkdir(app, { recursive: true });
    await cp(root + 'tests/fixtures/post-call-http', app, { recursive: true });
    await writeFile(app + '/tsconfig.json', JSON.stringify({ extends: root + 'tsconfig.json', include: ['app/**/*.ts', 'app/**/*.tsx'], exclude: ['node_modules'] }));
    server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--webpack',
      app, '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { NODE_ENV: 'development', PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC',
        DATABASE_URL: process.env.POST_CALL_HTTP_DATABASE_URL!,
        XENDRA_ORCHESTRATOR_SECRET: secret, RETELL_API_KEY: apiKey, BUSINESS_WORKSPACE_SLUG: 'studyx',
        NEXT_TELEMETRY_DISABLED: '1', DB_POOL_MAX: '4' },
    });
    server!.stdout?.on('data', bytes => { output += bytes.toString(); });
    server!.stderr?.on('data', bytes => { output += bytes.toString(); });
    await until(async () => {
      try { return (await fetch(base + '/control')).ok; } catch { return false; }
    }, 75_000);
    const status = await (await fetch(base + '/control')).json();
    expect(status.role).toBe('orchestrator_role');
    expect((await fetch(base + '/retell/eventos', { method: 'POST' })).status).toBe(401);
  }, 90_000);

  afterAll(async () => {
    await mkdir(new URL('../../.local-evidence/', import.meta.url), { recursive: true });
    await writeFile(new URL('../../.local-evidence/block-b-http-measurements.json', import.meta.url), JSON.stringify(measurements, null, 2));
    await writeFile(new URL('../../.local-evidence/block-b-next.log', import.meta.url), output);
    if (server?.pid) process.kill(-server.pid, 'SIGTERM');
    await sql.end();
  });

  it.each(['xendra', 'direct'] as const)('%s closure then analysis +393ms attempts before backup and backup never duplicates', async transport => {
    const call = await fixture();
    const received = Date.now();
    expect((await event(call, 'call_ended', transport)).status).toBe(204);
    await until(async () => output.includes(`"call_id":"${call.callId}","event_type":"ended","path":"backup"`));
    expect(await count(call.callId)).toBe(0);
    await delay(393);
    expect((await event(call, 'call_analyzed', transport)).status).toBe(204);
    await until(async () => await count(call.callId, 'channel_events') === 1);
    const elapsed = Date.now() - received;
    measurements.push({ transport, acceptance_and_marker_ms: elapsed, analysis_delay_ms: 393, backup_advanced: false });
    expect(elapsed).toBeLessThan(125_000);
    expect(await count(call.callId)).toBe(1);
    expect(output).toContain('fixture.physical_attempt');
    expect(output).toContain('calls.post_call_followup.physical_boundary');
    const advance = await (await fetch(base + '/control', { method: 'POST' })).json();
    expect(advance.advanced_ms).toBe(125_000);
    await delay(150);
    expect(await count(call.callId)).toBe(1);
    expect(await count(call.callId, 'channel_events')).toBe(1);
  });

  it.each(['inverse', 'concurrent', 'duplicates'] as const)('converges %s lifecycle events to one accepted delivery', async order => {
    const call = await fixture();
    if (order === 'inverse') {
      expect((await event(call, 'call_analyzed', 'xendra')).status).toBe(204);
      expect(await count(call.callId)).toBe(0);
      expect((await event(call, 'call_ended', 'xendra')).status).toBe(204);
    } else {
      expect((await Promise.all([event(call, 'call_ended', 'direct'), event(call, 'call_analyzed', 'direct')])).map(r => r.status)).toEqual([204, 204]);
    }
    await until(async () => await count(call.callId, 'channel_events') === 1);
    if (order === 'duplicates') {
      // Exact provider identities replay; both schedules still converge.
      expect((await event(call, 'call_analyzed', 'direct')).status).toBe(204);
      await delay(100);
    }
    await fetch(base + '/control', { method: 'POST' });
    await delay(100);
    expect(await count(call.callId)).toBe(1);
  });

  it('keeps report and verified effect separate over actual HTTP', async () => {
    const call = await fixture();
    expect((await event(call, 'call_ended', 'xendra')).status).toBe(204);
    expect((await event(call, 'call_analyzed', 'xendra', 'venta_confirmada')).status).toBe(204);
    await until(async () => await count(call.callId, 'channel_events') === 1);
    expect(output).toContain(`"call_id":"${call.callId}","scenario":"payment_pending"`);
    const [projection] = await sql`SELECT analysis_status, result FROM call_sessions WHERE id = ${call.callId}::uuid`;
    expect(projection).toMatchObject({ analysis_status: 'completed', result: null });
  });

  it('backs up absent analysis and ignores a late analysis after acceptance', async () => {
    const call = await fixture();
    expect((await event(call, 'call_ended', 'xendra')).status).toBe(204);
    await until(async () => (await (await fetch(base + '/control')).json()).backups > 0);
    expect(await count(call.callId)).toBe(0);
    await fetch(base + '/control', { method: 'POST' });
    await until(async () => await count(call.callId, 'channel_events') === 1);
    expect((await event(call, 'call_analyzed', 'xendra')).status).toBe(204);
    await delay(100);
    expect(await count(call.callId)).toBe(1);
  });

  it('repairs a rejected voicemail message immediately and never resends on backup', async () => {
    const call = await fixture();
    await sql`UPDATE call_sessions SET error_code = 'TEST_REJECTED_TEXT' WHERE id = ${call.callId}::uuid`;
    expect((await event(call, 'call_ended', 'xendra')).status).toBe(204);
    await delay(393);
    expect((await event(call, 'call_analyzed', 'xendra')).status).toBe(204);
    await until(async () => await count(call.callId, 'channel_events') === 1);
    expect(output.split('\n').some(line => line.includes(call.callId)
      && line.includes('calls.agent_a_post_call_narrative.repair_unsupported'))).toBe(true);
    expect(await count(call.callId)).toBe(1);
    const replay = await (await fetch(base + '/control', { method: 'POST' })).json();
    expect(replay.released).toBeGreaterThan(0);
    await delay(150);
    expect(await count(call.callId)).toBe(1);
    expect(await count(call.callId, 'channel_events')).toBe(1);
  });

  it('leaves composition failures durable and recovers through the backup without extra delivery', async () => {
    const call = await fixture();
    await sql`UPDATE call_sessions SET error_code = 'TEST_COMPOSER_FAIL' WHERE id = ${call.callId}::uuid`;
    expect((await event(call, 'call_ended', 'xendra')).status).toBe(204);
    expect((await event(call, 'call_analyzed', 'xendra')).status).toBe(204);
    await until(async () => output.includes(`"call_id":"${call.callId}","error_code":"TEST_COMPOSER_FAIL"`));
    expect(await count(call.callId)).toBe(0);
    await sql`UPDATE call_sessions SET error_code = NULL WHERE id = ${call.callId}::uuid`;
    await fetch(base + '/control', { method: 'POST' });
    await until(async () => await count(call.callId, 'channel_events') === 1);
    expect(await count(call.callId)).toBe(1);
  });
});
