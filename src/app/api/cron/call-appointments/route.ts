import { NextRequest, NextResponse } from 'next/server';
import { createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { PostgresCallAppointmentReminders } from '@/features/calls/adapters/postgres-call-appointments';
import { sendCallAppointmentReminders } from '@/features/calls/application/send-call-appointment-reminders';
import { appointmentTemplateConfig, callAppointmentsEnabled } from '@/features/calls/domain/call-appointments';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { loadBotpressManagedMessagingConfig } from '@/lib/config';
import { sql } from '@/lib/db/orchestrator';

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  if (!callAppointmentsEnabled()) return NextResponse.json({ enabled: false });
  if (!loadBotpressManagedMessagingConfig()) {
    return NextResponse.json({ error: 'MANAGED_WHATSAPP_UNAVAILABLE' }, { status: 503 });
  }
  const result = await sendCallAppointmentReminders({
    store: new PostgresCallAppointmentReminders(sql),
    compose: createAgentAPostCallComposer(),
    sender: (destination, template) => createManagedOutboundSender(sql, destination, template),
    template: appointmentTemplateConfig(),
  });
  return NextResponse.json({ enabled: true, ...result });
}
