import { randomUUID } from 'node:crypto';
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
   ${tx.json({ message: { from: over.denied === false ? '5491100000000' : 'not-a-phone' } })},false,now(),${over.enqueued ? tx`now()` : null}) RETURNING id`;

run('pilot quarantine is bounded to unprocessed captures (C-02)', () => {
  it('quarantines a new denied capture without a job and holds a pending/leased job, leaves completed history alone', async () => {
    await inTx(async tx => {
      const [{ id: w }] = await tx`INSERT INTO workspaces(slug,display_name) VALUES(${randomUUID()},'Pilot bounded') RETURNING id`;
      const [fresh] = await capture(tx, w, 'q-fresh');
      const [pending] = await capture(tx, w, 'q-pending', { enqueued: true });
      const [old] = await capture(tx, w, 'q-old-pending', { enqueued: true, ageHours: 30 });
      const [leased] = await capture(tx, w, 'q-leased', { enqueued: true });
      await tx`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state,token,lease_until)
        VALUES(${leased.id}::uuid,'live','leased',${randomUUID()}::uuid,now()+interval '1 minute')`;
      const [authorized] = await capture(tx, w, 'q-authorized-leased', { enqueued: true, denied: false });
      const liveToken = randomUUID();
      await tx`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state,token,lease_until)
        VALUES(${authorized.id}::uuid,'live-allowed','leased',${liveToken}::uuid,now()+interval '1 minute')`;
      const [done] = await capture(tx, w, 'q-done', { enqueued: true });
      const [ok] = await capture(tx, w, 'q-ok', { denied: false });
      for (const [c, state] of [[pending, 'pending'], [old, 'pending'], [done, 'completed']] as const)
        await tx`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${c.id}::uuid,'k',${state})`;
      await tx`SELECT studyx_private.whatsapp_pilot_quarantine(${w}::uuid,'911','922','5491100000000')`;
      const rows = await tx`SELECT message_id,pilot_quarantine_reason r FROM studyx_private.whatsapp_webhook_inbox WHERE business_account_id='911' ORDER BY message_id`;
      const reason = Object.fromEntries(rows.map(r => [r.message_id as string, r.r as string | null]));
      expect(reason).toEqual({ 'q-fresh': 'PILOT_PARTICIPANT_DENIED', 'q-pending': 'PILOT_PARTICIPANT_DENIED', 'q-old-pending': 'PILOT_PARTICIPANT_DENIED', 'q-done': null, 'q-ok': null, 'q-leased': 'PILOT_PARTICIPANT_DENIED', 'q-authorized-leased': null });
      const jobs = await tx`SELECT capture_id::text id,state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=ANY(${[pending.id, old.id, done.id]}::uuid[])`;
      const state = Object.fromEntries(jobs.map(j => [j.id as string, j.state as string]));
      expect(state).toEqual({ [pending.id]: 'held', [old.id]: 'held', [done.id]: 'completed' });
      expect((await tx`SELECT state,token,lease_until FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${leased.id}::uuid`)[0]).toMatchObject({ state:'held',token:null,lease_until:null });
      expect((await tx`SELECT state,token FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${authorized.id}::uuid`)[0]).toMatchObject({ state:'leased',token:liveToken });
      expect(fresh.id).toBeTruthy(); expect(ok.id).toBeTruthy();
      const [{ n }] = await tx`SELECT count(*)::int n FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id=${fresh.id}::uuid`;
      expect(n).toBe(0);
    });
  });
});
