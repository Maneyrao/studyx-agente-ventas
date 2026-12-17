import { consumePilotTick } from '@/lib/cron/private-7602';
import { pilotDeployment, pilotConfigurationErrors, pilotHeartbeat } from '@/features/messaging/domain/pilot-7602';
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { metric } from '@vercel/functions';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { logger } from '@/lib/observability/structured-log';
import { sweepStaleWhatsAppBatches } from '@/features/messaging/application/sweep-stale-whatsapp-batches';
import { recordCronHeartbeat } from '@/features/observability/application/cron-heartbeat';
import { recoverDirectWhatsAppEffects } from '@/features/messaging/application/recover-whatsapp-direct-effects';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const started = Date.now();
  try {
    const secret = process.env.CRON_SECRET;
    const provided = Buffer.from(request.headers.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${secret ?? ''}`);
    const authorized = pilotDeployment()
      ? await consumePilotTick(request,'/api/cron/whatsapp-recovery')
      : !!secret && provided.length === expected.length && timingSafeEqual(provided, expected);
    if (!authorized) {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
    if (pilotDeployment()) {
      if (pilotConfigurationErrors().length) return NextResponse.json({ error: 'PILOT_NOT_READY' }, { status: 503 });
      // Never purge or settle global work from the pilot. Both recoveries below are bound to the pilot's own line
      // (route scope / phone_number_id) and are best effort: they never block the drain or its heartbeat.
      let recovered: Awaited<ReturnType<typeof recoverDirectWhatsAppEffects>> | null = null;
      try { recovered = await recoverDirectWhatsAppEffects({ deadlineAt: started + 12_000, limit: 20 }); }
      catch { logger.warn({ event: 'whatsapp.evidence.recovery_failed' }); }
      let batches: Awaited<ReturnType<typeof sweepStaleWhatsAppBatches>> | null = null;
      try { batches = await sweepStaleWhatsAppBatches({ limit: 50 }); }
      catch { logger.warn({ event: 'whatsapp.batches.sweep_failed' }); }
      const counts = await drainWhatsAppInbox({ limit: 8, deadlineMs: Math.max(1, 45_000 - (Date.now() - started)) });
      if (counts.failed === 0) await recordCronHeartbeat(pilotHeartbeat);
      return NextResponse.json({ ...counts, recovered, batches }, { status: counts.failed === 0 ? 200 : 503 });
    }
    await recordCronHeartbeat('whatsapp-recovery');
    let recovered: Awaited<ReturnType<typeof recoverDirectWhatsAppEffects>> | null = null;
    try { recovered = await recoverDirectWhatsAppEffects({ deadlineAt: started+12_000, limit:20 }); }
    catch { logger.warn({event:'whatsapp.evidence.recovery_failed'}); }
    let batches: Awaited<ReturnType<typeof sweepStaleWhatsAppBatches>> | null = null;
    try {
      batches = await sweepStaleWhatsAppBatches({ limit: 50 });
      if (batches.stuck > 0) {
        metric('whatsapp.batches.stuck', batches.stuck, { operation: 'sweep' });
        logger.warn({ event: 'whatsapp.batches.stuck', stuck: batches.stuck });
      }
    } catch { logger.warn({ event: 'whatsapp.batches.sweep_failed' }); }
    try { // Retention of the attempt diagnostics (30 days); best effort.
      const { sql } = await import('@/lib/db/orchestrator');
      await sql`SELECT studyx_private.turn_attempt_diagnostics_purge(30, 2000)`;
    } catch { logger.warn({ event: 'whatsapp.attempt_diagnostics.purge_failed' }); }
    const counts = await drainWhatsAppInbox({ deadlineMs: Math.max(1,45_000-(Date.now()-started)), limit: 8 });
    return NextResponse.json({...counts,recovered,batches});
  } catch {
    logger.error({ event: 'whatsapp.inbox.recovery_failed' });
    return NextResponse.json({ error: 'RECOVERY_UNAVAILABLE' }, { status: 503 });
  } finally {
    metric('whatsapp.recovery.handler_ms', Date.now() - started, { operation: 'sweep' });
    metric('whatsapp.recovery.invocations', 1, { operation: 'sweep' });
  }
}
