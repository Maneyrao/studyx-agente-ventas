import type { DbClient } from '@/lib/db/types';
import type { WhatsAppInboxJob } from '@/features/messaging/ports/whatsapp-inbox-jobs';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';

/** Processors require the actual durable claim, including replays before acknowledgement. */
export async function claimWhatsAppInboxFixture(db: DbClient, expected: Pick<WhatsAppInboxJob, 'scope' | 'captureId'>) {
  const job = await new PostgresWhatsAppInboxJobs(db, expected.scope).claim('fixture', 120000);
  if (!job || job.captureId !== expected.captureId) throw new Error('FIXTURE_CAPTURE_NOT_CLAIMED');
  return job;
}
