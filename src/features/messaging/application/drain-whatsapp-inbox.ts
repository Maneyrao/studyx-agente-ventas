import { randomUUID } from 'node:crypto';
import { metric } from '@vercel/functions';
import { logger } from '@/lib/observability/structured-log';
import type { WhatsAppInboxJobs, WhatsAppInboxProcessors } from '../ports/whatsapp-inbox-jobs';

type Options = { limit?: number; deadlineMs?: number; workerId?: string; enabled?: boolean;
  jobs?: WhatsAppInboxJobs } & Partial<WhatsAppInboxProcessors>;
export async function drainWhatsAppInbox(options: Options = {}) {
  const started = Date.now();
  const counts = { claimed: 0, completed: 0, failed: 0, stale: 0 };
  const enabled = options.enabled ?? process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true';
  try {
    if (!enabled) return counts;
    const budget = Math.max(1, Math.min(options.deadlineMs ?? 45_000, 50_000));
    const limit = Math.max(1, Math.min(options.limit ?? 8, 50));
    const workerId = options.workerId ?? randomUUID();
    const jobs = options.jobs ?? new (await import('../adapters/postgres-whatsapp-inbox-jobs')).PostgresWhatsAppInboxJobs();
    for (let i = 0; i < limit && Date.now() - started < budget; i++) {
      // Lease exceeds the function's bounded lifetime. A killed invocation can be reclaimed.
      const job = await jobs.claim(workerId, 120_000);
      if (!job) break;
      counts.claimed++;
      try {
        const processors = options.processCapture && options.processStatus ? options as WhatsAppInboxProcessors
          : await import('./run-whatsapp-direct-job');
        const scheduledJob = { ...job, deadlineAt: started + budget };
        const result = await (job.kind === 'message' ? processors.processCapture(scheduledJob) : processors.processStatus(scheduledJob));
        const changed = result.outcome === 'done' ? await jobs.finish(job)
          : await jobs.retry(job, result.retryAfterMs ?? (result.outcome === 'waiting' ? 1000 : 0), result.outcome === 'held');
        if (!changed) counts.stale++; else if (result.outcome === 'done') counts.completed++;
      } catch {
        counts.failed++;
        await jobs.retry(job);
        logger.warn({ event: 'whatsapp.inbox.job_failed', exhausted: job.attempts >= 8 });
      }
    }
    return counts;
  } finally {
    metric('whatsapp.inbox.drain_ms', Date.now() - started, { mode: enabled ? 'direct' : 'disabled' });
    metric('whatsapp.inbox.completed', counts.completed, { result: counts.failed ? 'retry' : 'ok' });
  }
}
