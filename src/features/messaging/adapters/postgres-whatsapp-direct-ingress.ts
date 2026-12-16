import { isolated7602, tester7602 } from '../domain/pilot-7602-commerce';
import { pilotDeployment } from '../domain/pilot-7602';
import { pilotOwnershipReady } from './pilot-7602-ownership';
import { isPilotCaptureAllowed, isPilotConversationAllowed } from './postgres-whatsapp-pilot-policy';
import { verifiesNormalizedWhatsAppMedia, type VerifiedNormalizedWhatsAppMedia } from './whatsapp-direct-media-normalizer';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import type { DbClient } from '@/lib/db/types';
import type { Contact } from '@/lib/services/contact.service';
import { getOrCreateOpenConversation } from '@/lib/services/conversation.service';
import { normalizeCapturedWhatsAppText } from '../domain/whatsapp-preview-input';
import { PostgresWhatsAppScopedIdentity } from './postgres-whatsapp-scoped-identity';
import type { WhatsAppScope } from '../ports/whatsapp-route';
export class WhatsAppDirectHold extends Error {
  constructor(public readonly code: string) { super(code); }
}
export async function resolveDirectWhatsAppTarget(db: DbClient, scope: WhatsAppScope, captureId: string, expectedRevision: number, normalizedMedia?: VerifiedNormalizedWhatsAppMedia) {
  if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true'||!await isPilotCaptureAllowed(db,scope,captureId,'turn')) throw new WhatsAppDirectHold('PILOT_SCOPE_DENIED');
  const { workspaceSlug } = loadBusinessWorkspaceConfig();
  const [route] = await db<Array<{ owner: string; revision: number }>>`SELECT owner,revision FROM studyx_private.whatsapp_route_ingress_lock(${scope.workspaceId}::uuid,${scope.phoneNumberId}) WHERE waba_id=${scope.wabaId}`;
  if (route?.owner !== 'meta' || Number(route.revision) !== expectedRevision) throw new WhatsAppDirectHold('DIRECT_ROUTE_CHANGED');
  // Preserve provider order for content, but use the newest receipt for the quiet window.
  const [capture] = await db<Array<{ message_id: string; capture_age_ms: number; occurred_at: Date; payload: unknown; direct_batch_id: string | null }>>`
    SELECT e.message_id,e.occurred_at,e.payload,e.direct_batch_id,
      floor(extract(epoch from (now()-(
        SELECT max(i.received_at) FROM studyx_private.whatsapp_webhook_inbox i
        WHERE i.workspace_id=e.workspace_id AND i.business_account_id=e.business_account_id
          AND i.phone_number_id=e.phone_number_id AND i.kind='message'
          AND i.payload#>>'{message,from}'=e.payload#>>'{message,from}'
          AND i.received_at>=e.received_at AND i.pilot_eligible_at IS NOT NULL AND i.pilot_quarantined_at IS NULL
      )))*1000)::float8 AS capture_age_ms
    FROM studyx_private.whatsapp_webhook_inbox e
    JOIN public.workspaces w ON w.id=e.workspace_id WHERE e.id=${captureId}::uuid
    AND e.workspace_id=${scope.workspaceId}::uuid AND e.business_account_id=${scope.wabaId}
    AND e.phone_number_id=${scope.phoneNumberId} AND e.kind='message' AND w.status='active' AND w.slug=${workspaceSlug} FOR UPDATE OF e`;
  if (!capture) throw new WhatsAppDirectHold('DIRECT_CAPTURE_SCOPE_MISMATCH');
  if (normalizedMedia && !verifiesNormalizedWhatsAppMedia(normalizedMedia,scope,captureId,capture.payload)) throw new WhatsAppDirectHold('DIRECT_MEDIA_PROOF_MISMATCH');
  const payload = capture.payload as { message?: Record<string,unknown> };
  const normalized = normalizeCapturedWhatsAppText(normalizedMedia
    ? { ...payload, message: { ...payload.message, type: 'text', text: { body: normalizedMedia.text } } } : capture.payload);
  if ('held' in normalized) throw new WhatsAppDirectHold(normalized.held);
  if ((capture.payload as { message?: { id?: string } }).message?.id !== capture.message_id) throw new WhatsAppDirectHold('DIRECT_CAPTURE_ID_MISMATCH');
  const identity = await new PostgresWhatsAppScopedIdentity(db).resolveIncoming(scope, captureId);
  if (!identity) throw new WhatsAppDirectHold('DIRECT_IDENTITY_UNRESOLVED');
  const [contact] = await db<Contact[]>`SELECT * FROM public.contacts WHERE id=${identity.contactId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (!contact) throw new WhatsAppDirectHold('DIRECT_CONTACT_UNAVAILABLE');
  const participant = tester7602();
  if (participant) {
    if (identity.contactId !== isolated7602.contactId || identity.canonicalThreadId !== isolated7602.threadId
      || contact.phone !== isolated7602.internalKey || participant !== '+' + identity.senderId)
      throw new WhatsAppDirectHold('PILOT_SCOPE_DENIED');
    // In-memory envelope only. Persistence always uses the pinned contact ID.
    contact.phone = participant;
  }
  if (pilotDeployment() && (contact.phone !== '+' + identity.senderId
    || !await pilotOwnershipReady(db, process.env, identity.senderId))) throw new WhatsAppDirectHold('PILOT_SCOPE_DENIED');
  let conversationId: string;
  if (capture.direct_batch_id) {
    const [prior] = await db<Array<{ id: string }>>`SELECT c.id FROM public.inbound_batches b JOIN public.conversations c ON c.id=b.conversation_id
      WHERE b.id=${capture.direct_batch_id}::uuid AND c.channel_thread_id=${identity.canonicalThreadId}::uuid AND c.contact_id=${identity.contactId}::uuid`;
    if (!prior) throw new WhatsAppDirectHold('DIRECT_BATCH_SCOPE_MISMATCH');
    conversationId = prior.id;
  } else {
    const [open] = await db<Array<{ id: string; channel_thread_id: string | null }>>`SELECT id,channel_thread_id FROM public.conversations
      WHERE contact_id=${identity.contactId}::uuid AND channel='whatsapp' AND status='open' FOR UPDATE`;
    if (open && open.channel_thread_id !== identity.canonicalThreadId) throw new WhatsAppDirectHold('DIRECT_THREAD_CONFLICT');
    conversationId = open?.id ?? (await getOrCreateOpenConversation(identity.contactId, 'whatsapp', { db, channel_thread_id: identity.canonicalThreadId })).id;
  }
  if(!await isPilotConversationAllowed(db,{workspaceId:scope.workspaceId,contactId:identity.contactId,conversationId},identity.senderId,'turn')) throw new WhatsAppDirectHold('PILOT_SCOPE_DENIED');
  return { capture, normalized, identity, contact, thread_id: identity.canonicalThreadId, conversation_id: conversationId };
}

/** Runs before the first legacy mutation, on the caller's ingestion transaction. */
export async function assertLegacyWhatsAppIngressOwnership(db: DbClient, input: {
  workspaceSlug: string; integrationId: string; externalConversationId: string; rawNumber: unknown;
}): Promise<void> {
  const rawNumber = typeof input.rawNumber === 'string' && input.rawNumber.trim() ? input.rawNumber.trim() : null;
  const [bound] = await db<Array<{ bot_phone_number_id: string }>>`SELECT a.bot_phone_number_id FROM public.channel_thread_aliases a
    JOIN public.channel_account_thread_bindings b ON b.canonical_thread_id=a.canonical_thread_id
      AND b.workspace_id=a.workspace_id AND b.integration_id=a.integration_id AND b.bot_phone_number_id=a.bot_phone_number_id
    JOIN public.workspaces w ON w.id=b.workspace_id WHERE w.slug=${input.workspaceSlug}
      AND a.provider='botpress' AND a.integration_id=${input.integrationId}
      AND a.external_conversation_id=${input.externalConversationId}`;
  if (bound && rawNumber && bound.bot_phone_number_id !== rawNumber) throw new WhatsAppDirectHold('LEGACY_ACCOUNT_MISMATCH');
  let number = bound?.bot_phone_number_id ?? rawNumber;
  if (!number) {
    // A new provider conversation may have no alias yet. The integration's
    // verified business bindings are proof; the customer's phone is never proof.
    const bindings = await db<Array<{ bot_phone_number_id: string; migrated: boolean }>>`
      SELECT DISTINCT b.bot_phone_number_id, EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history h
        WHERE h.workspace_id=b.workspace_id AND h.phone_number_id=b.bot_phone_number_id) AS migrated
      FROM public.channel_account_thread_bindings b JOIN public.workspaces w ON w.id=b.workspace_id
      WHERE w.slug=${input.workspaceSlug} AND b.provider='botpress' AND b.channel='whatsapp'
        AND b.integration_id=${input.integrationId}`;
    if (bindings.length > 1 && bindings.some(binding => binding.migrated)) throw new WhatsAppDirectHold('LEGACY_ACCOUNT_AMBIGUOUS');
    if (bindings.length !== 1) return; // No migrated business identity: retain legacy behavior.
    number = bindings[0].bot_phone_number_id;
  }
  const routes = await db<Array<{ owner: string }>>`SELECT r.owner FROM public.workspaces w CROSS JOIN LATERAL
    studyx_private.whatsapp_route_ingress_lock(w.id,${number}) r WHERE w.slug=${input.workspaceSlug}`;
  const [history] = await db<Array<{ found: boolean }>>`SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history h
    JOIN public.workspaces w ON w.id=h.workspace_id WHERE w.slug=${input.workspaceSlug} AND h.phone_number_id=${number}) AS found`;
  if (routes.length > 1 || routes.some(r => r.owner !== 'botpress') || (!routes.length && history?.found)) {
    throw new WhatsAppDirectHold('LEGACY_ROUTE_NOT_OWNED');
  }
}
