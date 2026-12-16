import type { DbClient } from '@/lib/db/types';
import { inspectWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';

// Never borrow a contact or a thread from another line. In particular, a phone
// already in contacts is not sufficient proof that this pilot owns its history.
export async function pilotOwnershipReady(db: DbClient, env: Readonly<Record<string,string|undefined>> = process.env,
  verifiedSender?: string) {
  const { scope } = inspectWhatsAppPilotScope(env);
  if (!scope) return false;
  if (verifiedSender !== undefined && (!/^[1-9]\d{7,14}$/.test(verifiedSender) || verifiedSender.startsWith('999'))) return false;
  const privateSender = 'participantPhoneE164' in scope ? scope.participantPhoneE164.slice(1) : undefined;
  if (privateSender && verifiedSender !== undefined && verifiedSender !== privateSender) return false;
  const sender = privateSender ?? verifiedSender;
  const revision = env.STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION;
  if (!revision || !/^[1-9]\d{0,17}$/.test(revision)) return false;
  // Public readiness depends on the line. A collision pauses only the
  // individual sender whose identity came from a signed inbox row.
  if (sender === undefined) {
    const [route] = await db<{ ready: boolean }[]>`SELECT EXISTS (
      SELECT FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
      WHERE r.workspace_id=${scope.workspaceId}::uuid AND w.slug='studyx' AND w.status='active'
        AND r.waba_id=${scope.wabaId} AND r.phone_number_id=${scope.phoneNumberId}
        AND r.owner='meta' AND r.revision=${revision}::bigint) AS ready`;
    return route?.ready === true;
  }
  const [proof] = await db<{ ready: boolean }[]>`
    WITH participant AS (
      SELECT id, deleted_at, lifecycle_status, status FROM public.contacts WHERE phone=${'+'+sender}
    ), binding AS (
      SELECT i.contact_id, i.canonical_thread_id,
        EXISTS (SELECT FROM public.workspace_contacts wc JOIN public.channel_threads t ON t.contact_id=wc.contact_id
          WHERE wc.workspace_id=i.workspace_id AND wc.contact_id=i.contact_id AND wc.lifecycle_status='active'
            AND t.id=i.canonical_thread_id AND t.unusable_at IS NULL) AS usable
      FROM studyx_private.whatsapp_scoped_identities i
      WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.waba_id=${scope.wabaId}
        AND i.phone_number_id=${scope.phoneNumberId} AND i.sender_id=${sender}
    )
    SELECT EXISTS (SELECT FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
      WHERE r.workspace_id=${scope.workspaceId}::uuid AND w.slug='studyx' AND w.status='active'
        AND r.waba_id=${scope.wabaId} AND r.phone_number_id=${scope.phoneNumberId}
        AND r.owner='meta' AND r.revision=${revision}::bigint)
      AND ((NOT EXISTS (SELECT FROM participant) AND NOT EXISTS (SELECT FROM binding))
        OR EXISTS (SELECT FROM participant p JOIN binding b ON b.contact_id=p.id
          WHERE b.usable AND p.deleted_at IS NULL AND p.lifecycle_status='active' AND p.status<>'inactivo'
            AND NOT EXISTS (SELECT FROM studyx_private.whatsapp_scoped_identities x WHERE x.contact_id=p.id
              AND x.canonical_thread_id<>b.canonical_thread_id)
            AND NOT EXISTS (SELECT FROM public.conversations c WHERE c.contact_id=p.id
              AND c.channel_thread_id IS DISTINCT FROM b.canonical_thread_id))) AS ready`;
  return proof?.ready === true;
}
