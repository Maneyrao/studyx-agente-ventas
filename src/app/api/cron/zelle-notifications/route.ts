import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import { recordCronHeartbeat } from '@/features/observability/application/cron-heartbeat';
import { runPendingZelleNotifications } from '@/features/payments/application/zelle-claims';
import { isZelleEnabled } from '@/features/payments/domain/zelle';

export const maxDuration = 30;
export const dynamic = 'force-dynamic';

/** Retries every Zelle aviso that is still pending (failed delivery or a post-commit miss). */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret ?? ''}`);
  if (!secret || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  if (!isZelleEnabled()) return NextResponse.json({ enabled: false });
  await recordCronHeartbeat('zelle-notifications');
  try { return NextResponse.json({ enabled: true, ...(await runPendingZelleNotifications(sql)) }); }
  catch {
    logger.error({ event: 'zelle.notifications_failed' });
    return NextResponse.json({ error: 'ZELLE_NOTIFICATIONS_UNAVAILABLE' }, { status: 503 });
  }
}
