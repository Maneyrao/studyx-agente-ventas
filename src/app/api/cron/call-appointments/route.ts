import { consumePilotTick } from '@/lib/cron/private-7602';
import { sendSilenceOffers } from '@/features/conversation/application/silence-call-offers';
import { composeSilenceOffer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { pilotOwnershipReady } from '@/features/messaging/adapters/pilot-7602-ownership';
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
import { BUDGET_EXHAUSTED, createCronBudget } from '@/lib/cron/budget';
import { logger } from '@/lib/observability/structured-log';
import { runBackgroundJobs } from './background-jobs';
import { runPilotRecovery } from '@/features/fulfillment/pilot-recovery';

export const maxDuration = 60;
/** Left free after the appointment arms so the route can still answer. */
const ARM_RESERVE_MS = 5_000;

export async function GET(request: NextRequest) {
  const authorized = pilotDeployment()
    ? await consumePilotTick(request,'/api/cron/call-appointments')
    : !!process.env.CRON_SECRET && request.headers.get('authorization') === `Bearer ${process.env.CRON_SECRET}`;
  if (!authorized) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  const pilot = pilotDeployment();
  if (pilot && !await pilotOwnershipReady(sql)) return NextResponse.json({ error: 'PILOT_SCOPE_DENIED' }, {status:503});
  const callsEnabled = callAppointmentsEnabled();
  const chatEnabled = chatFollowupsEnabled();
  const silenceEnabled = process.env.STUDYX_SILENCE_CALL_OFFERS_ENABLED === 'true';
  const phoneId = process.env.STUDYX_SILENCE_CALL_PHONE_NUMBER_ID?.trim();
  const deadlineAt = Date.now() + maxDuration * 1000;
  const budget = createCronBudget({ deadlineAt });
  // Composers retry on their own (2 attempts x 15 s, twice for silence offers): without a route-level
  // deadline a slow provider kept every run alive until the platform killed it at 60 s. An arm that
  // outlives the budget is abandoned; its rows keep their lease and are retried by a later run.
  const arm = <T>(name: string, work: Promise<T> | null) => work && budget.within(work, ARM_RESERVE_MS).catch((error: unknown) => {
    if (!(error instanceof Error) || error.message !== BUDGET_EXHAUSTED) throw error;
    logger.warn({ event: 'cron.call_appointments.arm_budget_exhausted', arm: name });
    return { budget_exhausted: true } as const;
  });
  // Isolated and concurrent: never delays or breaks the appointment work below.
  // The pilot never runs the global background jobs (they would touch the other line's rows in the shared database):
  // it resumes only its own contact's deferred effects (Central, post-sale, Sheets, post-call follow-up).
  const background = pilot
    ? runPilotRecovery({ deadlineAt }).then(pilot_recovery => ({ pilot_recovery }))
        .catch(() => { logger.warn({ event: 'cron.call_appointments.pilot_recovery_failed' }); return {}; })
    : runBackgroundJobs({ deadlineAt });
  if (!callsEnabled && !chatEnabled && !silenceEnabled) return NextResponse.json({ enabled: false, ...await background });
  const [calls, chat, silence] = await Promise.all([
    arm('calls', callsEnabled ? sendCallAppointmentReminders({
      budget,
      store: new PostgresCallAppointmentReminders(sql),
      compose: createAgentAPostCallComposer(),
      sender: (destination, template) => createManagedOutboundSender(sql, destination, template, false, undefined, true),
      template: appointmentTemplateConfig(),
    }) : null),
    arm('chat', chatEnabled ? sendChatFollowups({
      store: new PostgresChatFollowups(sql),
      compose: createAgentAChatFollowupComposer(),
      sender: (destination) => createManagedOutboundSender(sql, destination, undefined, true, undefined, true),
    }) : null),
    arm('silence', silenceEnabled && phoneId ? sendSilenceOffers(sql, { ...loadBusinessWorkspaceConfig(), phoneId }, {
      compose: composeSilenceOffer,
      sender: (destination, beforeSend) => createManagedOutboundSender(sql, destination, undefined, true, beforeSend, true),
    }).catch(() => ({ error: 'SILENCE_OFFERS_UNAVAILABLE' })) : null),
  ]);
  const backgroundResult = await background;
  metric('studyx.followups.completed', 1, { calls: calls ? 'enabled' : 'disabled', chat: chat ? 'enabled' : 'disabled' });
  if (silenceEnabled && (!silence || 'error' in silence)) {
    return NextResponse.json({ error: 'SILENCE_OFFERS_UNAVAILABLE' }, { status: 503 });
  }
  return NextResponse.json({ enabled: true, ...backgroundResult, ...(silence ? { silence_offers: silence } : {}), ...calls, ...(chat ? { chat_followups: chat } : {}) });
}
