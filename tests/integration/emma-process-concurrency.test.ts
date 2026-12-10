import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { seedTerminalCall } from '../helpers/post-call-http-seed';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
afterAll(async () => { vi.unstubAllEnvs(); await sql.end(); });

async function processes(mode: 'dispatch' | 'followup', callId: string) {
  const folder = mkdtempSync('/private/tmp/emma-process-');
  const logPath = folder + '/providers.jsonl';
  const children = [0, 1].map(() => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/emma-concurrency-worker.mts'], {
      cwd: process.cwd(), env: { ...process.env, EMMA_TEST_MODE: mode, EMMA_TEST_CALL_ID: callId, EMMA_TEST_PROVIDER_LOG: logPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    let readyResolve: () => void;
    let readyReject: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    child.stdout.on('data', chunk => { stdout += String(chunk); if (stdout.includes('emma.worker.ready')) readyResolve(); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', error => readyReject(error));
    const done = new Promise<void>((resolve, reject) => child.once('close', code => {
      if (code === 0) resolve();
      else { const error = new Error(`WORKER_EXIT_${code}:${stderr.slice(-1500)}`); readyReject(error); reject(error); }
    }));
    void done.catch(() => {}); // The ready barrier may still be pending when a child fails.
    return { child, ready, done, stdout: () => stdout };
  });
  const timer = setTimeout(() => children.forEach(({ child }) => child.kill('SIGTERM')), 25000);
  try {
    await Promise.all(children.map(c => c.ready));
    expect(children[0].child.pid).not.toBe(children[1].child.pid);
    children.forEach(c => c.child.stdin.end('go\n'));
    await Promise.all(children.map(c => c.done));
    const attempts = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const results = children.map(c => c.stdout().split('\n').filter(line => line.includes('emma.worker.result')).map(line => JSON.parse(line))[0]);
    return { attempts, results };
  } finally {
    clearTimeout(timer);
    children.forEach(({ child }) => { if (child.exitCode === null) child.kill('SIGTERM'); });
    rmSync(folder, { recursive: true, force: true });
  }
}

run('Emma durable effect exclusion between independent OS processes', () => {
  it('dispatches one preauthorized call when two processes start together', async () => {
    const f = await seedTerminalCall({ status: 'requested', analysis_status: 'pending', ageMinutes: 0 });
    await sql`UPDATE call_sessions SET completed_at=NULL WHERE id=${f.callId}::uuid`;
    const result = await processes('dispatch', f.callId);
    expect(result.attempts.map(a => a.kind)).toEqual(['voice']);
    expect(result.results).toHaveLength(2);
    expect((await sql`SELECT status FROM call_sessions WHERE id=${f.callId}::uuid`)[0].status).toBe('provider_accepted');
  }, 30000);

  it('sends one eligible follow-up with two processes, then recovers without another provider attempt', async () => {
    const f = await seedTerminalCall({ status: 'in_progress', result: 'buzon_de_voz' });
    const [identity] = await sql`SELECT c.phone,v.channel_thread_id thread_id,w.slug FROM contacts c
      JOIN conversations v ON v.contact_id=c.id JOIN workspaces w ON w.id=${f.workspaceId}::uuid
      WHERE c.id=${f.contactId}::uuid AND v.id=${f.conversationId}::uuid`;
    const scope = { workspaceId: f.workspaceId, wabaId: '951', phoneNumberId: '952' };
    stubWhatsAppPilotFixture(scope, identity.phone, ['turn', 'message', 'call', 'followup']);
    for (const [key, value] of Object.entries({ STUDYX_WHATSAPP_DIRECT_ENABLED: 'true', WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic',
      WHATSAPP_CLOUD_PHONE_NUMBER_ID: scope.phoneNumberId, WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0' })) vi.stubEnv(key, value);
    await new PostgresWhatsAppRouteStore(sql).create(scope, 'meta');
    await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
      VALUES(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${identity.phone.slice(1)},${f.contactId}::uuid,${identity.thread_id}::uuid)`;
    await sql`UPDATE call_sessions SET whatsapp_route=studyx_private.followup_route_snapshot(conversation_id) WHERE id=${f.callId}::uuid`;
    const id = 'wamid.window.' + randomUUID();
    // Open the window while the call is still active. The later closure makes
    // this an eligible follow-up, rather than a conversation already resumed.
    await captureWhatsAppWebhookBatch(identity.slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'message', message_id: id, status: '', occurred_at: new Date().toISOString(), payload: {
        message: { id, from: identity.phone.slice(1), type: 'text', text: { body: 'Consulta sintética.' } } } },
    ], sql);
    await sql`UPDATE call_sessions SET status='completed',completed_at=clock_timestamp() WHERE id=${f.callId}::uuid`;
    const result = await processes('followup', f.callId);
    expect(result.attempts.map(a => a.kind)).toEqual(['whatsapp']);
    expect(await sql`SELECT id FROM outbound_deliveries WHERE idempotency_key=${'post-call:' + f.callId}`).toHaveLength(1);
    expect(await sql`SELECT id FROM channel_events WHERE external_event_id=${'system:call_result:' + f.callId}`).toHaveLength(1);
    expect((await processes('followup', f.callId)).attempts).toEqual([]);
    vi.unstubAllEnvs();
  }, 30000);
});
