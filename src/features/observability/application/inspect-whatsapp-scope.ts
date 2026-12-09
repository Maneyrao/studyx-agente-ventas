import type postgres from 'postgres';
import {z} from 'zod';
import {loadWhatsAppStabilizationScope,matchesStabilizationParticipant} from '@/features/messaging/domain/whatsapp-stabilization-policy';
const schema=z.object({workspaceId:z.string().uuid(),wabaId:z.string().regex(/^\d+$/u),phoneNumberId:z.string().regex(/^\d+$/u),
 revision:z.number().int().positive(),from:z.string().datetime({offset:true}),until:z.string().datetime({offset:true}),
 captureId:z.string().uuid().optional(),decisionId:z.string().uuid().optional(),expectedCount:z.number().int().min(0).max(100).optional()}).strict();
export type WhatsAppInspectionInput=z.infer<typeof schema>;
export function parseWhatsAppInspectionInput(raw:unknown):WhatsAppInspectionInput {
 const input=schema.parse(raw),span=Date.parse(input.until)-Date.parse(input.from);
 if(span<=0||span>7*24*60*60*1000)throw new Error('DIAGNOSTIC_DATE_RANGE_MUST_BE_WITHIN_SEVEN_DAYS');
 if(input.captureId&&input.decisionId)throw new Error('DIAGNOSTIC_EXACTLY_ONE_OPERATION_ID');
 if(!!(input.captureId||input.decisionId)!==(input.expectedCount!==undefined))throw new Error('DIAGNOSTIC_OPERATION_REQUIRES_EXPECTED_COUNT');
 return input;
}
/** One read-only snapshot. Scope, revision, date range and timeouts are mandatory; output contains counts/codes/technical IDs only. */
export async function inspectWhatsAppScope(db:postgres.Sql,raw:WhatsAppInspectionInput,env=process.env) {
 const p=parseWhatsAppInspectionInput(raw),opening=loadWhatsAppStabilizationScope(env);
 return db.begin(async tx=>{
  await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
  await tx`SET LOCAL statement_timeout='3000ms'`;
  await tx`SET LOCAL lock_timeout='1000ms'`;
  const [route]=await tx<{owner:string;revision:string|number;uncertain:boolean}[]>`SELECT owner,revision,reservation_uncertain AS uncertain
    FROM studyx_private.whatsapp_routes WHERE workspace_id=${p.workspaceId}::uuid AND waba_id=${p.wabaId} AND phone_number_id=${p.phoneNumberId}`;
  if(!route||Number(route.revision)!==p.revision)throw new Error('DIAGNOSTIC_ROUTE_REVISION_MISMATCH');
  const conversations=tx`SELECT c.id,c.contact_id FROM conversations c JOIN studyx_private.whatsapp_scoped_identities si
    ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
    WHERE si.workspace_id=${p.workspaceId}::uuid AND si.waba_id=${p.wabaId} AND si.phone_number_id=${p.phoneNumberId}`;
  const captures=tx`SELECT i.* FROM studyx_private.whatsapp_webhook_inbox i WHERE i.workspace_id=${p.workspaceId}::uuid
    AND i.business_account_id=${p.wabaId} AND i.phone_number_id=${p.phoneNumberId} AND i.received_at>=${p.from}::timestamptz AND i.received_at<${p.until}::timestamptz`;
  const inbox=await tx`WITH captures AS (${captures}) SELECT kind,count(*)::int AS count,
    count(*) FILTER(WHERE direct_batch_id IS NULL AND kind='message')::int AS without_batch,
    count(*) FILTER(WHERE pilot_quarantined_at IS NOT NULL)::int AS quarantined,
    floor(extract(epoch FROM clock_timestamp()-min(received_at)))::int AS oldest_age_seconds
    FROM captures GROUP BY kind`;
  const jobs=await tx`WITH captures AS (${captures}) SELECT j.state,j.settlement_kind,
    CASE WHEN j.last_reason_code~'^[A-Z][A-Z0-9_:]{0,119}$' THEN j.last_reason_code ELSE NULL END AS reason,
    count(*)::int AS count,max(j.failure_count)::int AS max_failures,
    count(*) FILTER(WHERE j.state<>'completed' AND j.last_reason_code IS NULL)::int AS without_reason
    FROM captures i JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=i.id GROUP BY 1,2,3`;
  const turns=await tx`WITH captures AS (${captures}) SELECT count(DISTINCT d.id)::int AS decisions,
    count(DISTINCT b.id) FILTER(WHERE b.state='abandoned')::int AS replaced_batches,
    count(DISTINCT b.id) FILTER(WHERE b.state='claimed' AND b.lease_until<clock_timestamp())::int AS expired_batch_leases
    FROM captures i LEFT JOIN inbound_batches b ON b.id=i.direct_batch_id LEFT JOIN messages m ON m.batch_id=b.id
    LEFT JOIN agent_decisions d ON d.turn_id=m.id`;
  const delivery=await tx`WITH chats AS (${conversations}) SELECT od.state,od.physical_send_state,count(*)::int AS count,
    count(*) FILTER(WHERE od.state='submitted')::int AS accepted_awaiting_receipt
    FROM outbound_deliveries od JOIN messages m ON m.id=od.message_id JOIN chats c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    WHERE m.created_at>=${p.from}::timestamptz AND m.created_at<${p.until}::timestamptz GROUP BY 1,2`;
  const partialDelivery=await tx`WITH chats AS (${conversations}),parts AS (
    SELECT d.id,count(*) AS total,count(*) FILTER(WHERE od.state='delivered') AS delivered
    FROM agent_decisions d JOIN messages m ON m.id=d.turn_id JOIN chats c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    JOIN agent_decision_outbound_parts p ON p.decision_id=d.id LEFT JOIN outbound_deliveries od ON od.message_id=p.message_id
    WHERE d.created_at>=${p.from}::timestamptz AND d.created_at<${p.until}::timestamptz GROUP BY d.id)
    SELECT count(*) FILTER(WHERE delivered>0 AND delivered<total)::int AS partial_decisions,
      count(*) FILTER(WHERE delivered=0)::int AS decisions_without_delivery FROM parts`;
  const calls=await tx`WITH chats AS (${conversations}) SELECT cs.status,count(*)::int AS count,
    count(*) FILTER(WHERE cs.requested_at<${opening?.enabledAt??p.until}::timestamptz)::int AS predates_stabilization,
    count(*) FILTER(WHERE cs.status='requested' AND cs.requested_at<clock_timestamp()-interval '3 minutes'
      AND cs.provider_call_id IS NULL AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents i
        WHERE i.logical_key='call:'||cs.id AND i.phase IN ('reserved','sending','uncertain')))::int AS expired_unattempted
    FROM call_sessions cs JOIN chats c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
    WHERE cs.requested_at>=${p.from}::timestamptz AND cs.requested_at<${p.until}::timestamptz GROUP BY 1`;
  const materials=await tx`WITH chats AS (${conversations}) SELECT d.status,count(*)::int AS count,
    count(*) FILTER(WHERE pdf.state='delivered' AND image.state IS DISTINCT FROM 'delivered')::int AS delivered_pdf_pending_image
    FROM course_program_deliveries d JOIN chats c ON c.id=d.conversation_id AND c.contact_id=d.contact_id
    LEFT JOIN outbound_deliveries pdf ON pdf.message_id=d.outbound_message_id
    LEFT JOIN outbound_deliveries image ON image.message_id=d.image_outbound_message_id
    WHERE d.workspace_id=${p.workspaceId}::uuid AND d.created_at>=${p.from}::timestamptz AND d.created_at<${p.until}::timestamptz GROUP BY 1`;
  const identities=await tx`WITH captures AS (${captures}) SELECT count(*) FILTER(WHERE i.kind='message' AND NOT EXISTS(
    SELECT 1 FROM studyx_private.whatsapp_scoped_identities si WHERE si.workspace_id=i.workspace_id AND si.waba_id=i.business_account_id
      AND si.phone_number_id=i.phone_number_id AND si.sender_id=i.payload#>>'{message,from}'))::int AS unresolved,
    count(*) FILTER(WHERE i.kind='message' AND i.payload#>>'{message,from}' IS NULL)::int AS missing_sender,
    count(*) FILTER(WHERE i.payload#>>'{message,type}' IN ('audio','image') AND i.pilot_quarantined_at IS NOT NULL)::int AS quarantined_media
    FROM captures i`;
  const crm=await tx`WITH chats AS (${conversations}) SELECT s.state,count(*)::int AS count,
    floor(extract(epoch FROM clock_timestamp()-min(s.updated_at)))::int AS oldest_age_seconds
    FROM sheet_projection_rows s WHERE s.workspace_id=${p.workspaceId}::uuid
    AND EXISTS(SELECT 1 FROM chats c WHERE s.projection_key='lead:'||${p.workspaceId}||':'||c.contact_id::text)
    AND s.updated_at>=${p.from}::timestamptz AND s.updated_at<${p.until}::timestamptz GROUP BY 1`;
  const memory=await tx`WITH chats AS (${conversations}) SELECT 'candidates' AS layer,j.status,count(*)::int AS count
    FROM agent_a_memory_projection_jobs j JOIN messages m ON m.id=j.turn_id JOIN chats c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    WHERE j.created_at>=${p.from}::timestamptz AND j.created_at<${p.until}::timestamptz GROUP BY j.status
    UNION ALL SELECT 'message_vectors',j.status,count(*)::int FROM embedding_jobs j JOIN messages m ON m.id=j.message_id
      JOIN chats c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
      WHERE j.created_at>=${p.from}::timestamptz AND j.created_at<${p.until}::timestamptz GROUP BY j.status
    UNION ALL SELECT 'selected_vectors',s.embedding_state,count(*)::int FROM selected_memories s JOIN chats c ON c.id=s.conversation_id AND c.contact_id=s.contact_id
      WHERE s.created_at>=${p.from}::timestamptz AND s.created_at<${p.until}::timestamptz GROUP BY s.embedding_state`;
  const candidates=p.captureId||p.decisionId?await tx<{decision_id:string;capture_id:string|null;created_at:Date;phone:string;accepted:boolean}[]>`
    SELECT DISTINCT d.id AS decision_id,e.id AS capture_id,d.created_at,contact.phone,(a.accepted_at IS NOT NULL) AS accepted
    FROM agent_decisions d JOIN messages m ON m.id=d.turn_id JOIN contacts contact ON contact.id=m.contact_id
    JOIN conversations c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
      AND si.workspace_id=${p.workspaceId}::uuid AND si.waba_id=${p.wabaId} AND si.phone_number_id=${p.phoneNumberId}
    JOIN agent_decision_outbound_parts part ON part.decision_id=d.id
    JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=part.message_id AND a.trace_id=d.trace_id
      AND a.workspace_id=si.workspace_id AND a.waba_id=si.waba_id AND a.phone_number_id=si.phone_number_id AND a.revision=${p.revision}
      AND regexp_replace(a.destination,'^\\+','')=si.sender_id
    LEFT JOIN studyx_private.whatsapp_webhook_inbox e ON e.message_id=a.provider_message_id AND e.kind='status'
      AND e.workspace_id=a.workspace_id AND e.business_account_id=a.waba_id AND e.phone_number_id=a.phone_number_id
      AND e.payload->>'recipient_id'=si.sender_id
    WHERE d.created_at>=${p.from}::timestamptz AND d.created_at<${p.until}::timestamptz
      AND (${p.captureId??null}::uuid IS NULL OR e.id=${p.captureId??null}::uuid)
      AND (${p.decisionId??null}::uuid IS NULL OR d.id=${p.decisionId??null}::uuid) LIMIT 100`:[];
  if(p.expectedCount!==undefined&&candidates.length!==p.expectedCount)throw new Error('DIAGNOSTIC_EXPECTED_COUNT_MISMATCH');
  return {mode:'read_only',scope:{workspaceId:p.workspaceId,wabaId:p.wabaId,phoneNumberId:p.phoneNumberId,revision:p.revision},
    from:p.from,until:p.until,route:{owner:route.owner,revision:Number(route.revision),uncertain:route.uncertain},
    inbox,jobs,turns,delivery,partialDelivery,calls,materials,identities,crm,memory,
    stabilization_mode:opening?('mode' in opening?'public':'pilot'):'closed',stabilization_opened_at:opening?.enabledAt??null,
    recovery_dry_run:candidates.map(row=>({decision_id:row.decision_id,capture_id:row.capture_id,accepted:row.accepted,
      within_new_participant_scope:!!opening&&opening.workspaceId===p.workspaceId&&opening.wabaId===p.wabaId
        &&opening.phoneNumberId===p.phoneNumberId&&matchesStabilizationParticipant(opening,row.phone)
        &&new Date(row.created_at).getTime()>=Date.parse(opening.enabledAt)&&new Date(row.created_at).getTime()<=Date.now(),
      effect_capabilities_not_evaluated:true,
      action:'review_exact_identity_no_execution'}))};
 });
}
