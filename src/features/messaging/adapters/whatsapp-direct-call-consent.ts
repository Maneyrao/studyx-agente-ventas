import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { classifyBatchSalesSignal } from '@/features/orchestration/domain/sales-signal';

type LaterCallInput = { preserved: boolean; interpreted: boolean; text: string | null; message_type: string | null;
  call_preference: string | null; call_offer_status: string | null };

/** A later input pauses a reservation until interpretation; Emma must explicitly preserve this exact reservation. */
export function laterInputsPreserveCallConsent(inputs: readonly LaterCallInput[]): 'fresh' | 'waiting' | 'blocked' {
  if (inputs.some(input => !input.interpreted)) return 'waiting';
  return inputs.every(input => {
    if (!input.preserved || input.message_type !== 'text' || !input.text
      || input.call_preference !== 'call' || input.call_offer_status !== 'accepted') return false;
    const signal = classifyBatchSalesSignal([input.text], { pendingCallReply: true });
    return signal.type !== 'call_decline' && signal.type !== 'opt_out';
  }) ? 'fresh' : 'blocked';
}

/** Call-specific freshness. The stricter general turn fence remains unchanged. Call under route lock. */
export async function inspectDirectCallConsent(db: DbClient, scope: WhatsAppScope, sourceTurnId: string) {
  const [origin] = await db<{ batch_id: string; sender_id: string; received_at: Date; id: string }[]>`
    SELECT m.batch_id,si.sender_id,i.received_at,i.id
    FROM messages m JOIN channel_events e ON e.id=m.source_event_id AND e.provider='whatsapp_cloud'
      AND e.integration_id=${scope.wabaId + ':' + scope.phoneNumberId}
    JOIN conversations c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
    JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id
      AND si.contact_id=c.contact_id AND si.workspace_id=${scope.workspaceId}::uuid
      AND si.waba_id=${scope.wabaId} AND si.phone_number_id=${scope.phoneNumberId}
    JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=m.batch_id
      AND i.workspace_id=si.workspace_id AND i.business_account_id=si.waba_id AND i.phone_number_id=si.phone_number_id
      AND i.kind='message' AND i.payload#>>'{message,from}'=si.sender_id
    WHERE m.id=${sourceTurnId}::uuid AND m.direction='inbound'
    ORDER BY i.received_at DESC,i.id DESC LIMIT 1`;
  if (!origin) return 'blocked' as const;
  const newer = await db<LaterCallInput[]>`
    SELECT (ad.id IS NOT NULL AND se.id IS NOT NULL) AS interpreted,
      i.payload#>>'{message,text,body}' AS text,i.payload#>>'{message,type}' AS message_type,
      se.call_preference,se.call_offer_status,
      EXISTS (SELECT 1 FROM call_sessions cs WHERE cs.id=ad.preserved_call_id
        AND cs.source_turn_id=${sourceTurnId}::uuid AND cs.workspace_id=i.workspace_id
        AND cs.contact_id=ad.contact_id AND cs.conversation_id=ad.conversation_id) AS preserved
    FROM studyx_private.whatsapp_webhook_inbox i
    LEFT JOIN LATERAL (SELECT ad.id,ad.turn_id,ad.preserved_call_id,m.contact_id,m.conversation_id
      FROM messages m JOIN agent_decisions ad ON ad.turn_id=m.id
      WHERE m.batch_id=i.direct_batch_id AND m.direction='inbound' LIMIT 1) ad ON true
    LEFT JOIN conversation_sales_context_state_events_v1 se ON se.source_turn_id=ad.turn_id
      AND se.workspace_id=i.workspace_id AND se.contact_id=ad.contact_id AND se.conversation_id=ad.conversation_id
    WHERE i.workspace_id=${scope.workspaceId}::uuid AND i.business_account_id=${scope.wabaId}
      AND i.phone_number_id=${scope.phoneNumberId} AND i.kind='message'
      AND i.payload#>>'{message,from}'=${origin.sender_id}
      AND i.direct_batch_id IS DISTINCT FROM ${origin.batch_id}::uuid
      AND (i.received_at,i.id)>(${origin.received_at},${origin.id}::uuid)`;
  return laterInputsPreserveCallConsent(newer);
}

/** Every part must carry provider delivery evidence for this exact revision, thread and decision. */
export async function directCallAcknowledgementDelivered(db: DbClient, ownership: { scope: WhatsAppScope; revision: number },
  input: { sourceTurnId: string; contactId: string; conversationId: string; traceId: string }): Promise<boolean> {
  const { scope: s, revision } = ownership;
  const [proof] = await db<{ acknowledged: boolean }[]>`
    SELECT EXISTS(SELECT 1 FROM agent_decisions ad JOIN agent_decision_outbound_parts p ON p.decision_id=ad.id
      WHERE ad.turn_id=${input.sourceTurnId}::uuid AND ad.trace_id=${input.traceId}::uuid)
    AND NOT EXISTS(SELECT 1 FROM agent_decisions ad
      JOIN agent_decision_outbound_parts p ON p.decision_id=ad.id
      LEFT JOIN studyx_private.whatsapp_direct_attempts a ON a.outbound_id=p.message_id
        AND a.workspace_id=${s.workspaceId}::uuid AND a.waba_id=${s.wabaId} AND a.phone_number_id=${s.phoneNumberId}
        AND a.revision=${revision} AND a.trace_id=ad.trace_id
      LEFT JOIN studyx_private.whatsapp_scoped_identities si ON si.workspace_id=a.workspace_id
        AND si.waba_id=a.waba_id AND si.phone_number_id=a.phone_number_id AND si.sender_id=regexp_replace(a.destination,'^\\+','')
        AND si.contact_id=${input.contactId}::uuid
      LEFT JOIN conversations c ON c.channel_thread_id=si.canonical_thread_id AND c.contact_id=si.contact_id
        AND c.id=${input.conversationId}::uuid
      WHERE ad.turn_id=${input.sourceTurnId}::uuid AND ad.trace_id=${input.traceId}::uuid
        AND (a.outbound_id IS NULL OR c.id IS NULL OR (a.delivered_at IS NULL AND a.read_at IS NULL))) AS acknowledged`;
  return proof?.acknowledged === true;
}
