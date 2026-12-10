import type { WhatsAppScope } from '../ports/whatsapp-route';
import { continueWhatsAppCommerce } from '@/features/promotions/application/continue-whatsapp-commerce';

/** One continuation for immediate, later and recovered evidence. Each effect revalidates its own permission. */
export async function continueAcknowledgedWhatsAppEffects(ownership: { scope: WhatsAppScope; revision: number },
  identity: { captureId: string; decisionId?: never } | { decisionId: string; captureId?: never }) {
  // Both continuations independently verify the receipt. Join even on error so
  // the worker cannot release this job while the other effect is still running.
  const [call, commerce] = await Promise.allSettled([
    import('./whatsapp-direct-call-dispatch').then(({ resumeAcknowledgedDirectCalls }) =>
      resumeAcknowledgedDirectCalls(ownership, identity)),
    continueWhatsAppCommerce(ownership, identity),
  ]);
  if (call.status === 'rejected') throw call.reason;
  if (commerce.status === 'rejected') throw commerce.reason;
  return call.value;
}
