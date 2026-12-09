import {createHash} from 'node:crypto';
import {z} from 'zod';
import type postgres from 'postgres';

const scope=z.object({workspaceId:z.string().uuid(),wabaId:z.string().regex(/^\d+$/u),
  phoneNumberId:z.string().regex(/^\d+$/u),revision:z.number().int().positive(),expectedCount:z.literal(1)});
const schema=z.discriminatedUnion('action',[
  scope.extend({action:z.literal('cancel_unattempted_call'),callId:z.string().uuid(),expectedRequestedAt:z.string().datetime({offset:true})}).strict(),
  scope.extend({action:z.literal('bind_verified_legacy'),integrationId:z.string().min(1).max(512),
    canonicalThreadId:z.string().uuid(),senderId:z.string().regex(/^[1-9][0-9]{7,14}$/u)}).strict(),
]);
export type ControlledWhatsAppRepair=z.infer<typeof schema>;
export function parseControlledWhatsAppRepair(value:unknown){return schema.parse(value);}

/** No sends, calls, payment, enrollment, queue replay or identity lookup by phone. */
export async function controlledWhatsAppRepair(db:postgres.Sql,raw:unknown,options:{apply?:boolean;approve?:string}={}) {
  const input=parseControlledWhatsAppRepair(raw);
  const fingerprint=createHash('sha256').update(JSON.stringify(input)).digest('hex');
  if(options.apply&&options.approve!==fingerprint)throw new Error('REPAIR_REVIEW_FINGERPRINT_REQUIRED');
  return db.begin(async tx=>{
    if(!options.apply)await tx`SET TRANSACTION READ ONLY`;
    await tx`SET LOCAL statement_timeout='3000ms'`;
    await tx`SET LOCAL lock_timeout='1000ms'`;
    const routes=options.apply
      ? await tx`SELECT owner,revision,waba_id FROM studyx_private.whatsapp_route_ingress_lock(${input.workspaceId}::uuid,${input.phoneNumberId})`
      : await tx`SELECT owner,revision,waba_id FROM studyx_private.whatsapp_routes
          WHERE workspace_id=${input.workspaceId}::uuid AND phone_number_id=${input.phoneNumberId}`;
    const route=routes.length===1&&routes[0].waba_id===input.wabaId?routes[0]:null;
    if(!route||Number(route.revision)!==input.revision||!['meta','paused'].includes(String(route.owner)))throw new Error('REPAIR_ROUTE_MISMATCH');
    let replayed=false,targetId:string;
    if(input.action==='cancel_unattempted_call'){
      const [call]=await tx<{id:string;status:string;error_code:string|null}[]>`SELECT cs.id,cs.status,cs.error_code FROM call_sessions cs
        JOIN conversations c ON c.id=cs.conversation_id AND c.contact_id=cs.contact_id
        JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
          AND si.workspace_id=${input.workspaceId}::uuid AND si.waba_id=${input.wabaId} AND si.phone_number_id=${input.phoneNumberId}
        WHERE cs.id=${input.callId}::uuid AND cs.requested_at=${input.expectedRequestedAt}::timestamptz
          AND cs.provider_call_id IS NULL AND cs.dispatch_lease_owner IS NULL AND cs.dispatch_lease_until IS NULL
          AND (cs.status='requested' OR (cs.status='cancelled' AND cs.error_code='OPERATOR_CANCELLED_UNATTEMPTED_CALL'))
          AND NOT EXISTS(SELECT 1 FROM call_events e WHERE e.call_id=cs.id AND e.event_type<>'requested')
          AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_send_intents i WHERE i.logical_key='call:'||cs.id
            AND i.phase IN ('reserved','sending','uncertain'))
        ${options.apply?tx`FOR UPDATE OF cs`:tx``}`;
      if(!call)throw new Error('REPAIR_PRECONDITION_OR_COUNT_MISMATCH');
      targetId=call.id;replayed=call.status==='cancelled';
      if(options.apply&&!replayed)await tx`UPDATE call_sessions SET status='cancelled',completed_at=clock_timestamp(),
        error_code='OPERATOR_CANCELLED_UNATTEMPTED_CALL' WHERE id=${call.id}::uuid AND status='requested'`;
    }else{
      const proof=await tx<{contact_id:string}[]>`SELECT DISTINCT b.contact_id FROM channel_account_thread_bindings b
        WHERE b.workspace_id=${input.workspaceId}::uuid AND b.bot_phone_number_id=${input.phoneNumberId}
          AND b.integration_id=${input.integrationId} AND b.canonical_thread_id=${input.canonicalThreadId}::uuid
          AND EXISTS(SELECT 1 FROM channel_events e WHERE e.channel_thread_id=b.canonical_thread_id AND e.contact_id=b.contact_id
            AND e.provider='botpress' AND e.integration_id=b.integration_id AND e.direction='inbound'
            AND e.payload->>'phone_e164'=${'+'+input.senderId} AND e.payload#>>'{message,metadata,bot_phone_number_id}'=${input.phoneNumberId})`;
      if(proof.length!==input.expectedCount)throw new Error('REPAIR_LEGACY_PROOF_OR_COUNT_MISMATCH');
      const existing=await tx`SELECT canonical_thread_id,contact_id,legacy_integration_id FROM studyx_private.whatsapp_scoped_identities
        WHERE workspace_id=${input.workspaceId}::uuid AND waba_id=${input.wabaId} AND phone_number_id=${input.phoneNumberId} AND sender_id=${input.senderId}`;
      if(existing.length&&(!existing.every(row=>row.canonical_thread_id===input.canonicalThreadId
        &&row.contact_id===proof[0].contact_id&&row.legacy_integration_id===input.integrationId)))throw new Error('REPAIR_IDENTITY_COLLISION');
      targetId=input.canonicalThreadId;replayed=existing.length===1;
      if(options.apply&&!replayed){
        const [result]=await tx`SELECT studyx_private.whatsapp_identity_bind_legacy(${input.workspaceId}::uuid,${input.wabaId},
          ${input.phoneNumberId},${input.integrationId},${input.canonicalThreadId}::uuid,${input.senderId}) AS bound`;
        if(!result?.bound)throw new Error('REPAIR_LEGACY_PROOF_CHANGED');
      }
    }
    if(options.apply&&!replayed){
      const {auditLog}=await import('@/lib/audit/logger');
      await auditLog({action:'whatsapp.operator.repaired',entity_type:input.action==='cancel_unattempted_call'?'call_session':'channel_thread',
        entity_id:targetId,event_key:`whatsapp-operator-repair:${fingerprint}`,correlation_id:targetId,
        payload:{action:input.action,scope:{workspace_id:input.workspaceId,waba_id:input.wabaId,phone_number_id:input.phoneNumberId,
          revision:input.revision},review_fingerprint:fingerprint}},tx);
    }
    return {mode:options.apply?'applied':'dry_run',action:input.action,target_id:targetId,expected_count:input.expectedCount,
      eligible_count:1,replayed,review_fingerprint:fingerprint};
  });
}
