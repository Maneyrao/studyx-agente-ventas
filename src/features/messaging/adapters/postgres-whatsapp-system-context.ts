import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { SystemJobContext } from '../application/run-whatsapp-system-job';
import type { WhatsAppSystemJob } from '../ports/whatsapp-inbox-jobs';

/** Execution-time facts for the generic gates: latest inbound, contact phone, workspace timezone, current route. */
export async function loadSystemJobContext(job: WhatsAppSystemJob, db: DbClient = sql): Promise<SystemJobContext> {
  const { workspaceId, wabaId, phoneNumberId } = job.scope;
  const sender = job.chatKey.slice(`${workspaceId}:${wabaId}:${phoneNumberId}:`.length);
  const [row] = await db<Array<{ latest: string | null; phone: string | null; timezone: string | null; owner: string | null; revision: string | null }>>`
    SELECT (SELECT max(e.occurred_at) FROM studyx_private.whatsapp_webhook_inbox e WHERE e.workspace_id=${workspaceId}::uuid
        AND e.business_account_id=${wabaId} AND e.phone_number_id=${phoneNumberId} AND e.kind='message'
        AND e.payload#>>'{message,from}'=${sender}) AS latest,
      (SELECT c.phone FROM public.contacts c WHERE c.id=${job.contactId}::uuid) AS phone,
      (SELECT w.timezone FROM public.workspaces w WHERE w.id=${workspaceId}::uuid) AS timezone,
      r.owner, r.revision::text AS revision
    FROM (SELECT 1) one LEFT JOIN studyx_private.whatsapp_routes r ON r.workspace_id=${workspaceId}::uuid
      AND r.waba_id=${wabaId} AND r.phone_number_id=${phoneNumberId}`;
  return { latestInboundAt: row?.latest ? new Date(row.latest) : null, phoneE164: row?.phone ?? null,
    workspaceTimezone: row?.timezone ?? 'America/Argentina/Buenos_Aires',
    currentRoute: row?.owner && row.revision ? { owner: row.owner, revision: Number(row.revision) } : null };
}
