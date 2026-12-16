import { pilotConfigurationErrors, pilotDeployment } from '../domain/pilot-7602';
import { pilotOwnershipReady } from './pilot-7602-ownership';
import { inspectWhatsAppPilotScope, loadWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';
import { jsonbParam } from '@/lib/db/json';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppWebhookAccount, WhatsAppWebhookEvent } from './whatsapp-webhook';

/** One atomic statement. An ambiguous commit can be retried without overwriting the first receipt. */
export async function captureWhatsAppWebhookBatch(
  workspaceSlug: string,
  account: WhatsAppWebhookAccount,
  events: readonly WhatsAppWebhookEvent[],
  client?: DbClient,
): Promise<void> {
  if (events.length === 0) return;
  const db = client ?? (await import('@/lib/db/orchestrator')).sql;
  const pilot = loadWhatsAppPilotScope();
  if (pilotDeployment()) {
    if (pilotConfigurationErrors().length || !pilot
      || pilot.phoneNumberId !== account.phoneNumberId || pilot.wabaId !== account.businessAccountId
      || workspaceSlug !== 'studyx') throw new Error('PILOT_NOT_READY');
    if ('participantPhoneE164' in pilot) {
      const tester = pilot.participantPhoneE164.slice(1);
      events = events.filter(event => event.kind === 'message' ? event.payload.message.from === tester
        : event.payload.recipient_id === tester);
      if (!events.length) return;
    }
    if (!await pilotOwnershipReady(db)) throw new Error('PILOT_CONTACT_NOT_EXCLUSIVE');
  }
  // A broken scope is our fault, not the sender's: quarantine under a reason that whatsapp_release_quarantine can undo.
  const denialReason = inspectWhatsAppPilotScope().status === 'invalid' ? 'CONFIG_INVALID' : 'PILOT_CAPTURE_SCOPE';
  const enabled = process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true' && !!pilot?.allowedEffects.includes('turn');
  const publicChannel = !!pilot && 'mode' in pilot;
  const participant = pilot && 'participantPhoneE164' in pilot ? pilot.participantPhoneE164.slice(1) : null;
  const [result] = await db<Array<{ workspace_found: boolean }>>`
    WITH workspace AS (
      SELECT id FROM public.workspaces WHERE slug = ${workspaceSlug} AND status = 'active'
    ), route_guard AS MATERIALIZED (
      SELECT studyx_private.whatsapp_capture_fence(workspace.id, ${account.businessAccountId},
        ${account.phoneNumberId}, ${events.some(event => event.kind === 'message')}) AS ingress_revision
      FROM workspace
    ), captured AS (
      INSERT INTO studyx_private.whatsapp_webhook_inbox (
        workspace_id, business_account_id, phone_number_id, kind, message_id, status, occurred_at, payload, public_capture, pilot_eligible_at, pilot_quarantined_at, pilot_quarantine_reason
      )
      SELECT workspace.id, ${account.businessAccountId}, ${account.phoneNumberId},
             event.kind, event.message_id, event.status, event.occurred_at, event.payload,
             ${publicChannel},
             CASE WHEN eligibility.allowed THEN clock_timestamp() END,
             CASE WHEN event.kind='message' AND NOT eligibility.allowed THEN clock_timestamp() END,
             CASE WHEN event.kind='message' AND NOT eligibility.allowed THEN ${denialReason}::text END
      FROM workspace
      CROSS JOIN (SELECT count(*) FROM route_guard) AS ownership_fence
      CROSS JOIN jsonb_to_recordset(${jsonbParam(db, events)}) AS event (
        kind text, message_id text, status text, occurred_at timestamptz, payload jsonb
      )
      CROSS JOIN LATERAL (
        SELECT coalesce(event.kind='message' AND ${enabled} AND workspace.id=${pilot?.workspaceId??null}::uuid
          AND ${account.businessAccountId}=${pilot?.wabaId??null} AND ${account.phoneNumberId}=${pilot?.phoneNumberId??null}
          AND jsonb_typeof(event.payload#>'{message,from}')='string'
          AND event.payload#>>'{message,from}' ~ '^[1-9][0-9]{7,14}$'
          AND (${publicChannel} OR event.payload#>>'{message,from}'=${participant})
          AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=workspace.id
            AND r.waba_id=${account.businessAccountId} AND r.phone_number_id=${account.phoneNumberId} AND r.owner='meta'),false) AS allowed
      ) eligibility
      ON CONFLICT DO NOTHING
    )
    SELECT EXISTS (SELECT 1 FROM workspace) AS workspace_found
  `;
  if (!result?.workspace_found) throw new Error('WHATSAPP_CAPTURE_WORKSPACE_UNAVAILABLE');
}
