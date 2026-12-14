import { randomUUID } from 'node:crypto';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { logger } from '@/lib/observability/structured-log';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

export const runtime = 'nodejs';
export const maxDuration = 180;

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== 'Bearer ' + process.env.CRON_SECRET) {
    return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  const key = process.env.RETELL_RECOVERY_API_KEY?.trim() || process.env.RETELL_API_KEY?.trim();
  if (!key || key === 'replace-me') return Response.json({ enabled: false });
  try {
    const { recoverRetellCalls } = await import('@/features/calls/adapters/retell-recovery');
    const { createAgentAPostCallComposer } = await import('@/features/calls/adapters/agent-a-post-call-narrative');
    const { PostgresPostCallFollowupStore } = await import('@/features/calls/adapters/postgres-post-call-followup-store');
    const { runPostCallFollowup } = await import('@/features/calls/application/post-call-followup');
    const { createManagedOutboundSender } = await import('@/features/messaging/adapters/managed-outbound');
    const { sql } = await import('@/lib/db/orchestrator');
    const { workspaceSlug } = loadBusinessWorkspaceConfig();
    const counts = await recoverRetellCalls(sql, workspaceSlug, key);
    // Durable retry after a crash between the lifecycle commit and follow-up.
    const line = loadDeploymentLine();
    const pending = await sql`
      SELECT cs.id FROM call_sessions cs JOIN workspaces w ON w.id = cs.workspace_id
      WHERE w.slug = ${workspaceSlug} AND w.status = 'active' AND cs.pilot_quarantined_at IS NULL
        AND studyx_private.whatsapp_line_owns(cs.workspace_id, cs.contact_id, cs.conversation_id, ${line.phoneNumberId}::text, ${line.ownsLegacyRoutes}::boolean)
        AND ((cs.post_call_followup_attempts < 3 AND cs.retell_recovered_at IS NOT NULL AND cs.completed_at > now() - interval '15 minutes'
          AND (cs.analysis_status = 'completed' OR cs.status IN ('failed','no_answer','timed_out')
            OR cs.completed_at < now() - interval '120 seconds')
          AND (cs.post_call_followup_next_at IS NULL OR cs.post_call_followup_next_at <= now())
          )
          -- Short retry of a failed (attempts 1..2) or operationally held (attempts 0) follow-up,
          -- only while the call is under 24 h old so a lasting hold is not retried forever.
          OR (cs.post_call_followup_attempts BETWEEN 0 AND 2 AND cs.post_call_followup_next_at IS NOT NULL
            AND cs.post_call_followup_next_at <= now() AND cs.completed_at > now() - interval '24 hours'))
        AND NOT EXISTS (SELECT 1 FROM channel_events ce WHERE ce.event_kind = 'system_call_result'
          AND ce.external_event_id = 'system:call_result:' || cs.id::text)
        -- Parked on the WhatsApp system job lane: its settler owns the row until it releases it.
        AND cs.post_call_followup_queued_at IS NULL
      ORDER BY cs.retell_recovered_at DESC NULLS LAST LIMIT 3
    `;
    for (const call of pending) {
      await runPostCallFollowup({ trace_id: randomUUID(), call_id: call.id, grace_seconds: 0 }, {
        store: new PostgresPostCallFollowupStore(sql),
        composeFollowup: createAgentAPostCallComposer(),
        sendOutbound: createManagedOutboundSender(sql, undefined, undefined, false, undefined, true),
        log: (event, fields) => logger.info({ event, ...fields }),
      });
    }
    logger.info({ event: 'calls.retell_recovery', ...counts });
    return Response.json({ enabled: true, ...counts });
  } catch {
    return Response.json({ error: 'RETELL_RECOVERY_FAILED' }, { status: 500 });
  }
}
