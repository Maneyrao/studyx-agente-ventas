import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { loadBusinessWorkspaceConfig, loadSheetsProjectionConfig } from '@/lib/config';
import { upsertCommittedLeadStateProjection } from '@/lib/services/projection.service';
import { loadWhatsAppPilotScope } from '../domain/whatsapp-pilot-policy';
import { isPilotCaptureAllowed, isPilotEffectAllowed, isPilotProjectionEffectAllowed } from '../adapters/postgres-whatsapp-pilot-policy';

/** Operator-only. Rebuild exactly one held CRM row. Never run a queue or send an outbound. */
export async function recoverWhatsAppLead(db: postgres.Sql, participant: string, apply?: string) {
  const scope = loadWhatsAppPilotScope();
  const target = loadSheetsProjectionConfig();
  const slug = loadBusinessWorkspaceConfig().workspaceSlug;
  if (!target || !scope || !/^\+[1-9]\d{7,14}$/u.test(participant)
    || process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') throw new Error('CRM_SCOPE_MISSING');
  const { workspaceId, phoneNumberId, wabaId } = scope;
  const { spreadsheetId, tabName } = target;
  return db.begin('isolation level serializable', async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([spreadsheetId,tabName])},0))`;
    const rows = await tx`
      SELECT j.id,j.payload_hash,j.updated_at::text,j.pilot_quarantined_at::text,j.row_number,
        m.id AS turn_id,m.conversation_id,m.contact_id,s.version,i.id AS capture_id,r.revision,
        co.updated_at::text AS contact_version
      FROM studyx_private.whatsapp_scoped_identities si
      JOIN workspaces w ON w.id=si.workspace_id AND w.slug=${slug} AND w.status='active'
      JOIN studyx_private.whatsapp_routes r ON r.workspace_id=w.id AND r.owner='meta'
        AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
      JOIN contacts co ON co.id=si.contact_id AND co.phone=${participant} AND co.deleted_at IS NULL
        AND co.blocked_at IS NULL AND co.lifecycle_status='active'
      JOIN sheet_projection_rows j ON j.workspace_id=w.id AND j.projection_type='lead'
        AND j.projection_key='lead:'||w.id::text||':'||co.id::text
      JOIN conversations c ON c.channel_thread_id=si.canonical_thread_id AND c.contact_id=co.id
      JOIN conversation_sales_context_states_v1 s ON s.conversation_id=c.id AND s.contact_id=co.id AND s.workspace_id=w.id
      JOIN messages m ON m.id=s.source_turn_id AND m.contact_id=co.id AND m.conversation_id=c.id AND m.direction='inbound'
      JOIN agent_decisions d ON d.turn_id=m.id
      JOIN channel_events e ON e.id=m.source_event_id AND e.provider='whatsapp_cloud'
        AND e.integration_id=si.waba_id||':'||si.phone_number_id
      JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=m.batch_id AND i.workspace_id=w.id
        AND i.message_id=e.external_message_id AND i.business_account_id=r.waba_id AND i.phone_number_id=r.phone_number_id
        AND i.payload#>>'{message,from}'=si.sender_id AND i.kind='message'
      WHERE si.workspace_id=${workspaceId}::uuid AND si.phone_number_id=${phoneNumberId} AND si.waba_id=${wabaId}
        AND si.sender_id=${participant.slice(1)} AND j.spreadsheet_id=${spreadsheetId} AND j.tab_name=${tabName}
        AND j.state='pending' AND j.attempt_count=0 AND j.leased_by IS NULL AND j.lease_until IS NULL
        AND j.source_order=0 AND j.source_key IS NULL AND j.pilot_quarantined_at IS NOT NULL
        AND j.pilot_quarantine_reason='PILOT_SCOPE_DENIED'
        AND NOT EXISTS (SELECT 1 FROM contact_channel_permissions p WHERE p.contact_id=co.id AND p.consent_status='revoked')
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.contact_id=co.id AND n.direction='inbound'
          AND n.batch_id IS DISTINCT FROM m.batch_id AND n.created_at>=m.created_at)
      FOR UPDATE OF j`;
    if (rows.length !== 1) throw new Error('CRM_EXACT_TARGET_REQUIRED');
    const [row] = rows;
    const origin = {workspaceId,contactId:String(row.contact_id),conversationId:String(row.conversation_id)};
    if (!await isPilotCaptureAllowed(tx,scope,row.capture_id,'projection')
      || !await isPilotEffectAllowed(tx,origin,'projection')) throw new Error('CRM_SCOPE_DENIED');
    const fingerprint = createHash('sha256').update(JSON.stringify([row,scope,spreadsheetId,tabName])).digest('hex');
    if (apply === undefined) return {mode:'preview',fingerprint};
    if (apply !== fingerprint) throw new Error('CRM_PREVIEW_CHANGED');
    const changed = await tx`UPDATE sheet_projection_rows SET pilot_quarantined_at=NULL,pilot_quarantine_reason=NULL,
      source_key=${'agent-a-turn:'+row.turn_id},available_at=now(),updated_at=now()
      WHERE id=${row.id}::uuid AND pilot_quarantine_reason='PILOT_SCOPE_DENIED' RETURNING id`;
    if (changed.length !== 1 || await upsertCommittedLeadStateProjection({
      messageId:row.turn_id,traceId:randomUUID()},{sql:tx}) !== 'created_or_updated'
      || !await isPilotProjectionEffectAllowed(tx,{...origin,projectionRowId:row.id,spreadsheetId,tabName,rowNumber:row.row_number})) {
      throw new Error('CRM_REBUILD_DENIED');
    }
    return {mode:'queued'};
  });
}
