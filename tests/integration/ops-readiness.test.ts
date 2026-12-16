import { afterAll, describe, expect, it } from 'vitest';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { inspectWhatsAppDirectReadiness } from '@/features/observability/adapters/whatsapp-direct-readiness';
import { recordCronHeartbeat } from '@/features/observability/application/cron-heartbeat';
import { randomUUID } from 'node:crypto';
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); });

run('readiness gate: schema objects, cron heartbeat and obligations (C-04, C-34)', () => {
  it('reports objects, heartbeat age and obligation counts from the real schema', async () => {
    const db = clients[0];
    await db`DELETE FROM studyx_private.cron_runs WHERE name='whatsapp-recovery'`;
    let report = await inspectWhatsAppDirectReadiness(db, {});
    const check = (name: string) => report.checks.find(c => c.name === name);
    expect(report.missing_schema_objects).toEqual([]);
    expect(check('schema_objects')).toMatchObject({ required: true, ready: true });
    expect(check('cron_whatsapp_recovery')).toMatchObject({ required: true, ready: false, reason: 'CRON_WHATSAPP_RECOVERY_NEVER_RAN' });
    expect(report.ready).toBe(false);
    expect(report.obligations?.map(o => o.kind)).toContain('turn_jobs_stale');
    expect(report.obligations?.map(o => o.kind)).toEqual(expect.arrayContaining([
      'effects_quarantined', 'support_hold_stale', 'zelle_notifications_needs_review',
      'zelle_telegram_uncertain', 'zelle_reconciliation',
    ]));

    await recordCronHeartbeat('whatsapp-recovery', db);
    report = await inspectWhatsAppDirectReadiness(db, {});
    expect(check('cron_whatsapp_recovery')).toMatchObject({ ready: true, reason: null });

    await db`UPDATE studyx_private.cron_runs SET last_started_at=now()-interval '6 minutes' WHERE name='whatsapp-recovery'`;
    report = await inspectWhatsAppDirectReadiness(db, {});
    expect(check('cron_whatsapp_recovery')).toMatchObject({ ready: false, reason: 'CRON_WHATSAPP_RECOVERY_STALE' });
    await db`DELETE FROM studyx_private.cron_runs WHERE name='whatsapp-recovery'`;
  });

  it('reports a missing schema object by name and flips obligations to degraded', async () => {
    const db = clients[0];
    const rollback = new Error('rollback');
    try {
      await db.begin(async tx => {
        await tx`DROP FUNCTION studyx_private.ops_obligations(integer)`;
        const report = await inspectWhatsAppDirectReadiness(tx, {});
        expect(report.missing_schema_objects).toEqual(['studyx_private.ops_obligations(integer)']);
        expect(report.checks.find(c => c.name === 'schema_objects')).toMatchObject({ ready: false, reason: 'SCHEMA_OBJECTS_MISSING' });
        expect(report.checks.find(c => c.name === 'ops_obligations')).toMatchObject({ required: false, reason: 'OPS_OBLIGATIONS_UNKNOWN' });
        throw rollback;
      });
    } catch (e) { if (e !== rollback) throw e; }
  });

  it.each([
    ['a column added by a later migration', 'ALTER TABLE studyx_private.whatsapp_webhook_inbox DROP COLUMN job_enqueued_at CASCADE',
      /whatsapp_webhook_inbox\.job_enqueued_at \(migration 20261215030001\)/u],
    ['an index', 'DROP INDEX studyx_private.whatsapp_inbox_unjobbed_public',
      /whatsapp_inbox_unjobbed_public \(index, migration 20261215050002\)/u],
    ['a function redefined in place (030002 settle result)', `CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_settle_result(capture uuid,claim_token uuid,success boolean,
      retry_ms integer,held boolean,decision uuid,reason text,classification text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$`,
      /whatsapp_inbox_settle_result.*definition predates migration 20261215030002/u],
    ['a missing new function (claim takeover v2)', 'DROP FUNCTION public.claim_inbound_batch_v2(uuid,text,integer)',
      /claim_inbound_batch_v2/u],
    ['a function redefined in place (050002 public quarantine)', `CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_quarantine(w uuid,a text,p text)
      RETURNS void LANGUAGE sql AS $$ SELECT 1 $$`, /whatsapp_public_quarantine.*definition predates migration 20261215050002/u],
  ])('names %s that a missed migration leaves behind (C-04)', async (_name, ddl, expected) => {
    const db = clients[0];
    const rollback = new Error('rollback');
    try {
      await db.begin(async tx => {
        await tx.unsafe(ddl);
        const report = await inspectWhatsAppDirectReadiness(tx, {});
        expect(report.missing_schema_objects?.join('|')).toMatch(expected);
        expect(report.checks.find(c => c.name === 'schema_objects')).toMatchObject({ ready: false, reason: 'SCHEMA_OBJECTS_MISSING' });
        throw rollback;
      });
    } catch (e) { if (e !== rollback) throw e; }
  });

  it('counts a stuck payment checkout as an open obligation', async () => {
    const db = clients[0];
    const rollback = new Error('rollback');
    try {
      await db.begin(async tx => {
        const [before] = await tx`SELECT open_count FROM studyx_private.ops_obligations() WHERE kind='payments_checkout_stuck'`;
        const [ref] = await tx`SELECT w.id AS workspace_id,c.id AS contact_id,o.id AS offering_id FROM workspaces w,contacts c,offerings o LIMIT 1`;
        await tx`ALTER TABLE payments DISABLE TRIGGER payments_set_updated_at`;
        await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,provider_session_id,updated_at)
          VALUES(${ref.workspace_id}::uuid,${ref.contact_id}::uuid,${ref.offering_id}::uuid,10,'USD','creating_checkout','stripe','test','payment',${'obligation:' + Math.random()},'cs_obligation_test',now()-interval '10 minutes')`;
        const [after] = await tx`SELECT open_count,oldest_age_seconds FROM studyx_private.ops_obligations() WHERE kind='payments_checkout_stuck'`;
        expect(after.open_count).toBe(before.open_count + 1);
        expect(after.oldest_age_seconds).toBeGreaterThanOrEqual(600);
        throw rollback;
      });
    } catch (e) { if (e !== rollback) throw e; }
  });

  it('exposes the post-sale review, expired call, send timeout and transient wait obligations', async () => {
    const report = await inspectWhatsAppDirectReadiness(clients[0], {});
    expect(report.obligations?.map(o => o.kind)).toEqual(expect.arrayContaining([
      'post_sale_needs_review', 'post_sale_needs_template', 'calls_xendra_expired', 'turn_send_timeout', 'turn_transient_waiting']));
  });

  it('retains support and Zelle obligations together after every branch migration', async () => {
    const db = clients[0];
    const rollback = new Error('rollback');
    try {
      await db.begin(async tx => {
        const before = await tx`SELECT kind,open_count FROM studyx_private.ops_obligations()`;
        const counts = Object.fromEntries(before.map(row => [row.kind as string, row.open_count as number]));
        const [w] = await tx`INSERT INTO workspaces(slug,display_name) VALUES(${randomUUID()},'Cumulative ops') RETURNING id`;
        const [c] = await tx`INSERT INTO contacts(phone,status,channel_origin) VALUES(${'+1555'+String(Math.random()).slice(2,9)},'cliente','whatsapp') RETURNING id`;
        const [o] = await tx`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
          VALUES(${w.id},'ops','Ops','course','active','Fixture','fixed',360,'USD','annual') RETURNING id`;
        await tx`INSERT INTO contact_support_holds(workspace_id,contact_id,kind,opened_at)
          VALUES(${w.id},${c.id},'access',now()-interval '4 days')`;
        const [p] = await tx`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,plan_code)
          VALUES(${w.id},${c.id},${o.id},360,'USD','reserved','zelle','test','payment',${randomUUID()},'one_time') RETURNING id`;
        await tx`INSERT INTO zelle_payment_claims(payment_id,status,reported_at,notify_attempts,telegram_state,telegram_started_at)
          VALUES(${p.id},'customer_reported',now()-interval '1 hour',8,'uncertain',now()-interval '1 hour')`;
        const after = await tx`SELECT kind,open_count FROM studyx_private.ops_obligations()`;
        const current = Object.fromEntries(after.map(row => [row.kind as string, row.open_count as number]));
        for (const kind of ['support_hold_stale','zelle_notifications_needs_review','zelle_telegram_uncertain']) {
          expect(current[kind]).toBe(counts[kind] + 1);
        }
        expect(current.effects_quarantined).toBe(counts.effects_quarantined);
        throw rollback;
      });
    } catch (error) { if (error !== rollback) throw error; }
  });
});
