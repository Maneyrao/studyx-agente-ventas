import { expect, it, vi } from 'vitest';
import { continueAcknowledgedWhatsAppEffects } from '@/features/messaging/application/continue-whatsapp-direct-effects';

const { commerce, calls } = vi.hoisted(() => ({ commerce: vi.fn(), calls: vi.fn() }));
vi.mock('@/features/promotions/application/continue-whatsapp-commerce', () => ({ continueWhatsAppCommerce: commerce }));
vi.mock('@/features/messaging/application/whatsapp-direct-call-dispatch', () => ({ resumeAcknowledgedDirectCalls: calls }));
const owner = { scope: { workspaceId: 'w', wabaId: 'a', phoneNumberId: 'p' }, revision: 3 };
it('does not put commerce on the acknowledged call critical path and joins both effects', async () => {
  const gate = Promise.withResolvers<void>();
  commerce.mockReturnValueOnce(gate.promise);
  calls.mockResolvedValueOnce({ resumed: 1 });
  let done = false;
  const identity = { captureId: 'receipt' };
  const run = continueAcknowledgedWhatsAppEffects(owner, identity).finally(() => { done = true; });
  try {
    await vi.waitFor(() => expect(calls).toHaveBeenCalledWith(owner, identity));
    expect(done).toBe(false);
  } finally { gate.resolve(); }
  expect(await run).toEqual({ resumed: 1 });
});
it('finishes commerce even when the call continuation fails', async () => {
  const gate = Promise.withResolvers<void>();
  commerce.mockReturnValueOnce(gate.promise);
  calls.mockRejectedValueOnce(new Error('call unavailable'));
  const result = continueAcknowledgedWhatsAppEffects(owner, { decisionId: 'd' }).catch(e => e.message);
  gate.resolve();
  expect(await result).toBe('call unavailable');
  expect(commerce).toHaveBeenCalledWith(owner, { decisionId: 'd' });
});
it('waits for dispatch before reporting a commerce failure', async () => {
  const gate = Promise.withResolvers<{ resumed: number }>();
  const identity = { captureId: 'delivered' };
  calls.mockReturnValueOnce(gate.promise);
  commerce.mockRejectedValueOnce(new Error('commerce unavailable'));
  let settled = false;
  const result = continueAcknowledgedWhatsAppEffects(owner, identity)
    .catch(e => e.message).finally(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(calls).toHaveBeenCalledWith(owner, identity));
    expect(settled).toBe(false);
  } finally { gate.resolve({ resumed: 1 }); }
  expect(await result).toBe('commerce unavailable');
});
