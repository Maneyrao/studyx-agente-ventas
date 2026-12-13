import { metric } from '@vercel/functions';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import {
  type PersistedLifecycleEvent,
  handleRetellWebhook,
  handleXendraRelayedRetellWebhook,
} from '@/features/calls/application/retell-webhook';
import { createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { logger } from '@/lib/observability/structured-log';
import type postgres from 'postgres';
import type { PostCallFollowupDependencies } from '@/features/calls/application/post-call-followup';
import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { TERMINAL_CALL_STATUSES } from '@/features/calls/domain/call-state';

const POST_CALL_ANALYSIS_GRACE_MS = 125_000;

function waitForAnalysisGrace(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, POST_CALL_ANALYSIS_GRACE_MS));
}

export interface RetellEventHandlerDependencies {
  readonly waitForAnalysis?: (callId: string) => Promise<void>;
  readonly getSql?: () => Promise<postgres.Sql>;
  readonly composeFollowup?: PostCallFollowupDependencies['composeFollowup'];
  readonly sendOutbound?: PostCallFollowupDependencies['sendOutbound'];
}

/** Shared HTTP boundary: tests run this in a real Next server, including after(). */
export function createRetellEventHandler(deps: RetellEventHandlerDependencies = {}) {
  return async function POST(request: Request): Promise<Response> {
    const isXendraRelay = request.headers.has('x-studyx-orchestrator-secret')
      || request.headers.has('x-studyx-event');
    const isDirectRetell = request.headers.has('x-retell-signature');
    if (!isXendraRelay && !isDirectRetell) {
      return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
    const orchestratorSecret = process.env.XENDRA_ORCHESTRATOR_SECRET?.trim();
    const apiKey = process.env.RETELL_API_KEY?.trim();
    if (isXendraRelay && !orchestratorSecret) {
      return Response.json({ error: 'XENDRA_RELAY_MISCONFIGURED' }, { status: 500 });
    }
    if (!isXendraRelay && !apiKey) {
      return Response.json({ error: 'RETELL_WEBHOOK_MISCONFIGURED' }, { status: 500 });
    }

    try {
      const sql = deps.getSql ? await deps.getSql() : (await import('@/lib/db/orchestrator')).sql;
      const calls = new PostgresCallStore(sql);
      const afterPersisted = async (event: PersistedLifecycleEvent) => {
        const traceId = randomUUID();
        metric('studyx.voice.event',1,{kind:event.eventType,status:event.callStatus});
        logger.info({ event: 'calls.retell_followup.projected', call_id: event.callId, event_type: event.eventType, status: event.callStatus, analysis_ready: event.analysisReady, event_id: event.eventId, trace_id: traceId });
        // Retell can report the analysis before the end. Only a terminal
        // projection can resume WhatsApp, regardless of delivery order.
        if (event.eventType === 'started' || !TERMINAL_CALL_STATUSES.some(status => status === event.callStatus)) return;
        const followUp = async (graceSeconds: number) => runPostCallFollowup(
          { trace_id: traceId, call_id: event.callId, grace_seconds: graceSeconds },
          {
            store: new PostgresPostCallFollowupStore(sql),
            composeFollowup: deps.composeFollowup ?? createAgentAPostCallComposer(),
            sendOutbound: deps.sendOutbound ?? createManagedOutboundSender(sql, undefined, undefined, false, undefined, true),
            log: (name, fields) => logger.info({ event: name, ...fields }),
          },
        );

        const immediate = event.analysisReady
          || ['no_answer', 'timed_out', 'failed'].includes(event.callStatus);
        const path = immediate ? 'immediate' : 'backup';
        logger.info({ event: 'calls.retell_followup.scheduled', call_id: event.callId, event_type: event.eventType, path, event_id: event.eventId, trace_id: traceId });
        try {
          // Acknowledge the durable lifecycle event before composition: the
          // model's bounded 30s can exceed the provider webhook's HTTP deadline.
          after(async () => {
            logger.info({ event: 'calls.retell_followup.task_started', call_id: event.callId, event_type: event.eventType, path, event_id: event.eventId, trace_id: traceId });
            try {
              if (!immediate) await (deps.waitForAnalysis ?? waitForAnalysisGrace)(event.callId);
              await followUp(immediate ? 0 : 120);
            } catch {
              logger.error({ event: 'calls.retell_followup.failed', call_id: event.callId, event_id: event.eventId, trace_id: traceId });
            }
          });
        } catch {
          // Scheduling cannot rewrite an event that has already been committed.
          // Its missing completion marker remains eligible for the daily sweep.
          logger.error({ event: 'calls.retell_followup.schedule_failed', call_id: event.callId, event_id: event.eventId, trace_id: traceId });
        }
      };
      if (isXendraRelay) {
        return await handleXendraRelayedRetellWebhook(request, {
          orchestratorSecret: orchestratorSecret!,
          calls,
          afterPersisted,
        });
      }
      return await handleRetellWebhook(request, {
        apiKey: apiKey!,
        calls,
        afterPersisted,
      });
    } catch {
      return Response.json({ error: 'RETELL_EVENT_PERSISTENCE_FAILED' }, { status: 500 });
    }
  };
}
