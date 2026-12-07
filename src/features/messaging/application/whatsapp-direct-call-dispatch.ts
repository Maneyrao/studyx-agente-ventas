import type postgres from 'postgres';
import { sql } from '@/lib/db/orchestrator';
import { dispatchCall, type DispatchCallResult } from '@/features/calls/application/dispatch-call';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import type { VoiceProvider } from '@/features/calls/ports/voice-provider';
import { ownsWhatsAppTurnRoute, assertFreshWhatsAppInbound } from '../adapters/whatsapp-turn-ownership';
import { PostgresWhatsAppRouteStore } from '../adapters/postgres-whatsapp-route-store';
import { PostgresChannelIdentityStore } from '../adapters/postgres-channel-identity-store';
import { evaluateSendEligibility } from '../domain/eligibility';
import type { WhatsAppScope, WhatsAppRouteReservation } from '../ports/whatsapp-route';

type Ownership = { scope: WhatsAppScope; revision: number };
/** The optional store hook fences consent, freshness and route intent with the dispatch claim. */
export async function dispatchAcknowledgedDirectCall(callId: string, traceId: string, ownership: Ownership,
  deps: { db?: postgres.Sql; provider?: VoiceProvider } = {}): Promise<DispatchCallResult> {
  const db = deps.db ?? sql;
  const { scope, revision } = ownership;
  const routes = new PostgresWhatsAppRouteStore(db);
  const reservation: { value: WhatsAppRouteReservation | null } = { value: null };
  const store = new PostgresCallStore(db, {
    async beforeDispatchClaim(tx, row) {
      // Serialize with the same canonical contact/permission updates used by inbound opt-out.
      await tx`SELECT id FROM contacts WHERE id=${row.contact_id}::uuid FOR UPDATE`;
      await tx`SELECT contact_id FROM contact_channel_permissions WHERE contact_id=${row.contact_id}::uuid FOR UPDATE`;
      const facts = await new PostgresChannelIdentityStore(tx).loadEligibilityFacts(scope.workspaceId, row.contact_id);
      if (!facts || !evaluateSendEligibility(facts).allowed) return false;
      if (!await ownsWhatsAppTurnRoute(tx, { workspaceId: scope.workspaceId, phoneNumberId: scope.phoneNumberId,
        integrationId: `${scope.wabaId}:${scope.phoneNumberId}`, provider: 'whatsapp_cloud', expected: ownership })) return false;
      await assertFreshWhatsAppInbound(tx, { scope, sourceTurnId: row.source_turn_id });
      const [ack] = await tx<Array<{ acknowledged: boolean }>>`SELECT
        EXISTS(SELECT 1 FROM agent_decision_outbound_parts p JOIN agent_decisions ad ON ad.id=p.decision_id
          WHERE ad.turn_id=${row.source_turn_id}::uuid)
        AND NOT EXISTS(SELECT 1 FROM agent_decision_outbound_parts p JOIN agent_decisions ad ON ad.id=p.decision_id
          LEFT JOIN outbound_deliveries od ON od.message_id=p.message_id
          WHERE ad.turn_id=${row.source_turn_id}::uuid AND od.state IS DISTINCT FROM 'delivered') AS acknowledged`;
      if (!ack.acknowledged) return false;
      const fenced = new PostgresWhatsAppRouteStore(tx);
      reservation.value = await fenced.reserveIntent(scope, 'meta', revision,
        { logicalKey: `call:${row.id}`, contactId: row.contact_id, traceId });
      if (!reservation.value) return false;
      if (!await fenced.markSending(scope, reservation.value.token)) throw new Error('CALL_ROUTE_INTENT_NOT_RESERVED');
      return true;
    },
  });
  const configured = async () => {
    const [{ buildDispatchVoiceProvider }, { loadVoiceDispatchConfig }] = await Promise.all([
      import('@/app/api/agent/calls/[call_id]/dispatch/route-dependencies'), import('@/lib/config'),
    ]);
    return buildDispatchVoiceProvider(loadVoiceDispatchConfig(), db);
  };
  const provider: VoiceProvider = deps.provider ?? {
    placeCall: async input => (await configured()).placeCall(input),
    findCallByInternalId: async id => (await configured()).findCallByInternalId(id),
    cancelCall: async id => (await configured()).cancelCall(id),
  };
  let disposition: 'confirmed' | 'not_sent' | 'uncertain' = 'not_sent';
  try {
    const result = await dispatchCall({ callId, workerId: `whatsapp-direct:${traceId}` }, { store, provider });
    disposition = result.status === 'dispatch_ambiguous' ? 'uncertain' : 'confirmed';
    if (!reservation.value && result.status === 'provider_accepted') {
      // Recover a crash after the call ledger accepted but before route release.
      const [intent] = await db<Array<{ route_token: string }>>`SELECT route_token FROM studyx_private.whatsapp_send_intents
        WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}
          AND logical_key=${'call:' + callId} AND trace_id=${traceId}::uuid`;
      if (intent) await routes.release(scope, intent.route_token, 'confirmed');
    }
    return result;
  } catch (error) {
    if (reservation.value) disposition = 'uncertain';
    if (error instanceof Error && (error.message === 'WHATSAPP_NEWER_INBOUND'
      || ('code' in error && error.code === 'WHATSAPP_NEWER_INBOUND'))) return { status: 'busy', providerCallId: null };
    throw error;
  } finally {
    if (reservation.value) await routes.release(scope, reservation.value.token, disposition);
  }
}
