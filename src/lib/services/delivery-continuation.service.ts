import { withSerializableTransaction } from '@/lib/db/transaction';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { ownsWhatsAppTurnRoute } from '@/features/messaging/adapters/whatsapp-turn-ownership';
import { isRestrictedLocalMetaTestTurn } from '@/features/messaging/adapters/restricted-meta-test-turn';
import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';

export interface DeliveryContinuationInput {
  outbound_id: string;
  trace_id: string;
  delivery_attempt: number;
  workspaceSlug?: string;
}

export async function authorizeDeliveryContinuation(input: DeliveryContinuationInput) {
  const result = (outcome: 'authorized' | 'superseded' | 'not_owner', reason?: string, botpressMessageId?: string | null) => ({
    outcome, trace_id: input.trace_id, outbound_id: input.outbound_id, ...(reason ? { reason } : {}),
    ...(botpressMessageId ? { botpress_message_id: botpressMessageId } : {}),
  });
  const workspace = input.workspaceSlug ?? loadBusinessWorkspaceConfig().workspaceSlug;
  return withSerializableTransaction(async db => {
    const [delivery] = await db<Array<{ id: string; conversation_id: string; turn_id: string;
      decision_created_at: string; batch_id: string | null; state: string;
      physical_send_state: string | null; provider_message_id: string | null; leased_by: string | null;
      provider: string; integration_id: string; channel: string; workspace_id: string; business_phone_number_id: string | null;
      pilot_text_only: boolean; content: string; authorized_egress: unknown }>>`
      SELECT od.id, od.conversation_id, od.state, od.physical_send_state, od.provider_message_id, od.leased_by,
        ad.turn_id, ad.created_at AS decision_created_at, origin.batch_id,
        od.provider, od.integration_id, od.channel, workspace.id AS workspace_id,
        thread.metadata->>'bot_phone_number_id' AS business_phone_number_id,
        ad.business_action IS NULL AND NOT (outbound.metadata ? 'course_program')
          AND NOT EXISTS(SELECT 1 FROM call_sessions cs WHERE cs.source_turn_id=ad.turn_id)
          AND COALESCE(jsonb_array_length(outbound.metadata#>'{authorized_egress,authorized_urls}'),0)=0 AS pilot_text_only,
        outbound.content, outbound.metadata->'authorized_egress' AS authorized_egress
      FROM outbound_deliveries od
      JOIN agent_decision_outbound_parts part ON part.message_id = od.message_id
      JOIN agent_decisions ad ON ad.id = part.decision_id
      JOIN messages outbound ON outbound.id=od.message_id
      JOIN messages origin ON origin.id = ad.turn_id
      JOIN conversations conversation ON conversation.id=od.conversation_id
      JOIN channel_threads thread ON thread.id=conversation.channel_thread_id
      JOIN workspace_contacts membership ON membership.contact_id = od.contact_id
      JOIN workspaces workspace ON workspace.id = membership.workspace_id
      WHERE od.message_id = ${input.outbound_id}::uuid
        AND workspace.slug = ${workspace} AND workspace.status = 'active'
        AND od.attempt_count = ${input.delivery_attempt}
        AND ad.trace_id = ${input.trace_id}::uuid
      FOR UPDATE OF od
    `;
    if (!delivery) return result('not_owner');
    const restrictedLocalPilot = delivery.provider === 'whatsapp_cloud' && delivery.pilot_text_only
      && verifyAuthorizedEgress({ content: delivery.content, manifest: delivery.authorized_egress }).ok
      && await isRestrictedLocalMetaTestTurn(db, delivery.turn_id);
    if (!restrictedLocalPilot && delivery.channel === 'whatsapp' && (delivery.business_phone_number_id || delivery.provider === 'whatsapp_cloud')
      && !await ownsWhatsAppTurnRoute(db, { workspaceId: delivery.workspace_id,
        phoneNumberId: delivery.business_phone_number_id, provider: delivery.provider, integrationId: delivery.integration_id,
      })) return result('not_owner', 'WHATSAPP_ROUTE_NOT_OWNER');
    if (delivery.provider_message_id || ['submitted', 'delivered'].includes(delivery.state)) {
      return result('not_owner', 'ALREADY_SUBMITTED', delivery.provider_message_id);
    }
    if (delivery.physical_send_state === 'started') return result('not_owner', 'SEND_ALREADY_STARTED');
    if (delivery.physical_send_state !== 'reserved') return result('not_owner', 'LEGACY_SEND_UNKNOWN');
    if (delivery.state !== 'leased' || (delivery.leased_by !== null && delivery.leased_by !== `botpress:${input.trace_id}`)) {
      return result('not_owner', 'DELIVERY_OWNER_CHANGED');
    }
    await db`SELECT id FROM conversations WHERE id = ${delivery.conversation_id}::uuid FOR UPDATE`;
    const [newer] = await db`
      SELECT newer.id FROM messages newer
      WHERE newer.conversation_id = ${delivery.conversation_id}::uuid AND newer.direction = 'inbound'
        AND newer.created_at > ${delivery.decision_created_at}::timestamptz
        AND (message_occurrence_v1(newer.metadata, newer.created_at), newer.conversation_seq) > (
          SELECT message_occurrence_v1(prior.metadata, prior.created_at), prior.conversation_seq
          FROM messages prior WHERE prior.conversation_id = ${delivery.conversation_id}::uuid
            AND prior.direction = 'inbound'
            AND (prior.id = ${delivery.turn_id}::uuid OR prior.batch_id = ${delivery.batch_id}::uuid)
            AND prior.created_at <= ${delivery.decision_created_at}::timestamptz
          ORDER BY message_occurrence_v1(prior.metadata, prior.created_at) DESC, prior.conversation_seq DESC LIMIT 1
        ) LIMIT 1
    `;
    // Rule A (owner 2026-11-02): the bubble that carries a committed direct
    // bonus offer is the effect itself. Cancelling it after "dame un segundo"
    // would leave the offer undelivered and the package cycle stuck.
    // Never fail open: an opt-out, revoked consent or blocked contact still
    // cancels it (ingestion records an opt-out before this check can run).
    const [carriesCommittedOffer] = newer ? await db`
      SELECT 1 FROM promotion_offer_bonus_offerings offer
      JOIN outbound_deliveries od ON od.message_id = offer.offered_outbound_message_id
      JOIN conversations conversation ON conversation.id = od.conversation_id
      JOIN contacts contact ON contact.id = od.contact_id
      WHERE offer.offered_outbound_message_id = ${input.outbound_id}::uuid
        AND contact.deleted_at IS NULL AND contact.status <> 'inactivo'
        AND coalesce(contact.lifecycle_status, 'active') = 'active'
        AND NOT EXISTS (SELECT 1 FROM contact_channel_permissions permission
          WHERE permission.contact_id = contact.id AND permission.channel = conversation.channel
            AND permission.consent_status = 'revoked')
      LIMIT 1` : [];
    if (newer && !carriesCommittedOffer) {
      await db`UPDATE outbound_deliveries SET state = 'cancelled', lease_until = NULL, leased_by = NULL,
        last_error_code = 'DELIVERY_CONTINUATION_SUPERSEDED', updated_at = now() WHERE id = ${delivery.id}::uuid`;
      await db`UPDATE outbox_events SET state = 'cancelled', lease_until = NULL, leased_by = NULL,
        last_error_code = 'DELIVERY_CONTINUATION_SUPERSEDED', updated_at = now() WHERE delivery_id = ${delivery.id}::uuid`;
      return result('superseded');
    }
    // A reservation is positive proof of no provider call. Expired/paused
    // leases can recover it; a started or legacy-unknown send cannot reenter.
    await db`UPDATE outbound_deliveries SET physical_send_state = 'started',
      reconciliation_state = NULL, reconciliation_reason = NULL, reconciled_at = NULL,
      leased_by = ${`botpress:${input.trace_id}`}, lease_until = now() + interval '5 minutes', updated_at = now()
      WHERE id = ${delivery.id}::uuid`;
    await db`UPDATE outbox_events SET lease_until = now() + interval '5 minutes', updated_at = now()
      WHERE delivery_id = ${delivery.id}::uuid AND state = 'leased'`;
    return result('authorized');
  }, { traceId: input.trace_id });
}
