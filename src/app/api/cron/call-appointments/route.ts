import { sendSilenceOffers } from '@/features/conversation/application/silence-call-offers';
import { composeSilenceOffer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { NextRequest, NextResponse } from 'next/server';
import { chatFollowupsEnabled } from '@/shared/conversation/chat-followup';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import { sendChatFollowups } from '@/features/conversation/application/send-chat-followups';
import { createAgentAChatFollowupComposer, createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { PostgresCallAppointmentReminders } from '@/features/calls/adapters/postgres-call-appointments';
import { sendCallAppointmentReminders } from '@/features/calls/application/send-call-appointment-reminders';
import { appointmentTemplateConfig, callAppointmentsEnabled } from '@/features/calls/domain/call-appointments';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { metric } from '@vercel/functions';
import { sql } from '@/lib/db/orchestrator';
import { runBackgroundJobs } from './background-jobs';

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  const callsEnabled = callAppointmentsEnabled();
  const chatEnabled = chatFollowupsEnabled();
  const silenceEnabled = process.env.STUDYX_SILENCE_CALL_OFFERS_ENABLED === 'true';
  const phoneId = process.env.STUDYX_SILENCE_CALL_PHONE_NUMBER_ID?.trim();
  // Isolated and concurrent: never delays or breaks the appointment work below.
  const background = runBackgroundJobs({ deadlineAt: Date.now() + maxDuration * 1000 });
  if (!callsEnabled && !chatEnabled && !silenceEnabled) return NextResponse.json({ enabled: false, ...await background });
  const [calls, chat, silence] = await Promise.all([
    callsEnabled ? sendCallAppointmentReminders({
      store: new PostgresCallAppointmentReminders(sql),
      compose: createAgentAPostCallComposer(),
      sender: (destination, template) => createManagedOutboundSender(sql, destination, template, false, undefined, true),
      template: appointmentTemplateConfig(),
    }) : null,
    chatEnabled ? sendChatFollowups({
      store: new PostgresChatFollowups(sql),
      compose: createAgentAChatFollowupComposer(),
      sender: (destination) => createManagedOutboundSender(sql, destination, undefined, true, undefined, true),
    }) : null,
    silenceEnabled && phoneId ? sendSilenceOffers(sql, { ...loadBusinessWorkspaceConfig(), phoneId }, {
      compose: composeSilenceOffer,
      sender: (destination, beforeSend) => createManagedOutboundSender(sql, destination, undefined, true, beforeSend, true),
    }).catch(() => ({ error: 'SILENCE_OFFERS_UNAVAILABLE' })) : null,
  ]);
  const backgroundResult = await background;
  metric('studyx.followups.completed', 1, { calls: calls ? 'enabled' : 'disabled', chat: chat ? 'enabled' : 'disabled' });
  if (silenceEnabled && (!silence || 'error' in silence)) {
    return NextResponse.json({ error: 'SILENCE_OFFERS_UNAVAILABLE' }, { status: 503 });
  }
  return NextResponse.json({ enabled: true, ...backgroundResult, ...(silence ? { silence_offers: silence } : {}), ...calls, ...(chat ? { chat_followups: chat } : {}) });
}
