import { afterAll, describe, expect, it } from 'vitest';
import type { TransactionSql } from 'postgres';
import { openIndependentLocalTestDatabases } from '../helpers/db';
type Tx = TransactionSql;
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const clients = process.env.TEST_DATABASE_URL ? openIndependentLocalTestDatabases(1) : [];
afterAll(async () => { await Promise.all(clients.map(db => db.end())); });

async function inTx(fn: (tx: Tx) => Promise<void>) {
  const rollback = new Error('rollback');
  try { await clients[0].begin(async tx => { await fn(tx); throw rollback; }); } catch (e) { if (e !== rollback) throw e; }
}
const capture = (tx: Tx, w: string, id: string, over: { enqueued?: boolean; denied?: boolean; ageHours?: number } = {}) => tx`
  INSERT INTO studyx_private.whatsapp_webhook_inbox(workspace_id,business_account_id,phone_number_id,kind,message_id,status,occurred_at,received_at,payload,public_capture,pilot_eligible_at,job_enqueued_at)
  VALUES(${w}::uuid,'911','922','message',${id},'',now(),now()-make_interval(hours=>${over.ageHours ?? 0}),
   ${tx.json({ message: { from: over.denied === false ? '5491100000000' : 'not-a-phone' } })},true,now(),${over.enqueued ? tx`now()` : null}) RETURNING id`;

run('public quarantine is bounded to unprocessed captures (C-02)', () => {
  it('quarantines a new denied capture without a job and holds a pending/leased job, leaves completed history alone', async () => {
    await inTx(async tx => {
      const [{ id: w }] = await tx`SELECT id FROM workspaces LIMIT 1`;
      const [fresh] = await capture(tx, w, 'q-fresh');
      const [pending] = await capture(tx, w, 'q-pending', { enqueued: true });
      const [old] = await capture(tx, w, 'q-old-pending', { enqueued: true, ageHours: 30 });
      const [done] = await capture(tx, w, 'q-done', { enqueued: true });
      const [ok] = await capture(tx, w, 'q-ok', { denied: false });
      for (const [c, state] of [[pending, 'pending'], [old, 'pending'], [done, 'completed']] as const)
        await tx`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${c.id}::uuid,'k',${state})`;
      await tx`SELECT studyx_private.whatsapp_public_quarantine(${w}::uuid,'911','922')`;
      const rows = await tx`SELECT message_id,pilot_quarantine_reason r FROM studyx_private.whatsapp_webhook_inbox WHERE business_account_id='911' ORDER BY message_id`;
      const reason = Object.fromEntries(rows.map(r => [r.message_id as string, r.r as string | null]));
      expect(reason).toEqual({ 'q-fresh': 'PUBLIC_CAPTURE_DENIED', 'q-pending': 'PUBLIC_CAPTURE_DENIED', 'q-old-pending': null, 'q-done': null, 'q-ok': null });
      const jobs = await tx`SELECT capture_id::text id,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=ANY(${[pending.id, old.id, done.id]}::uuid[])`;
      const state = Object.fromEntries(jobs.map(j => [j.id as string, j.state as string]));
      expect(state).toEqual({ [pending.id]: 'held', [old.id]: 'pending', [done.id]: 'completed' });
      expect(fresh.id).toBeTruthy(); expect(ok.id).toBeTruthy();
      const [{ n }] = await tx`SELECT count(*)::int n FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${fresh.id}::uuid`;
      expect(n).toBe(0);
    });
  });
});
