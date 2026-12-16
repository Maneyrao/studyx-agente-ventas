import { isolated7602, tester7602 } from '../domain/pilot-7602-commerce';
import { callDestinationQuoteContainsPhoneV1, callDestinationWithinVerifiedCountryV1 } from '@/shared/conversation/call-destination';
import { jsonbParam } from '@/lib/db/json';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { loadWhatsAppPilotScope, inspectWhatsAppPilotScope, isWhatsAppPilotAllowed, type WhatsAppPilotEffect } from '../domain/whatsapp-pilot-policy';
import { pilotDeployment } from '../domain/pilot-7602';
import { ownsPrivate7602Operation, pilotOwnershipReady } from './pilot-7602-ownership';
import { loadDeploymentLine } from '../domain/deployment-line';
/** Signed, persisted ingress proves the participant; caller-supplied IDs cannot grant permission. */
export async function isPilotCaptureAllowed(db: DbClient, scope: WhatsAppScope, captureId: string, effect: WhatsAppPilotEffect = 'turn'): Promise<boolean> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return false;
  const policy = loadWhatsAppPilotScope();
  const rows = await db<{ sender: string }[]>`SELECT payload#>>'{message,from}' AS sender FROM studyx_private.whatsapp_webhook_inbox i
 WHERE id=${captureId}::uuid AND workspace_id=${scope.workspaceId}::uuid AND business_account_id=${scope.wabaId}
 AND phone_number_id=${scope.phoneNumberId} AND kind='message' AND i.public_capture=${!!policy && 'mode' in policy} AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=i.workspace_id AND r.waba_id=i.business_account_id AND r.phone_number_id=i.phone_number_id AND r.owner='meta') AND pilot_quarantined_at IS NULL AND pilot_eligible_at IS NOT NULL`;
  if (rows.length !== 1 || !isWhatsAppPilotAllowed(scope, rows[0].sender, rows[0].sender, effect)) return false;
  return !pilotDeployment() || pilotOwnershipReady(db, process.env, rows[0].sender);
}
export async function isPilotConversationAllowed(db: DbClient, input: { workspaceId: string; contactId: string; conversationId: string },
  destination: unknown, effect: WhatsAppPilotEffect): Promise<boolean> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return false;
  if (pilotDeployment() && process.env.STUDYX_7602_E2E_ENABLED === 'true') {
    const tester = tester7602();
    if (!tester || input.contactId !== isolated7602.contactId || input.workspaceId !== isolated7602.workspaceId
      || !isWhatsAppPilotAllowed(isolated7602, tester, destination, effect)
      || !await pilotOwnershipReady(db)) return false;
    const [match] = await db`SELECT id FROM conversations WHERE id=${input.conversationId}::uuid
      AND contact_id=${isolated7602.contactId}::uuid AND channel_thread_id=${isolated7602.threadId}::uuid`;
    return !!match;
  }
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

// A one-call override is never a new WhatsApp identity. request-call validates consent
// and freezes the exact inbound evidence, which is unique to this reservation.
export async function isDirectCallDestinationAllowed(db: DbClient,
  input: { workspaceId: string; contactId: string; conversationId: string }, destination: string, callId: string): Promise<boolean> {
  if (await isPilotConversationAllowed(db, input, destination, 'call')) return true;
  const policy = loadWhatsAppPilotScope();
  if (!policy || !('mode' in policy) || !policy.allowedEffects.includes('call')) return false;
  const [proof] = await db<{ phone: string; content: string }[]>`
    SELECT c.phone, m.content FROM call_sessions cs
    JOIN contacts c ON c.id=cs.contact_id AND c.deleted_at IS NULL
    JOIN messages m ON m.id=cs.destination_source_message_id AND m.direction='inbound'
      AND m.contact_id=cs.contact_id AND m.conversation_id=cs.conversation_id
    WHERE cs.id=${callId}::uuid AND cs.workspace_id=${input.workspaceId}::uuid
      AND cs.contact_id=${input.contactId}::uuid AND cs.conversation_id=${input.conversationId}::uuid
      AND cs.destination_phone_e164=${destination} AND cs.consent_source_message_id IS NOT NULL
      AND cs.status IN ('requested','dispatching') AND cs.pilot_quarantined_at IS NULL`;
  return !!proof && typeof proof.content === 'string'
    && callDestinationWithinVerifiedCountryV1(destination, proof.phone)
    && callDestinationQuoteContainsPhoneV1(proof.content, destination, proof.phone)
    && isPilotConversationAllowed(db, input, proof.phone, 'call');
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
  if (pilotDeployment() && process.env.STUDYX_7602_E2E_ENABLED === 'true'
    && (!tester7602() || input.workspaceId !== isolated7602.workspaceId || input.contactId !== isolated7602.contactId)) return false;
  const rows = await db<{conversation_id:string;phone:string;provider:string|null;scope_workspace:string|null;owner:string|null;migrated:boolean;binding_workspace:string|null;binding_verified:boolean;independent:boolean;meta_origin:boolean}[]>`
 SELECT c.id AS conversation_id,co.phone,t.provider,si.workspace_id AS scope_workspace,r.owner,binding.workspace_id AS binding_workspace,
 (binding.workspace_id=w.id AND binding.provider=t.provider AND binding.integration_id=t.integration_id) AS binding_verified,
 (EXISTS(SELECT 1 FROM conversation_sales_context_states_v1 business WHERE business.workspace_id=w.id AND business.contact_id=c.contact_id AND business.conversation_id=c.id)
 OR EXISTS(SELECT 1 FROM call_sessions cs WHERE cs.workspace_id=w.id AND cs.contact_id=c.contact_id AND cs.conversation_id=c.id AND cs.provider IN ('retell','telegram_sandbox'))
 OR (wc.contact_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspace_contacts other WHERE other.contact_id=c.contact_id AND other.workspace_id<>w.id AND other.lifecycle_status='active')
   AND EXISTS(SELECT 1 FROM messages m JOIN channel_events e ON e.id=m.source_event_id AND e.contact_id=m.contact_id AND e.channel_thread_id=t.id AND e.integration_id=t.integration_id
     WHERE m.conversation_id=c.id AND m.contact_id=c.contact_id AND e.status='processed' AND e.provider IN ('botpress','botpress_emulator','telegram_sandbox')))) AS independent,
 EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i WHERE i.workspace_id=w.id AND i.kind='message' AND i.payload#>>'{message,from}'=ltrim(co.phone,'+')) AS meta_origin,
 EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history h WHERE h.workspace_id=w.id AND h.phone_number_id=coalesce(binding.bot_phone_number_id,t.metadata->>'bot_phone_number_id')) AS migrated
 FROM conversations c JOIN contacts co ON co.id=c.contact_id AND co.deleted_at IS NULL AND co.lifecycle_status='active'
 JOIN workspaces w ON w.id=${input.workspaceId}::uuid AND w.status='active'
 LEFT JOIN workspace_contacts wc ON wc.contact_id=co.id AND wc.workspace_id=w.id AND wc.lifecycle_status='active'
 LEFT JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id AND t.unusable_at IS NULL
 LEFT JOIN channel_account_thread_bindings binding ON binding.canonical_thread_id=t.id AND binding.contact_id=c.contact_id
 LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
 LEFT JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 WHERE c.contact_id=${input.contactId}::uuid AND (${input.conversationId}::uuid IS NULL OR c.id=${input.conversationId}::uuid)`;
  if(rows.length!==1)return false;
  const row=rows[0];
  if(row.binding_workspace && row.binding_workspace!==input.workspaceId || row.scope_workspace && row.scope_workspace!==input.workspaceId)return false;
  if(row.owner==='meta')return (input.conversationId!==null || effect==='projection') && isPilotConversationAllowed(db,{...input,conversationId:row.conversation_id},tester7602() ?? row.phone,effect);
  if(row.owner==='botpress' && row.scope_workspace===input.workspaceId)return true;
  if(row.scope_workspace || row.owner || row.migrated || row.meta_origin || row.provider==='whatsapp_cloud')return false;
  return !!row.binding_verified || row.independent;

}

/**
 * C-01: a configured-but-broken pilot scope means "nobody is known to be allowed", not "everybody is denied".
 * While it is broken, no paid-sale effect (payment, alta, post-sale notice, projection) may be quarantined: the
 * quarantine is not reversible without SQL and the person already paid. Callers leave the work pending (it is retried
 * when the config is fixed). `loadWhatsAppPilotScope` logs `config.invalid` once per reason.
 */
export function isPilotScopeConfigInvalid(): boolean {
  loadWhatsAppPilotScope();
  return inspectWhatsAppPilotScope().status === 'invalid';
}

/** Quarantine only proven Meta work before attempts; in-flight/uncertain ledgers stay intact. */
export async function quarantinePilotEffectQueue(db: DbClient, effect: 'enrollment' | 'projection' | 'post_sale' | 'followup'): Promise<void> {
  // The private pilot checks each individual operation. Never quarantine a
  // queue of unrelated contacts as a side effect of serving this tester.
  if (pilotDeployment()) return;
  // Paid-sale effects only: commercial follow-ups/calls keep failing closed (nobody is waiting on them having paid).
  if (effect !== 'followup' && isPilotScopeConfigInvalid()) return;
  const scope = loadWhatsAppPilotScope();
  const policy = scope;
  const workspaceSlug = process.env.BUSINESS_WORKSPACE_SLUG?.trim()||null;
  if(!scope && !workspaceSlug)return;
  const workspaceId = workspaceSlug ? null : scope?.workspaceId ?? null;
  // Rows of another line sharing this workspace are never this deployment's to hold or release.
  const line = loadDeploymentLine();
  const phoneNumberId = line.phoneNumberId ?? scope?.phoneNumberId ?? null;
  if(effect==='enrollment' || effect==='post_sale'){
    const payments=effect==='enrollment'
      ? await db<{id:string;workspace_id:string;contact_id:string}[]>`SELECT p.id,p.workspace_id,p.contact_id FROM payments p JOIN fulfillment_jobs j ON j.payment_id=p.id WHERE j.pilot_quarantined_at IS NULL AND j.status IN ('pending','failed_retryable','leased') AND p.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND studyx_private.whatsapp_line_owns(p.workspace_id,p.contact_id,p.source_conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)`
      : await db<{id:string;workspace_id:string;contact_id:string}[]>`SELECT p.id,p.workspace_id,p.contact_id FROM payments p JOIN post_sale_notifications j ON j.payment_id=p.id WHERE j.pilot_quarantined_at IS NULL AND j.status IN ('pending','dispatched','processing','queued','ambiguous') AND p.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND studyx_private.whatsapp_line_owns(p.workspace_id,p.contact_id,p.source_conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)`;
    for(const p of payments)if(!await isPilotPaymentEffectAllowed(db,{paymentId:p.id,workspaceId:p.workspace_id,contactId:p.contact_id},effect)){
      if(effect==='enrollment')await db`UPDATE fulfillment_jobs SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE payment_id=${p.id}::uuid`;
      else await db`UPDATE post_sale_notifications SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE payment_id=${p.id}::uuid`;
    }
  }
  if (effect === 'enrollment') await db`UPDATE fulfillment_jobs j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM payments p,conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.payment_id=p.id AND (p.source_conversation_id IS NULL OR c.id=p.source_conversation_id) AND c.contact_id=p.contact_id AND si.canonical_thread_id=c.channel_thread_id
 AND si.contact_id=p.contact_id AND si.workspace_id=p.workspace_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.status IN ('pending','failed_retryable','leased')
 AND (p.source_conversation_id IS NULL OR NOT studyx_private.whatsapp_pilot_conversation_allowed(p.workspace_id,p.contact_id,c.id,${jsonbParam(db,policy)},'enrollment'))`;
  if(effect==='projection'){
    const rows=await db<{id:string;workspace_id:string;projection_key:string;spreadsheet_id:string;tab_name:string;row_number:number}[]>`SELECT id,workspace_id,projection_key,spreadsheet_id,tab_name,row_number FROM sheet_projection_rows WHERE pilot_quarantined_at IS NULL AND state IN ('pending','leased','failed_retryable') AND workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
 AND (${line.phoneNumberId}::text IS NULL OR CASE WHEN projection_type='lead' AND split_part(projection_key,':',3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN studyx_private.whatsapp_line_owns(workspace_id,split_part(projection_key,':',3)::uuid,NULL,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean) ELSE true END)`;
    for(const row of rows){const contactId=row.projection_key.split(':')[2];if(contactId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(contactId))await isPilotProjectionEffectAllowed(db,{projectionRowId:row.id,workspaceId:row.workspace_id,contactId,spreadsheetId:row.spreadsheet_id,tabName:row.tab_name,rowNumber:row.row_number});}
  }
  if (effect === 'projection') await db`UPDATE sheet_projection_rows j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.projection_key='lead:'||si.workspace_id::text||':'||si.contact_id::text AND j.workspace_id=si.workspace_id
 AND c.channel_thread_id=si.canonical_thread_id AND c.contact_id=si.contact_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.state IN ('pending','failed_retryable','leased')
 AND NOT studyx_private.whatsapp_pilot_conversation_allowed(si.workspace_id,si.contact_id,c.id,${jsonbParam(db,policy)},'projection')`;
  if (effect === 'post_sale') await db`UPDATE post_sale_notifications j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
 FROM payments p,conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
 WHERE j.payment_id=p.id AND (p.source_conversation_id IS NULL OR c.id=p.source_conversation_id) AND c.contact_id=p.contact_id AND si.canonical_thread_id=c.channel_thread_id
 AND si.contact_id=p.contact_id AND si.workspace_id=p.workspace_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 AND r.owner='meta' AND r.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug})) AND (${phoneNumberId}::text IS NULL OR r.phone_number_id=${phoneNumberId}) AND j.status IN ('pending','dispatched','processing','queued','ambiguous')
 AND (p.source_conversation_id IS NULL OR NOT studyx_private.whatsapp_pilot_conversation_allowed(p.workspace_id,p.contact_id,c.id,${jsonbParam(db,policy)},'post_sale'))`;
  if (effect === 'followup') {
    await db`UPDATE agent_a_chat_followups j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
   WHERE j.whatsapp_route->>'owner'='meta' AND j.state IN ('offered','scheduled','queued')
   AND studyx_private.whatsapp_line_owns(j.workspace_id,j.contact_id,j.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
   AND j.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(j.workspace_id,j.contact_id,j.conversation_id,${jsonbParam(db,policy)},'followup')`;
    await db`UPDATE retell_followup_requests j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
   FROM call_sessions c WHERE c.id=j.call_id AND j.whatsapp_route->>'owner'='meta' AND j.appointment_state IN ('planned','queued','reminded','reserved')
   AND studyx_private.whatsapp_line_owns(j.workspace_id,j.contact_id,c.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
   AND j.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(j.workspace_id,j.contact_id,c.conversation_id,${jsonbParam(db,policy)},'followup')`;
    await db`UPDATE course_bonus_followups j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
   FROM promotion_offers o WHERE o.id=j.offer_id AND j.whatsapp_route->>'owner'='meta' AND j.status IN ('pending','processing','ambiguous')
   AND studyx_private.whatsapp_line_owns(o.workspace_id,o.contact_id,o.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
   AND o.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(o.workspace_id,o.contact_id,o.conversation_id,${jsonbParam(db,policy)},'followup')`;
    // A quarantined follow-up that was queued on the lane must not leave a live system job behind.
    await db`SELECT studyx_private.course_bonus_lane_settle(coalesce(array_agg(j.id),'{}'::uuid[]),'PILOT_SCOPE_DENIED') FROM course_bonus_followups j
   WHERE j.pilot_quarantined_at IS NOT NULL AND j.status='ambiguous' AND j.terminal_reason='COURSE_BONUS_LANE_QUEUED'`;
    await db`UPDATE call_sessions j SET pilot_quarantined_at=coalesce(j.pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED'
     FROM conversations c,studyx_private.whatsapp_scoped_identities si,studyx_private.whatsapp_routes r
     WHERE c.id=j.conversation_id AND c.contact_id=j.contact_id AND si.canonical_thread_id=c.channel_thread_id AND si.contact_id=j.contact_id
     AND si.workspace_id=j.workspace_id AND r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
     AND r.owner='meta' AND j.workspace_id=coalesce(${workspaceId}::uuid,(SELECT id FROM workspaces WHERE slug=${workspaceSlug}))
     AND studyx_private.whatsapp_line_owns(j.workspace_id,j.contact_id,j.conversation_id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean)
   AND NOT studyx_private.whatsapp_pilot_conversation_allowed(j.workspace_id,j.contact_id,c.id,${jsonbParam(db,policy)},CASE WHEN j.status IN ('completed','failed','no_answer','timed_out','cancelled') THEN 'followup' ELSE 'call' END)`;
  }

}


/** Effect quarantine survives provider ownership changes and old consumer snapshots. */
export async function isPilotOutboundQuarantined(db:DbClient,input:{workspaceId:string;contactId:string;idempotencyKey:string}):Promise<boolean>{
 if(!/^(?:call-appointment:|agent-a-chat-followup:|course-bonus-followup:|post-call:)/u.test(input.idempotencyKey))return false;
 await quarantinePilotEffectQueue(db,'followup');
 const [row]=await db<{held:boolean}[]>`SELECT EXISTS(SELECT 1 FROM agent_a_chat_followups j WHERE j.workspace_id=${input.workspaceId}::uuid AND j.contact_id=${input.contactId}::uuid AND 'agent-a-chat-followup:'||j.id::text=${input.idempotencyKey} AND j.pilot_quarantined_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM retell_followup_requests j WHERE j.workspace_id=${input.workspaceId}::uuid AND j.contact_id=${input.contactId}::uuid AND 'call-appointment:'||j.id::text||':'||j.appointment_revision::text=${input.idempotencyKey} AND j.pilot_quarantined_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM course_bonus_followups j JOIN promotion_offers o ON o.id=j.offer_id WHERE o.workspace_id=${input.workspaceId}::uuid AND o.contact_id=${input.contactId}::uuid AND 'course-bonus-followup:'||j.id::text=${input.idempotencyKey} AND j.pilot_quarantined_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM call_sessions j WHERE j.workspace_id=${input.workspaceId}::uuid AND j.contact_id=${input.contactId}::uuid AND 'post-call:'||j.id::text=${input.idempotencyKey} AND j.pilot_quarantined_at IS NOT NULL) AS held`;
 return row?.held!==false;
}

/** Existing financial obligations with no chat origin retain their independent contract.
 * This capability cannot authorize creation from a turn or infer a transport from Stripe. */
export async function isPilotPaymentEffectAllowed(db:DbClient,input:{paymentId:string;workspaceId:string;contactId:string},effect:'payment'|'enrollment'|'post_sale'):Promise<boolean>{
 if (pilotDeployment() && (input.contactId !== isolated7602.contactId || input.workspaceId !== isolated7602.workspaceId
    || !await ownsPrivate7602Operation(db, input.paymentId, 'payment'))) return false;
 const [p]=await db<{source_conversation_id:string|null;held:boolean;meta_origin:boolean;financial_source_verified:boolean}[]>`SELECT p.source_conversation_id,p.pilot_quarantined_at IS NOT NULL AS held,
 EXISTS(SELECT 1 FROM conversations source JOIN workspace_contacts wc ON wc.workspace_id=p.workspace_id AND wc.contact_id=source.contact_id AND wc.lifecycle_status='active'
   WHERE source.id=p.source_conversation_id AND source.contact_id=p.contact_id
   AND NOT EXISTS(SELECT 1 FROM channel_account_thread_bindings binding WHERE binding.canonical_thread_id=source.channel_thread_id AND binding.contact_id=source.contact_id AND binding.workspace_id<>p.workspace_id)
   AND NOT EXISTS(SELECT 1 FROM conversation_sales_context_states_v1 business WHERE business.conversation_id=source.id AND business.contact_id=source.contact_id AND business.workspace_id IS DISTINCT FROM p.workspace_id)
   AND NOT EXISTS(SELECT 1 FROM call_sessions cs WHERE cs.conversation_id=source.id AND cs.contact_id=source.contact_id AND cs.workspace_id IS DISTINCT FROM p.workspace_id)
   AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.canonical_thread_id=source.channel_thread_id AND si.contact_id=source.contact_id AND si.workspace_id<>p.workspace_id)) AS financial_source_verified,
 (EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.workspace_id=p.workspace_id AND si.contact_id=p.contact_id)
 OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i JOIN studyx_private.whatsapp_routes r ON r.workspace_id=i.workspace_id AND r.waba_id=i.business_account_id AND r.phone_number_id=i.phone_number_id
   WHERE i.workspace_id=p.workspace_id AND i.kind='message' AND i.payload#>>'{message,from}'=ltrim(co.phone,'+') AND r.owner IN ('meta','paused'))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id JOIN workspace_contacts wc ON wc.contact_id=c.contact_id AND wc.workspace_id=p.workspace_id
   LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
   WHERE c.contact_id=p.contact_id AND t.provider='whatsapp_cloud' AND (si.workspace_id IS NULL OR si.workspace_id=p.workspace_id))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id
   JOIN studyx_private.whatsapp_route_history h ON h.workspace_id=p.workspace_id AND h.phone_number_id=t.metadata->>'bot_phone_number_id'
   WHERE c.contact_id=p.contact_id)) AS meta_origin
 FROM payments p JOIN contacts co ON co.id=p.contact_id AND co.deleted_at IS NULL
 JOIN workspaces w ON w.id=p.workspace_id AND w.status='active'
 JOIN offerings o ON o.id=p.offering_id AND o.workspace_id=p.workspace_id
 WHERE p.id=${input.paymentId}::uuid AND p.workspace_id=${input.workspaceId}::uuid AND p.contact_id=${input.contactId}::uuid`;
 if(!p || p.held)return false;
 if(p.source_conversation_id!==null){
   if(await isPilotEffectAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:p.source_conversation_id},effect))return true;
   if(!p.meta_origin && p.financial_source_verified)return true;
 }else if(!p.meta_origin)return true;
 if(isPilotScopeConfigInvalid())return false;
 await db`UPDATE payments SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${input.paymentId}::uuid`;
 if(effect==='enrollment')await db`UPDATE fulfillment_jobs SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE payment_id=${input.paymentId}::uuid`;
 if(effect==='post_sale')await db`UPDATE post_sale_notifications SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE payment_id=${input.paymentId}::uuid`;
 return false;
}

/** Revalidates one existing CRM row and its frozen target; never creates a Meta action. */
export async function isPilotProjectionEffectAllowed(db:DbClient,input:{projectionRowId:string;workspaceId:string;contactId:string;spreadsheetId:string;tabName:string;rowNumber:number}):Promise<boolean>{
 if (pilotDeployment() && (!tester7602() || input.contactId !== isolated7602.contactId
    || input.spreadsheetId !== process.env.GOOGLE_SHEETS_SPREADSHEET_ID || input.tabName !== 'Piloto 7602'
    || !await pilotOwnershipReady(db))) return false;
 const [row]=await db<{source_key:string|null;held:boolean;meta_origin:boolean}[]>`SELECT j.source_key,j.pilot_quarantined_at IS NOT NULL AS held,
 (EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.workspace_id=j.workspace_id AND si.contact_id=co.id)
 OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i WHERE i.workspace_id=j.workspace_id AND i.kind='message' AND i.payload#>>'{message,from}'=ltrim(co.phone,'+'))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id JOIN workspace_contacts wc ON wc.contact_id=c.contact_id AND wc.workspace_id=j.workspace_id
  LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
  WHERE c.contact_id=co.id AND t.provider='whatsapp_cloud' AND (si.workspace_id IS NULL OR si.workspace_id=j.workspace_id))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id JOIN studyx_private.whatsapp_route_history h ON h.workspace_id=j.workspace_id AND h.phone_number_id=t.metadata->>'bot_phone_number_id' WHERE c.contact_id=co.id)) AS meta_origin
 FROM sheet_projection_rows j JOIN contacts co ON co.id=${input.contactId}::uuid AND co.deleted_at IS NULL
 JOIN workspaces w ON w.id=j.workspace_id AND w.status='active'
 WHERE j.id=${input.projectionRowId}::uuid AND j.workspace_id=${input.workspaceId}::uuid AND j.projection_key='lead:'||j.workspace_id::text||':'||co.id::text
 AND j.spreadsheet_id=${input.spreadsheetId} AND j.tab_name=${input.tabName} AND j.row_number=${input.rowNumber}`;
 if(!row || row.held)return false;
 let allowed=false;
 if(row.source_key){
   const source=row.source_key.match(/^(agent-a-turn|retell-call):([0-9a-f-]{36})$/u);
   if(source){
     const origins=source[1]==='agent-a-turn'
       ? await db<{conversation_id:string}[]>`SELECT conversation_id FROM messages WHERE id=${source[2]}::uuid AND contact_id=${input.contactId}::uuid`
       : await db<{conversation_id:string}[]>`SELECT conversation_id FROM call_sessions WHERE id=${source[2]}::uuid AND workspace_id=${input.workspaceId}::uuid AND contact_id=${input.contactId}::uuid AND pilot_quarantined_at IS NULL`;
     allowed=origins.length===1 && await isPilotEffectAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:origins[0].conversation_id},'projection');
   }
 }else allowed=!row.meta_origin || await isPilotEffectAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:null},'projection');
 if(!allowed&&isPilotScopeConfigInvalid())return false;
 if(!allowed)await db`UPDATE sheet_projection_rows SET pilot_quarantined_at=coalesce(pilot_quarantined_at,clock_timestamp()),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${input.projectionRowId}::uuid`;
 return allowed;
}

/** An explicitly invoked financial reservation API can exist independently of chat.
 * Turn callers always supply the real conversation and never use this boundary. */
export async function isPilotFinancialReservationAllowed(db:DbClient,input:{workspaceId:string;contactId:string;conversationId:string|null;offeringId:string}):Promise<boolean>{
 if (pilotDeployment() && (!tester7602() || !input.conversationId || input.contactId !== isolated7602.contactId)) return false;
 if(input.conversationId!==null)return isPilotEffectAllowed(db,input as {workspaceId:string;contactId:string;conversationId:string},'payment');
 const [row]=await db<{allowed:boolean}[]>`SELECT NOT (
 EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.workspace_id=w.id AND si.contact_id=co.id)
 OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox i WHERE i.workspace_id=w.id AND i.kind='message' AND i.payload#>>'{message,from}'=ltrim(co.phone,'+'))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id JOIN workspace_contacts wc ON wc.contact_id=c.contact_id AND wc.workspace_id=w.id
   LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=t.id AND si.contact_id=c.contact_id
   WHERE c.contact_id=co.id AND t.provider='whatsapp_cloud' AND (si.workspace_id IS NULL OR si.workspace_id=w.id))
 OR EXISTS(SELECT 1 FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id AND t.contact_id=c.contact_id JOIN studyx_private.whatsapp_route_history h ON h.workspace_id=w.id AND h.phone_number_id=t.metadata->>'bot_phone_number_id' WHERE c.contact_id=co.id)) AS allowed
 FROM workspaces w JOIN contacts co ON co.id=${input.contactId}::uuid AND co.deleted_at IS NULL AND co.lifecycle_status='active'
 JOIN offerings o ON o.id=${input.offeringId}::uuid AND o.workspace_id=w.id AND o.status='active'
 WHERE w.id=${input.workspaceId}::uuid AND w.status='active'`;
 return row?.allowed===true;
}
