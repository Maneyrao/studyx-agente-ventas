import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { resetWhatsAppPilotScopeLogDedupe } from '@/features/messaging/domain/whatsapp-pilot-policy';
import type { WhatsAppWebhookEvent } from '@/features/messaging/adapters/whatsapp-webhook';
import type { DbClient } from '@/lib/db/types';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); });
afterEach(() => vi.unstubAllEnvs());
const sender = '15555550123';

async function fixture(test: (f: { db: DbClient; scope: { workspaceId: string; wabaId: string; phoneNumberId: string }; jobs: PostgresWhatsAppInboxJobs;
  capture: () => Promise<string>; validConfig: () => void; brokenConfig: () => void }) => Promise<void>) {
  const rollback = new Error('fixture rollback');
  try {
    await clients[0].begin(async db => {
      const slug = `cfg-${randomUUID()}`;
      const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Config invalid') RETURNING id`;
      const scope = { workspaceId: String(w.id), wabaId: '123456789', phoneNumberId: '234567890' };
      await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
      vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
      vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
      const validConfig = () => vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', JSON.stringify({ ...scope, participantPhoneE164: '+' + sender, allowedEffects: ['turn', 'message'] }));
      const brokenConfig = () => vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '{"workspaceId":');
      const capture = async () => {
        const messageId = `wamid.${randomUUID()}`;
        await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [{ kind: 'message', message_id: messageId, status: '',
          occurred_at: new Date().toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: 'Hola' } } } } as WhatsAppWebhookEvent], db);
        const [row] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
        return String(row.id);
      };
      await test({ db, scope, jobs: new PostgresWhatsAppInboxJobs(db, scope), capture, validConfig, brokenConfig });
      throw rollback;
    });
  } catch (e) { if (e !== rollback) throw e; }
}

run('invalid pilot scope never causes irreversible quarantine (C-01)', () => {
  it('captures under a broken config are reversible, and the audited release restores them', () => fixture(async ({ db, jobs, capture, validConfig, brokenConfig }) => {
    resetWhatsAppPilotScopeLogDedupe();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    brokenConfig();
    const during = await capture();
    expect(log.mock.calls.some(([line]) => String(line).includes('config.invalid'))).toBe(true);
    log.mockRestore();
    const [row] = await db`SELECT pilot_quarantine_reason AS reason,pilot_eligible_at FROM studyx_private.whatsapp_webhook_inbox WHERE id=${during}::uuid`;
    expect(row).toMatchObject({ reason: 'CONFIG_INVALID', pilot_eligible_at: null });

    validConfig();
    expect(await jobs.claim('before-release', 1000)).toBeNull();
    const from = new Date(Date.now() - 3_600_000).toISOString(), to = new Date(Date.now() + 3_600_000).toISOString();
    const [dry] = await db`SELECT * FROM studyx_private.whatsapp_release_quarantine('CONFIG_INVALID', ${from}::timestamptz, ${to}::timestamptz)`;
    expect(dry).toMatchObject({ captures: 1, applied: false });
    expect((await db`SELECT 1 FROM studyx_private.whatsapp_webhook_inbox WHERE id=${during}::uuid AND pilot_quarantined_at IS NOT NULL`).length).toBe(1);

    const [done] = await db`SELECT * FROM studyx_private.whatsapp_release_quarantine('CONFIG_INVALID', ${from}::timestamptz, ${to}::timestamptz, false)`;
    expect(done).toMatchObject({ captures: 1, applied: true });
    const [audit] = await db`SELECT count(*)::int AS n FROM audit_log WHERE action='whatsapp.quarantine_released' AND payload->>'reason'='CONFIG_INVALID'`;
    expect(audit.n).toBeGreaterThanOrEqual(1);
    expect((await jobs.claim('after-release', 1000))?.captureId).toBe(during);
  }));

  it('refuses captures older than 24 h and unknown reasons', () => fixture(async ({ db, capture, brokenConfig }) => {
    brokenConfig();
    const id = await capture();
    await db`UPDATE studyx_private.whatsapp_webhook_inbox SET received_at=now()-interval '30 hours' WHERE id=${id}::uuid`;
    const from = new Date(Date.now() - 72 * 3_600_000).toISOString(), to = new Date(Date.now() + 3_600_000).toISOString();
    const [old] = await db`SELECT * FROM studyx_private.whatsapp_release_quarantine('CONFIG_INVALID', ${from}::timestamptz, ${to}::timestamptz, false)`;
    expect(old).toMatchObject({ captures: 0, applied: false });
    const [other] = await db`SELECT * FROM studyx_private.whatsapp_release_quarantine('SOMETHING_ELSE', ${from}::timestamptz, ${to}::timestamptz, false)`;
    expect(other.captures).toBe(0);
  }));
});
