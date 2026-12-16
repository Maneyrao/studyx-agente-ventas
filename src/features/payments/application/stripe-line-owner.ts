import type { DbClient } from '@/lib/db/types';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';

// For queries aliased as p. A Stripe account can deliver the same signed test
// event to both deployments. Never treat a known pilot contact as legacy,
// even during a route pause or when a deployment lacks a phone number.
type Selection = {paymentId: string} | { minAgeMinutes: number; maxAgeDays: number; limit: number };
export function selectStripePaymentsForLine(db: DbClient, selection: Selection) {
  const scan = 'limit' in selection ? selection : null;
  const id = 'paymentId' in selection ? selection.paymentId : null;
  const line = loadDeploymentLine();
  const pilot = '1313661885166209';
  return db<Array<{
    id: string; contact_id: string; registration_email: string | null; created_at: Date;
    status: string; amount: string; currency: string; checkout_mode: 'payment' | 'subscription';
    provider_session_id: string | null; environment: 'test' | 'live';
  }>>`SELECT p.id, p.contact_id, p.registration_email, p.created_at, p.status, p.amount::text AS amount,
    p.currency, p.checkout_mode, p.provider_session_id, p.environment
    FROM payments p
    WHERE (p.id=${id}::uuid OR (${!!scan}::boolean AND p.status='reserved' AND p.environment='test'
      AND p.provider='stripe' AND p.pilot_quarantined_at IS NULL
      AND p.created_at < now() - make_interval(mins => ${scan?.minAgeMinutes ?? 0})
      AND p.created_at > now() - make_interval(days => ${scan?.maxAgeDays ?? 0})))
    AND (
    studyx_private.whatsapp_line_owns(p.workspace_id, p.contact_id, p.source_conversation_id,
      ${line.phoneNumberId}::text, ${line.ownsLegacyRoutes}::boolean)
    AND CASE WHEN ${line.phoneNumberId}::text = ${pilot} THEN
      p.environment = 'test' AND p.provider = 'stripe' AND p.source_conversation_id IS NOT NULL
      AND EXISTS (SELECT FROM conversations c
        JOIN studyx_private.whatsapp_scoped_identities i ON i.canonical_thread_id=c.channel_thread_id
          AND i.contact_id=c.contact_id AND i.workspace_id=p.workspace_id
        JOIN studyx_private.whatsapp_routes r ON r.workspace_id=i.workspace_id
          AND r.waba_id=i.waba_id AND r.phone_number_id=i.phone_number_id AND r.owner='meta'
        WHERE c.id=p.source_conversation_id AND c.contact_id=p.contact_id AND i.phone_number_id=${pilot})
    ELSE NOT EXISTS (SELECT FROM studyx_private.whatsapp_scoped_identities i
        WHERE i.contact_id=p.contact_id AND i.phone_number_id=${pilot})
    END
  ) ORDER BY p.created_at DESC LIMIT ${scan?.limit ?? 1}`;
}
