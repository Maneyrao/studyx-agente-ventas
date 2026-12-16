import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { GET as opsAlerts } from '@/app/api/cron/ops-alerts/route';
import { runOpsAlerts } from '@/features/observability/application/ops-alerts';
import type { DbClient } from '@/lib/db/types';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); await sql.end(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const env = { OPS_ALERT_TELEGRAM_BOT_TOKEN: 'secret-bot-token', OPS_ALERT_TELEGRAM_CHAT_ID: '-100123' };
const ok = () => vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

async function withStuckPayment(test: (db: DbClient) => Promise<void>) {
  const rollback = new Error('rollback');
  try {
    await clients[0].begin(async tx => {
      await tx`DELETE FROM studyx_private.ops_alerts_sent`;
      const [ref] = await tx`SELECT w.id AS workspace_id,c.id AS contact_id,o.id AS offering_id FROM workspaces w,contacts c,offerings o LIMIT 1`;
      await tx`ALTER TABLE payments DISABLE TRIGGER payments_set_updated_at`;
      await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,provider_session_id,updated_at)
        VALUES(${ref.workspace_id}::uuid,${ref.contact_id}::uuid,${ref.offering_id}::uuid,10,'USD','creating_checkout','stripe','test','payment',${'alerts:' + Math.random()},'cs_alert_test',now()-interval '10 minutes')`;
      await test(tx);
      throw rollback;
    });
  } catch (e) { if (e !== rollback) throw e; }
}

run('ops alerts (C-03)', () => {
  beforeEach(() => { vi.stubEnv('CRON_SECRET', 'ops-cron-fixture'); });

  it('is a no-op without Telegram settings', () => withStuckPayment(async db => {
    const fetchMock = ok();
    expect(await runOpsAlerts(db, {}, fetchMock)).toEqual({ configured: false, alerts: 0, sent: 0,
      missing: ['OPS_ALERT_TELEGRAM_BOT_TOKEN', 'OPS_ALERT_TELEGRAM_CHAT_ID'] });
    expect(fetchMock).not.toHaveBeenCalled();
  }));

  it('sends one message with technical names only and dedupes the repeat', () => withStuckPayment(async db => {
    const fetchMock = ok();
    const first = await runOpsAlerts(db, env, fetchMock);
    expect(first.sent).toBeGreaterThanOrEqual(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('api.telegram.org/botsecret-bot-token/sendMessage');
    const body = JSON.parse(String(init?.body));
    expect(body.chat_id).toBe('-100123');
    expect(body.text).toContain('payments_checkout_stuck');
    expect(body.text).not.toContain('secret-bot-token');
    const second = await runOpsAlerts(db, env, fetchMock);
    expect(second.sent).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await db`UPDATE studyx_private.ops_alerts_sent SET last_sent_at=now()-interval '31 minutes'`;
    expect((await runOpsAlerts(db, env, fetchMock)).sent).toBeGreaterThanOrEqual(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }));

  it('retries on the next run when Telegram fails, without leaking the token into logs', () => withStuckPayment(async db => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = vi.fn<typeof fetch>(async () => new Response('nope', { status: 500 }));
    expect((await runOpsAlerts(db, env, failing)).sent).toBe(0);
    const fetchMock = ok();
    expect((await runOpsAlerts(db, env, fetchMock)).sent).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-bot-token');
    log.mockRestore();
  }));

  it('rejects wrong secrets before any work and runs with the right one', async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('EXTERNAL_NETWORK_FORBIDDEN'); }));
    for (const authorization of ['', 'Bearer wrong', 'bearer ops-cron-fixture', 'Bearer ops-cron-fixture-extra'])
      expect((await opsAlerts(new NextRequest('http://localhost/api/cron/ops-alerts', { headers: { authorization } }))).status).toBe(401);
    const response = await opsAlerts(new NextRequest('http://localhost/api/cron/ops-alerts', { headers: { authorization: 'Bearer ops-cron-fixture' } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ configured: false });
    expect(fetch).not.toHaveBeenCalled();
  });
});
