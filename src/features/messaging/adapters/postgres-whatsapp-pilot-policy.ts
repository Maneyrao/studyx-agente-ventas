import { loadBusinessWorkspaceConfig } from '@/lib/config';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { isWhatsAppPilotAllowed, type WhatsAppPilotEffect } from '../domain/whatsapp-pilot-policy';
/** Signed, persisted ingress proves the participant; caller-supplied IDs cannot grant permission. */
export async function isPilotCaptureAllowed(db: DbClient, scope: WhatsAppScope, captureId: string, effect: WhatsAppPilotEffect = 'turn'): Promise<boolean> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return false;
  const rows = await db<{ sender: string }[]>`SELECT payload#>>'{message,from}' AS sender FROM studyx_private.whatsapp_webhook_inbox i
 WHERE id=${captureId}::uuid AND workspace_id=${scope.workspaceId}::uuid AND business_account_id=${scope.wabaId}
 AND phone_number_id=${scope.phoneNumberId} AND kind='message' AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=i.workspace_id AND r.waba_id=i.business_account_id AND r.phone_number_id=i.phone_number_id AND r.owner='meta') AND pilot_quarantined_at IS NULL AND pilot_eligible_at IS NOT NULL`;
  return rows.length === 1 && isWhatsAppPilotAllowed(scope, rows[0].sender, rows[0].sender, effect);
}
export async function isPilotConversationAllowed(db: DbClient, input: { workspaceId: string; contactId: string; conversationId: string },
  destination: unknown, effect: WhatsAppPilotEffect): Promise<boolean> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return false;
  const rows = await db<{ workspace_id: string; waba_id: string; phone_number_id: string; sender_id: string }[]>`
 SELECT si.workspace_id,si.waba_id,si.phone_number_id,si.sender_id FROM conversations c
 JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id AND r.owner='meta'
 JOIN workspaces w ON w.id=si.workspace_id AND w.status='active'
 JOIN workspace_contacts wc ON wc.workspace_id=si.workspace_id AND wc.contact_id=si.contact_id AND wc.lifecycle_status='active'
 JOIN contacts contact ON contact.id=si.contact_id AND contact.deleted_at IS NULL AND regexp_replace(contact.phone,'^\\+','')=si.sender_id
 WHERE c.id=${input.conversationId}::uuid AND c.contact_id=${input.contactId}::uuid AND si.workspace_id=${input.workspaceId}::uuid`;
  if (rows.length !== 1) return false;
  const row = rows[0]; return isWhatsAppPilotAllowed({ workspaceId: row.workspace_id, wabaId: row.waba_id, phoneNumberId: row.phone_number_id }, row.sender_id, destination, effect);
}

/** Provider-boundary classification: unresolved migrated identity never grants a legacy fallback. */
export async function inspectPilotConversation(db: DbClient, input: { workspaceId: string; contactId: string; conversationId: string }): Promise<'meta' | 'other' | 'ambiguous'> {
  const rows = await db<{ owner: string | null; provider: string }[]>`SELECT r.owner,t.provider FROM conversations c
 JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id
 LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
 LEFT JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 WHERE c.id=${input.conversationId}::uuid AND c.contact_id=${input.contactId}::uuid`;
  if (rows.length !== 1) return 'ambiguous';
  const row = rows[0]; if (row.owner === 'meta') return 'meta';
  if (row.owner === 'paused' || (!row.owner && row.provider === 'whatsapp_cloud')) return 'ambiguous';
  return 'other';
}

/** Non-Meta traffic retains its existing policy; ambiguous Meta identity never falls back. */
export async function isPilotEffectAllowed(db: DbClient, input: { workspaceId: string; contactId: string; conversationId: string | null }, effect: WhatsAppPilotEffect): Promise<boolean> {
  const rows = await db<{ conversation_id: string; phone: string }[]>`SELECT c.id AS conversation_id,co.phone FROM conversations c
 JOIN contacts co ON co.id=c.contact_id JOIN channel_threads t ON t.id=c.channel_thread_id
 LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
 LEFT JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 WHERE c.contact_id=${input.contactId}::uuid AND (${input.conversationId}::uuid IS NULL OR c.id=${input.conversationId}::uuid)
 AND (r.owner IN ('meta','paused') OR (r.owner IS NULL AND t.provider='whatsapp_cloud'))`;
  if (!rows.length) return true;
  return rows.length === 1 && isPilotConversationAllowed(db, { ...input, conversationId: rows[0].conversation_id }, rows[0].phone, effect);
}

/** Quarantine only proven Meta work before attempts; in-flight/uncertain ledgers stay intact. */
export async function quarantinePilotEffectQueue(db: DbClient, effect: 'enrollment' | 'projection' | 'post_sale' | 'followup'): Promise<void> {
  const { loadWhatsAppPilotScope } = await import('../domain/whatsapp-pilot-policy');
  const scope = loadWhatsAppPilotScope();
  const policy = JSON.stringify(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true' ? scope : null);
  const workspaceSlug = loadBusinessWorkspaceConfig().workspaceSlug;
  const workspaceId = scope?.workspaceId ?? null;
  const phoneNumberId = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID ?? scope?.phoneNumberId ?? null;
  if (effect === 'enrollment') await db`UPDATE fulfillment_jobs j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM payments p,conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.payment_id=p.id AND c.id=p.source_conversation_id AND c.contact_id=p.contact_id AND si.canonical_thread_id=c.channel_thread_id
 AND si.contact_id=p.contact_id AND si.workspace_id=p.workspace_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.status IN ('pending','failed_retryable','leased')
 AND NOT studyx_private.whatsapp_pilot_conversation_allowed(p.workspace_id,p.contact_id,c.id,${policy}::jsonb,'enrollment')`;
  if (effect === 'projection') await db`UPDATE sheet_projection_rows j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.projection_key='lead:'||si.workspace_id::text||':'||si.contact_id::text AND j.workspace_id=si.workspace_id
 AND c.channel_thread_id=si.canonical_thread_id AND c.contact_id=si.contact_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.state IN ('pending','failed_retryable','leased')
 AND NOT studyx_private.whatsapp_pilot_conversation_allowed(si.workspace_id,si.contact_id,c.id,${policy}::jsonb,'projection')`;
  if (effect === 'post_sale') await db`UPDATE post_sale_notifications j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM payments p,conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.payment_id=p.id AND c.id=p.source_conversation_id AND c.contact_id=p.contact_id AND si.canonical_thread_id=c.channel_thread_id
 AND si.contact_id=p.contact_id AND si.workspace_id=p.workspace_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.status IN ('pending','dispatched','processing','ambiguous')
 AND NOT studyx_private.whatsapp_pilot_conversation_allowed(p.workspace_id,p.contact_id,c.id,${policy}::jsonb,'post_sale')`;
  if (effect === 'followup') {
    await db`UPDATE agent_a_chat_followups j SET state='blocked',result_reason='PILOT_SCOPE_DENIED'
   WHERE j.whatsapp_route->>'owner'='meta' AND j.state IN ('offered','scheduled') AND j.lease_token IS NULL AND j.delivery_id IS NULL
   AND j.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(j.workspace_id,j.contact_id,j.conversation_id,${policy}::jsonb,'followup')`;
    await db`UPDATE retell_followup_requests j SET appointment_state='blocked',appointment_reason='PILOT_SCOPE_DENIED'
   FROM call_sessions c WHERE c.id=j.call_id AND j.whatsapp_route->>'owner'='meta' AND j.appointment_state='planned'
   AND j.reminder_lease_until IS NULL AND j.reminder_delivery_id IS NULL
   AND j.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(j.workspace_id,j.contact_id,c.conversation_id,${policy}::jsonb,'followup')`;
    await db`UPDATE course_bonus_followups j SET status='cancelled',terminal_reason='PILOT_SCOPE_DENIED'
   FROM promotion_offers o WHERE o.id=j.offer_id AND j.whatsapp_route->>'owner'='meta' AND j.status='pending'
   AND j.claim_token IS NULL AND j.provider_event_id IS NULL AND j.schedule_attempt_count=0 AND j.attempt_count=0
   AND o.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(o.workspace_id,o.contact_id,o.conversation_id,${policy}::jsonb,'followup')`;
  }

}

