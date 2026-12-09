import type { WhatsAppScope } from '../ports/whatsapp-route';
import { continueWhatsAppCommerce } from '@/features/promotions/application/continue-whatsapp-commerce';

/** One continuation for immediate, later and recovered evidence. Each effect revalidates its own permission. */
export async function continueAcknowledgedWhatsAppEffects(ownership: { scope: WhatsAppScope; revision: number },
  identity: { captureId: string; decisionId?: never } | { decisionId: string; captureId?: never }) {
  await continueWhatsAppCommerce(ownership,identity);
  const { resumeAcknowledgedDirectCalls } = await import('./whatsapp-direct-call-dispatch');
  return resumeAcknowledgedDirectCalls(ownership, identity);
}
