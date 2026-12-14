import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.resetModules(); vi.doUnmock('@/features/fulfillment/post-sale/service'); });

it('the minute-cron reconciler does not run the post-sale retry loop inline for a recovered payment', async () => {
  const runPostSalePipeline = vi.fn();
  const upsert = vi.fn(async () => undefined);
  const flush = vi.fn(async () => undefined);
  let onRecovered: ((id: string) => Promise<void>) | undefined;
  vi.doMock('@/features/fulfillment/post-sale/service', () => ({ runPostSalePipeline }));
  vi.doMock('@/lib/services/projection.service', () => ({ upsertVerifiedPaymentProjection: upsert }));
  vi.doMock('@/lib/services/sheet-projection-trigger', () => ({ flushSheetProjectionsAfterMutation: flush }));
  vi.doMock('@/lib/db/orchestrator', () => ({ sql: {} }));
  vi.doMock('@/features/payments/application/reconcile-sandbox-payments', () => ({
    loadSandboxReconcilerStripe: () => ({}),
    reconcileSandboxPayments: async (deps: { onRecovered: (id: string) => Promise<void> }) => { onRecovered = deps.onRecovered; return null; },
  }));
  const { runBackgroundJobs } = await import('@/app/api/cron/call-appointments/background-jobs');
  await runBackgroundJobs({ now: () => new Date('2026-12-13T10:05:10Z'), enrollment: async () => ({ enabled: false }) as never });
  await onRecovered!('payment-1');
  expect(runPostSalePipeline).not.toHaveBeenCalled();
  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'payment-1' }));
  expect(flush).toHaveBeenCalledOnce();
});
