import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Retell event route boundary', () => {
  it('rejects an anonymous request before selecting a provider branch', async () => {
    vi.stubEnv('XENDRA_ORCHESTRATOR_SECRET', 'configured-xendra-secret');
    vi.stubEnv('RETELL_API_KEY', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres@127.0.0.1:55433/studyx_test');
    const { POST } = await import('@/app/retell/eventos/route');

    const response = await POST(new Request('http://localhost/retell/eventos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'UNAUTHORIZED' });
  });

  it.each([
    ['ended', 'no_answer', false, 'immediate'], ['ended', 'failed', false, 'immediate'],
    ['ended', 'timed_out', false, 'immediate'], ['analyzed', 'completed', true, 'immediate'],
    ['ended', 'completed', true, 'immediate'], ['ended', 'completed', false, 'delayed'],
    ['analyzed', 'in_progress', true, 'none'], ['started', 'in_progress', false, 'none'],
  ] as const)('routes %s/%s analysisReady=%s to %s', async (eventType, callStatus, analysisReady, timing) => {
    vi.useFakeTimers();
    const runPostCallFollowup = vi.fn(async () => ({
      trace_id: 'trace',
      examined: 1,
      sent: 1,
      revoked: 0,
      skipped: 0,
      failed: 0,
      findings: [],
    }));
    const backgroundTasks: Array<() => Promise<void>> = [];
    const after = vi.fn((work: () => Promise<void>) => { backgroundTasks.push(work); });

    const info = vi.fn();
    vi.doMock('@/lib/observability/structured-log', () => ({ logger: { info, error: vi.fn() } }));
    vi.doMock('next/server', () => ({ after }));
    vi.doMock('@/lib/db/orchestrator', () => ({ sql: {} }));
    vi.doMock('@/features/calls/adapters/postgres-call-store', () => ({
      PostgresCallStore: class {},
    }));
    vi.doMock('@/features/calls/adapters/postgres-post-call-followup-store', () => ({
      PostgresPostCallFollowupStore: class {},
    }));
    vi.doMock('@/features/messaging/adapters/managed-outbound', () => ({
      createManagedOutboundSender: vi.fn(() => vi.fn()),
    }));
    vi.doMock('@/features/calls/application/post-call-followup', () => ({ runPostCallFollowup }));
    vi.doMock('@/features/calls/application/retell-webhook', () => ({
      handleRetellWebhook: vi.fn(),
      handleXendraRelayedRetellWebhook: vi.fn(async (_request, dependencies) => {
        await dependencies.afterPersisted({
          callId: '7c2c4052-54dd-4125-bf6f-b7cf91a244df',
          eventId: 'retell:synthetic-event',
          eventType,
          callStatus,
          analysisReady,
        });
        return new Response(null, { status: 204 });
      }),
    }));

    vi.stubEnv('XENDRA_ORCHESTRATOR_SECRET', 'configured-xendra-secret');
    vi.stubEnv('RETELL_API_KEY', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres@127.0.0.1:55433/studyx_test');

    const { POST } = await import('@/app/retell/eventos/route');
    const response = await POST(new Request('http://localhost/retell/eventos', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studyx-orchestrator-secret': 'configured-xendra-secret',
        'x-studyx-event': 'call_ended',
      },
      body: '{}',
    }));

    expect(response.status).toBe(204);
    expect(runPostCallFollowup).not.toHaveBeenCalled();
    if (timing === 'none') {
      expect(backgroundTasks).toHaveLength(0);
      return;
    }
    expect(backgroundTasks).toHaveLength(1);
    const task = backgroundTasks[0]();
    if (timing === 'delayed') {
      await vi.advanceTimersByTimeAsync(124_999);
      expect(runPostCallFollowup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await task;
    expect(runPostCallFollowup).toHaveBeenCalledTimes(1);
    expect(runPostCallFollowup).toHaveBeenCalledWith(
      expect.objectContaining({
        call_id: '7c2c4052-54dd-4125-bf6f-b7cf91a244df',
        grace_seconds: timing === 'delayed' ? 120 : 0,
      }),
      expect.any(Object),
    );
    expect(after).toHaveBeenCalledTimes(1);
    const scheduled = info.mock.calls.find(([fields]) => fields.event === 'calls.retell_followup.scheduled')![0];
    expect(scheduled).toMatchObject({ event_id: 'retell:synthetic-event', trace_id: expect.any(String) });
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'calls.retell_followup.task_started',
      event_id: scheduled.event_id, trace_id: scheduled.trace_id }));
    expect(runPostCallFollowup).toHaveBeenCalledWith(expect.objectContaining({ trace_id: scheduled.trace_id }), expect.any(Object));
  });
});
