import { isolated7602, tester7602 } from '../domain/pilot-7602-commerce';
import { pilotConfigurationErrors } from '../domain/pilot-7602';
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
  if (env.STUDYX_7602_E2E_ENABLED === 'true') {
    if (!sender || tester7602(env) !== '+' + sender) return false;
    return checkPrivateBinding(db, sender, revision);
  }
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

// The dedicated database must bind the complete verified sender to this contact.
// This also keeps reminder and payment authorization consistent with direct turns.
async function checkPrivateBinding(db: DbClient, sender: string, revision: string) {
  const p = isolated7602;
  const [proof] = await db<{ ready:boolean }[]>`
    SELECT EXISTS (
      SELECT FROM studyx_private.whatsapp_scoped_identities i
      JOIN studyx_private.whatsapp_routes r USING (workspace_id,waba_id,phone_number_id)
      JOIN public.workspaces w ON w.id=i.workspace_id AND w.slug='studyx' AND w.status='active'
      JOIN public.contacts c ON c.id=i.contact_id AND c.phone='+'||i.sender_id
        AND c.deleted_at IS NULL AND c.lifecycle_status='active' AND c.status<>'inactivo'
      JOIN public.workspace_contacts wc ON wc.workspace_id=w.id AND wc.contact_id=c.id AND wc.lifecycle_status='active'
      JOIN public.channel_threads t ON t.id=i.canonical_thread_id AND t.contact_id=c.id
        AND t.provider='whatsapp_cloud' AND t.integration_id=i.waba_id||':'||i.phone_number_id
        AND t.external_conversation_id=i.sender_id AND t.metadata->>'pilot'='7602' AND t.unusable_at IS NULL
      WHERE i.workspace_id=${p.workspaceId}::uuid AND i.waba_id=${p.wabaId} AND i.phone_number_id=${p.phoneNumberId}
        AND i.sender_id=${sender} AND i.contact_id=${p.contactId}::uuid AND i.canonical_thread_id=${p.threadId}::uuid
        AND r.owner='meta' AND r.revision=${revision}::bigint
        AND NOT EXISTS(SELECT FROM public.workspace_contacts x WHERE x.contact_id=c.id AND x.workspace_id<>i.workspace_id)
        AND NOT EXISTS(SELECT FROM public.channel_threads x WHERE x.contact_id=c.id AND x.id<>t.id)
        AND NOT EXISTS(SELECT FROM public.conversations x WHERE x.contact_id=c.id AND x.channel_thread_id IS DISTINCT FROM t.id)
        AND NOT EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities x
          WHERE (x.contact_id=c.id OR x.phone_number_id=i.phone_number_id)
          AND (x.workspace_id,x.waba_id,x.phone_number_id,x.sender_id)
            IS DISTINCT FROM (i.workspace_id,i.waba_id,i.phone_number_id,i.sender_id))
    ) AS ready`;
  return proof?.ready === true;
}

export async function ownsPrivate7602Operation(db: DbClient, id: string, kind: 'call'|'payment',
  env: Readonly<Record<string,string|undefined>> = process.env) {
  const participant = tester7602(env);
  if (!participant || pilotConfigurationErrors(env).length || !await pilotOwnershipReady(db, env)) return false;
  const p = isolated7602;
  const start = env.CENTRAL_CARGA_ENROLL_PAID_AFTER!;
  const [row] = kind === 'call'
    ? await db`SELECT cs.id FROM call_sessions cs JOIN conversations c ON c.id=cs.conversation_id
        AND c.contact_id=cs.contact_id AND c.channel_thread_id=${p.threadId}::uuid
        WHERE cs.id=${id}::uuid AND cs.contact_id=${p.contactId}::uuid AND cs.workspace_id=${p.workspaceId}::uuid
          AND cs.destination_phone_e164=${participant} AND cs.requested_at>=${start}::timestamptz`
    : await db`SELECT pay.id FROM payments pay JOIN conversations c ON c.id=pay.source_conversation_id
        AND c.contact_id=pay.contact_id AND c.channel_thread_id=${p.threadId}::uuid
        WHERE pay.id=${id}::uuid AND pay.contact_id=${p.contactId}::uuid AND pay.workspace_id=${p.workspaceId}::uuid
          AND pay.environment='test' AND pay.provider='stripe' AND pay.pilot_quarantined_at IS NULL
          AND pay.created_at>=${start}::timestamptz AND pay.created_at<${p.until}::timestamptz`;
  return !!row;
}
