import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { isPilotPaymentEffectAllowed, quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { resetWhatsAppPilotScopeLogDedupe } from '@/features/messaging/domain/whatsapp-pilot-policy';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => db?.end());

async function fixture() {
  const suffix = randomUUID();
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${suffix}, 'StudyX') RETURNING id`;
  const [c] = await db!`INSERT INTO contacts(phone,status,channel_origin,name,email)
    VALUES (${`+54911${Math.floor(10000000 + Math.random() * 89999999)}`},'prospecto','whatsapp','Ana Prueba','ana@example.com') RETURNING id,phone`;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES (${w.id},${c.id})`;
  const [o] = await db!`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval)
    VALUES (${w.id},'TEST','Curso Prueba','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
  const [t] = await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${c.id},'botpress','whatsapp','whatsapp',${suffix},${db!.json({ botpress_conversation_id: suffix })}) RETURNING id`;
  const [v] = await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES (${c.id},'whatsapp',${t.id}) RETURNING id`;
  const [p] = await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
    idempotency_key,provider_session_id,plan_code,registration_email,registration_name,source_conversation_id)
    VALUES (${w.id},${c.id},${o.id},'360.00','USD','pending','stripe','test','payment',${suffix},${`cs_test_${suffix}`},
      'one_time','ana@example.com','Ana Prueba',${v.id}) RETURNING id`;
  await db!`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}`;
  await db!`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES (${p.id},${w.id})`;
  const scope = { workspaceId: w.id as string, wabaId: '101', phoneNumberId: '202' };
  await new PostgresWhatsAppRouteStore(db!).create(scope, 'meta');
  await db!`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${scope.workspaceId},${scope.wabaId},${scope.phoneNumberId},${(c.phone as string).slice(1)},${c.id},${t.id})`;
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG', suffix);
  return { scope, paymentId: p.id as string, contactId: c.id as string, workspaceId: w.id as string, phone: c.phone as string };
}
type F = Awaited<ReturnType<typeof fixture>>;
const held = async (f: F) => ({
  job: (await db!`SELECT pilot_quarantine_reason AS r FROM fulfillment_jobs WHERE payment_id=${f.paymentId}::uuid`)[0].r,
  notice: (await db!`SELECT pilot_quarantine_reason AS r FROM post_sale_notifications WHERE payment_id=${f.paymentId}::uuid`).map(row => row.r),
  payment: (await db!`SELECT pilot_quarantine_reason AS r FROM payments WHERE id=${f.paymentId}::uuid`)[0].r,
});
const windowAround = () => [new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString()] as const;

run('effects are never quarantined by a broken pilot scope (C-01)', () => {
  it('control: a VALID scope that does not cover the contact still quarantines the paid effects', async () => {
    const f = await fixture();
    stubWhatsAppPilotFixture(f.scope, '+5491100000001', ['turn', 'message', 'enrollment', 'post_sale']);
    await quarantinePilotEffectQueue(db!, 'enrollment');
    await quarantinePilotEffectQueue(db!, 'post_sale');
    const state = await held(f);
    expect(state.job).toBe('PILOT_SCOPE_DENIED');
    expect(state.notice.length > 0 && state.notice.every(r => r === 'PILOT_SCOPE_DENIED')).toBe(true);
  });

  it('a BROKEN scope config leaves alta job, notices and payment pending, and logs config.invalid', async () => {
    const f = await fixture();
    resetWhatsAppPilotScopeLogDedupe();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON', '{"workspaceId":');
    for (const effect of ['enrollment', 'post_sale', 'projection'] as const) await quarantinePilotEffectQueue(db!, effect);
    const input = { paymentId: f.paymentId, workspaceId: f.workspaceId, contactId: f.contactId };
    expect(await isPilotPaymentEffectAllowed(db!, input, 'enrollment')).toBe(false);
    expect(await isPilotPaymentEffectAllowed(db!, input, 'post_sale')).toBe(false);
    expect(log.mock.calls.some(([line]) => String(line).includes('config.invalid'))).toBe(true);
    log.mockRestore();
    expect(await held(f)).toEqual({ job: null, notice: [null], payment: null });

    // Fixed config that covers the contact: the same rows are evaluated normally and stay pending.
    stubWhatsAppPilotFixture(f.scope, f.phone, ['turn', 'message', 'enrollment', 'post_sale']);
    await quarantinePilotEffectQueue(db!, 'enrollment');
    await quarantinePilotEffectQueue(db!, 'post_sale');
    expect(await held(f)).toEqual({ job: null, notice: [null], payment: null });
  });

  it('the audited release also frees effects held with the named reason (dry-run by default) and writes the audit', async () => {
    const f = await fixture();
    await db!`UPDATE fulfillment_jobs SET pilot_quarantined_at=now(),pilot_quarantine_reason='CONFIG_INVALID' WHERE payment_id=${f.paymentId}::uuid`;
    await db!`UPDATE post_sale_notifications SET pilot_quarantined_at=now(),pilot_quarantine_reason='CONFIG_INVALID' WHERE payment_id=${f.paymentId}::uuid`;
    await db!`UPDATE payments SET pilot_quarantined_at=now(),pilot_quarantine_reason='CONFIG_INVALID' WHERE id=${f.paymentId}::uuid`;
    const [from, to] = windowAround();
    const [dry] = await db!`SELECT * FROM studyx_private.whatsapp_release_quarantine('CONFIG_INVALID',${from}::timestamptz,${to}::timestamptz)`;
    expect(dry).toMatchObject({ applied: false });
    expect(dry.effects).toBeGreaterThanOrEqual(3);
    expect((await held(f)).job).toBe('CONFIG_INVALID');
    const [other] = await db!`SELECT * FROM studyx_private.whatsapp_release_quarantine('SOMETHING_ELSE',${from}::timestamptz,${to}::timestamptz,false)`;
    expect(other).toMatchObject({ effects: 0, applied: false });
    const [done] = await db!`SELECT * FROM studyx_private.whatsapp_release_quarantine('CONFIG_INVALID',${from}::timestamptz,${to}::timestamptz,false)`;
    expect(done).toMatchObject({ applied: true });
    expect(await held(f)).toEqual({ job: null, notice: [null], payment: null });
    const [audit] = await db!`SELECT count(*)::int AS n FROM audit_log WHERE action='whatsapp.quarantine_released'
      AND payload->>'reason'='CONFIG_INVALID' AND (payload->>'fulfillment_jobs')::int>=1`;
    expect(audit.n).toBeGreaterThanOrEqual(1);
  });

  it('an effect quarantined by the pilot policy shows up as an open ops obligation (alert)', async () => {
    const f = await fixture();
    const [before] = await db!`SELECT open_count FROM studyx_private.ops_obligations() WHERE kind='effects_quarantined'`;
    stubWhatsAppPilotFixture(f.scope, '+5491100000001', ['turn', 'message', 'enrollment', 'post_sale']);
    await quarantinePilotEffectQueue(db!, 'enrollment');
    const [after] = await db!`SELECT open_count FROM studyx_private.ops_obligations() WHERE kind='effects_quarantined'`;
    expect(after.open_count).toBeGreaterThan(before.open_count);
  });
});
