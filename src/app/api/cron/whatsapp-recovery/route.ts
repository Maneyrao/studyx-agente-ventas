import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { metric } from '@vercel/functions';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { logger } from '@/lib/observability/structured-log';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const started = Date.now();
  try {
    const secret = process.env.CRON_SECRET;
    const provided = Buffer.from(request.headers.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${secret ?? ''}`);
    if (!secret || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
    const counts = await drainWhatsAppInbox({ deadlineMs: 45_000, limit: 8 });
    return NextResponse.json(counts);
  } catch {
    logger.error({ event: 'whatsapp.inbox.recovery_failed' });
    return NextResponse.json({ error: 'RECOVERY_UNAVAILABLE' }, { status: 503 });
  } finally {
    metric('whatsapp.recovery.handler_ms', Date.now() - started, { operation: 'sweep' });
    metric('whatsapp.recovery.invocations', 1, { operation: 'sweep' });
  }
}
