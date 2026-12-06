import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type postgres from 'postgres';

export type MetaTestScope = {
  workspaceId: string;
  businessAccountId: string;
  phoneNumberId: string;
  recipients: string[];
};
type Part = { id: string; text: string; attempt: number };
type Prepared = { kind: 'waiting' | 'done' } | { kind: 'outbound'; parts: Part[] };
export interface MetaTestPipeline {
  ingest: (id: string) => Promise<{ batchId: string; phone: string }>;
  prepare: (batch: string, trace: string) => Promise<Prepared>;
  send: (
    part: Part,
    phone: string,
    trace: string,
  ) => Promise<{ outcome: string; reason?: string; retryAfterSeconds?: number }>;
}
const safeReason = (e: unknown) =>
  e instanceof Error && /^[A-Z0-9_:-]{1,110}$/.test(e.message) ? e.message : 'META_TEST_PROCESSING_ERROR';

// Ingest separately from model generation: a second message can invalidate a turn in flight.
export async function ingestMetaTestTick(db: postgres.Sql, s: MetaTestScope, run: MetaTestPipeline['ingest']) {
  const rows = await db<{ id: string; phone: string }[]>`
    SELECT i.id, '+' || (i.payload #>> '{message,from}') AS phone
    FROM studyx_private.whatsapp_webhook_inbox i
    WHERE i.workspace_id=${s.workspaceId}::uuid AND i.business_account_id=${s.businessAccountId}
      AND i.phone_number_id=${s.phoneNumberId} AND i.kind='message' AND i.payload #>> '{message,type}'='text'
      AND i.occurred_at > now()-interval '24 hours' AND i.occurred_at <= now()+interval '2 minutes'
      AND ('+' || (i.payload #>> '{message,from}')) IN ${db(s.recipients)}
      AND NOT EXISTS (SELECT 1 FROM studyx_private.meta_test_ingested m WHERE m.capture_id=i.id)
    ORDER BY i.received_at, i.occurred_at, i.id LIMIT 32`;
  for (const row of rows) {
    try {
      const linked = await run(row.id);
      if (linked.phone !== row.phone) throw new Error('META_TEST_IDENTITY_MISMATCH');
      await db.begin(async (tx) => {
        await tx`INSERT INTO studyx_private.meta_test_batches(batch_id,capture_id)
          VALUES (${linked.batchId}::uuid,${row.id}::uuid) ON CONFLICT DO NOTHING`;
        await tx`INSERT INTO studyx_private.meta_test_ingested(capture_id,batch_id)
          VALUES (${row.id}::uuid,${linked.batchId}::uuid) ON CONFLICT DO NOTHING`;
      });
    } catch (e) {
      if (!(e instanceof Error) || e.name !== 'WhatsAppPreviewHold') throw e;
      await db`INSERT INTO studyx_private.meta_test_ingested(capture_id,last_reason)
        VALUES (${row.id}::uuid,${safeReason(e)}) ON CONFLICT DO NOTHING`;
    }
  }
  return rows.length;
}

export async function respondMetaTestTick(
  db: postgres.Sql,
  s: MetaTestScope,
  pipe: Pick<MetaTestPipeline, 'prepare' | 'send'>,
) {
  const token = randomUUID();
  const [job] = await db<{ batch_id: string; phone: string; failures: number }[]>`
    WITH candidate AS (
      SELECT j.batch_id,'+' || (i.payload #>> '{message,from}') AS phone FROM studyx_private.meta_test_batches j
      JOIN studyx_private.whatsapp_webhook_inbox i ON i.id=j.capture_id
      WHERE i.workspace_id=${s.workspaceId}::uuid AND i.business_account_id=${s.businessAccountId}
        AND i.phone_number_id=${s.phoneNumberId} AND i.kind='message'
        AND ('+' || (i.payload #>> '{message,from}')) IN ${db(s.recipients)}
        AND j.state IN ('pending','working') AND j.available_at<=now()
      ORDER BY j.available_at,i.received_at,j.batch_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    ) UPDATE studyx_private.meta_test_batches j SET state='working',lease_token=${token}::uuid,available_at=now()+interval '5 minutes'
      FROM candidate c WHERE j.batch_id=c.batch_id RETURNING j.batch_id,c.phone,j.failures`;
  if (!job) return;
  const finish = (state: 'pending' | 'held' | 'done', reason: string | null, delay: number, failed = false) =>
    db`UPDATE studyx_private.meta_test_batches SET state=${state},lease_token=NULL,last_reason=${reason},
        failures=failures+${failed ? 1 : 0},available_at=now()+${delay}*interval '1 second'
      WHERE batch_id=${job.batch_id}::uuid AND lease_token=${token}::uuid`;
  try {
    const result = await pipe.prepare(job.batch_id, job.batch_id);
    if (result.kind === 'waiting') {
      await finish('pending', null, 1);
      return;
    }
    if (result.kind === 'outbound') {
      for (const [index, part] of result.parts.entries()) {
        if (index > 0) await sleep(1500);
        const sent = await pipe.send(part, job.phone, job.batch_id);
        if (sent.outcome === 'retry_pending') {
          await finish(
            'pending',
            sent.reason ?? 'META_TEST_PROVIDER_RETRY',
            Math.max(1, sent.retryAfterSeconds ?? 2),
          );
          return;
        }
        if (!['accepted', 'sent', 'delivered', 'read'].includes(sent.outcome)) {
          await finish('held', sent.reason ?? sent.outcome, 0);
          return;
        }
      }
    }
    await finish('done', null, 0);
  } catch (e) {
    await finish(
      job.failures >= 4 ? 'held' : 'pending',
      safeReason(e),
      Math.min(60, 2 ** (job.failures + 1)),
      true,
    );
    console.error('Meta test turn:', safeReason(e));
  }
}
