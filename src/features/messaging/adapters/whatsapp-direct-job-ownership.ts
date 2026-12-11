import type { DbClient } from '@/lib/db/types';
import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from './postgres-whatsapp-route-store';
import { isPilotCaptureAllowed } from './postgres-whatsapp-pilot-policy';

/** Diagnostic proof at the processing boundary; effect transactions still revalidate their own fences. */
export async function readDirectWhatsAppJobOwnership(db: DbClient, job: WhatsAppInboxJob): Promise<{ owned: boolean; reason?: string }> {
  const route = await new PostgresWhatsAppRouteStore(db).resolve(job.scope);
  if (!route) return { owned: false, reason: 'WHATSAPP_ROUTE_MISSING' };
  if (route.owner !== 'meta') return { owned: false, reason: 'WHATSAPP_ROUTE_OWNER_CHANGED' };
  if (route.revision !== job.expectedRevision) return { owned: false, reason: 'WHATSAPP_ROUTE_REVISION_CHANGED' };
  if (job.kind !== 'message') return { owned: false, reason: 'WHATSAPP_CAPTURE_KIND_INVALID' };
  if (!await isPilotCaptureAllowed(db, job.scope, job.captureId)) return { owned: false, reason: 'PILOT_SCOPE_DENIED' };
  const s = job.scope;
  const [lease] = await db<{ owned: boolean }[]>`SELECT studyx_private.whatsapp_inbox_lease_owned(
    ${job.captureId}::uuid, ${job.token}::uuid, ${s.workspaceId}::uuid, ${s.wabaId}, ${s.phoneNumberId}) AS owned`;
  if (!lease?.owned) return { owned: false, reason: 'WHATSAPP_JOB_LEASE_LOST' };
  return { owned: true };
}
