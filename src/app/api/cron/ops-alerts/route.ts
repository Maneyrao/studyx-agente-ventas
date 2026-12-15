import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import { recordCronHeartbeat } from '@/features/observability/application/cron-heartbeat';
import { runOpsAlerts } from '@/features/observability/application/ops-alerts';
export const maxDuration = 30;
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret ?? ''}`);
  if (!secret || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  await recordCronHeartbeat('ops-alerts');
  try { return NextResponse.json(await runOpsAlerts(sql)); }
  catch {
    logger.error({ event: 'ops.alerts_failed' });
    return NextResponse.json({ error: 'OPS_ALERTS_UNAVAILABLE' }, { status: 503 });
  }
}
