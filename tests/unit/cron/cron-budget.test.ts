import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCronBudget, BUDGET_EXHAUSTED } from '@/lib/cron/budget';
import { sendCallAppointmentReminders, type DueCallAppointment } from '@/features/calls/application/send-call-appointment-reminders';

const appointment: DueCallAppointment = {
  id: 'appointment-1', revision: 1, call_id: 'call-1', workspace_id: 'workspace-1',
  contact_id: 'contact-1', conversation_id: 'conversation-1', destination: 'conv_botpress',
  academy_name: 'StudyX', contact_name: 'Gabriel', reminder_text: null,
  use_template: false, user_phone: '+5491100000000', bot_phone_number_id: '1234',
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-16T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('cron budget', () => {
  it('reports remaining time and whether a reserve still fits', () => {
    const budget = createCronBudget({ deadlineAt: Date.now() + 60_000 });
    expect(budget.remaining()).toBe(60_000);
    expect(budget.hasBudget(20_000)).toBe(true);
    vi.advanceTimersByTime(45_000);
    expect(budget.hasBudget(20_000)).toBe(false);
  });

  it('rejects a call that outlives the deadline minus the reserve instead of waiting for the platform kill', async () => {
    const budget = createCronBudget({ deadlineAt: Date.now() + 60_000 });
    const hung = new Promise<string>(() => {});
    const outcome = budget.within(hung, 5_000).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(await outcome).toBe(BUDGET_EXHAUSTED);
  });

  it('passes through the result of a call that finishes in time', async () => {
    const budget = createCronBudget({ deadlineAt: Date.now() + 60_000 });
    await expect(budget.within(Promise.resolve('ok'), 5_000)).resolves.toBe('ok');
  });
});

describe('call appointment reminders under a time budget', () => {
  const harness = () => {
    const store = {
      expire: vi.fn(async () => {}),
      claimDue: vi.fn(async () => [appointment]),
      prepare: vi.fn(async () => true),
      finish: vi.fn(async () => {}),
    };
    const send = vi.fn(async () => ({ outcome: 'sent' as const, channel: 'whatsapp' as const,
      deliveryId: 'd', providerMessageId: 'm', reason: null }));
    return { store, send, sender: vi.fn(() => send) };
  };

  it('does not claim anything when too little of the function time remains', async () => {
    const h = harness();
    const budget = createCronBudget({ deadlineAt: Date.now() + 10_000 });
    const out = await sendCallAppointmentReminders({ ...h, compose: vi.fn(async () => 'x'), budget });
    expect(out).toEqual({ sent: 0, blocked: 0, retryable: 0 });
    expect(h.store.expire).not.toHaveBeenCalled();
    expect(h.store.claimDue).not.toHaveBeenCalled();
  });

  it('gives up on a hung composer before the deadline and leaves the lease for a later retry', async () => {
    const h = harness();
    const compose = vi.fn(() => new Promise<string>(() => {}));
    const budget = createCronBudget({ deadlineAt: Date.now() + 60_000 });
    const run = sendCallAppointmentReminders({ ...h, compose, budget });
    await vi.advanceTimersByTimeAsync(55_000);
    expect(await run).toEqual({ sent: 0, blocked: 0, retryable: 1 });
    expect(h.store.finish).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
});
