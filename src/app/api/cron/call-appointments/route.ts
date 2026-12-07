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
import { loadBotpressManagedMessagingConfig } from '@/lib/config';
import { sql } from '@/lib/db/orchestrator';

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  const callsEnabled = callAppointmentsEnabled();
  const chatEnabled = chatFollowupsEnabled();
  const silenceEnabled = process.env.STUDYX_SILENCE_CALL_OFFERS_ENABLED === 'true';
  const phoneId = process.env.STUDYX_SILENCE_CALL_PHONE_NUMBER_ID?.trim();
  if (!callsEnabled && !chatEnabled && !silenceEnabled) return NextResponse.json({ enabled: false });
  if (!loadBotpressManagedMessagingConfig()) {
    return NextResponse.json({ error: 'MANAGED_WHATSAPP_UNAVAILABLE' }, { status: 503 });
  }
  const [calls, chat, silence] = await Promise.all([
    callsEnabled ? sendCallAppointmentReminders({
      store: new PostgresCallAppointmentReminders(sql),
      compose: createAgentAPostCallComposer(),
      sender: (destination, template) => createManagedOutboundSender(sql, destination, template),
      template: appointmentTemplateConfig(),
    }) : null,
    chatEnabled ? sendChatFollowups({
      store: new PostgresChatFollowups(sql),
      compose: createAgentAChatFollowupComposer(),
      sender: (destination) => createManagedOutboundSender(sql, destination, undefined, true),
    }) : null,
    silenceEnabled && phoneId ? sendSilenceOffers(sql, { ...loadBusinessWorkspaceConfig(), phoneId }, {
      compose: composeSilenceOffer,
      sender: (destination, beforeSend) => createManagedOutboundSender(sql, destination, undefined, true, beforeSend),
    }).catch(() => ({ error: 'SILENCE_OFFERS_UNAVAILABLE' })) : null,
  ]);
  if (silenceEnabled && (!silence || 'error' in silence)) {
    return NextResponse.json({ error: 'SILENCE_OFFERS_UNAVAILABLE' }, { status: 503 });
  }
  return NextResponse.json({ enabled: true, ...(silence ? { silence_offers: silence } : {}), ...calls, ...(chat ? { chat_followups: chat } : {}) });
}
