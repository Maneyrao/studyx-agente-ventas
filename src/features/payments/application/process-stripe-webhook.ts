import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { ownsPrivate7602Operation } from '@/features/messaging/adapters/pilot-7602-ownership';
import { selectStripePaymentsForLine } from './stripe-line-owner';
import type postgres from 'postgres';
import type Stripe from 'stripe';
import { logger } from '@/lib/observability/structured-log';
import { recordPaymentEvent } from './record-payment-event';
import type { PaymentStateEvent } from '../domain/payment-state';

/**
 * Verifies and records one Stripe webhook delivery.
 *
 * Order of defenses:
 *   1. Stripe-Signature verified against the RAW body — absent/invalid → 400
 *      and the ledger is never touched.
 *   2. Only checkout.session.* events we understand act on the ledger; other
 *      event types are acknowledged untouched (200) so Stripe stops retrying.
 *   3. The payment is located by metadata.payment_id for API-created Checkout
 *      Sessions or by client_reference_id for an approved shared Payment Link.
 *      It must match the persisted provider_session_id (or attach once).
 *   4. `paid` requires payment_status === 'paid' AND the session's
 *      amount_total/currency to equal the canonical payment amount. A
 *      manipulated amount never marks paid.
 *   5. State + events + the single fulfillment job are persisted through
 *      recordPaymentEvent (dedup by event id, terminal states never regress)
 *      and the response returns immediately after persisting — fulfillment
 *      and projections (Sheets, enrollment) run from their own queues, never
 *      inside this webhook.
 */

interface StripeSessionPayload {
  id?: string;
  client_reference_id?: string | null;
  mode?: 'payment' | 'setup' | 'subscription';
  payment_status?: string;
  amount_total?: number | null;
  currency?: string | null;
  metadata?: Record<string, string | undefined>;
}

export interface StripeWebhookDeps {
  db: postgres.Sql;
  stripe: Stripe;
  webhookSecret: string;
  expectedEnvironment?: 'test' | 'live';
}

export interface StripeWebhookResult {
  status: number;
  body: Record<string, unknown>;
  /** Internal correlation only; the HTTP route never returns it to Stripe. */
  verifiedPaymentId?: string;
}

const HANDLED_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function toCents(amount: string): number {
  return Math.round(Number(amount) * 100);
}

export async function processStripeWebhook(
  rawBody: string,
  signature: string | null,
  deps: StripeWebhookDeps
): Promise<StripeWebhookResult> {
  if (!signature) {
    return { status: 400, body: { error: 'SIGNATURE_REQUIRED' } };
  }

  let event: Stripe.Event;
  try {
    event = await deps.stripe.webhooks.constructEventAsync(
      rawBody,
      signature,
      deps.webhookSecret
    );
  } catch {
    // Never echo the failure detail: it can contain header fragments.
    return { status: 400, body: { error: 'SIGNATURE_INVALID' } };
  }

  return applyStripeEvent(event, deps);
}

/** Recover a missed sandbox webhook from Stripe itself. Never trust a caller-supplied payload. */
export async function recoverSandboxCheckout(
  deps: Pick<StripeWebhookDeps, 'db' | 'stripe'>,
  input: { eventId: string; paymentId: string; contactId: string },
): Promise<StripeWebhookResult> {
  const event = await deps.stripe.events.retrieve(input.eventId);
  if (event.id !== input.eventId || event.livemode !== false || event.type !== 'checkout.session.completed') {
    throw new Error('UNEXPECTED_STRIPE_EVENT');
  }
  const session = event.data.object;
  if (session.livemode !== false || session.status !== 'complete' || session.payment_status !== 'paid'
    || session.client_reference_id !== input.paymentId || !session.payment_link
    || (session.metadata?.payment_id && session.metadata.payment_id !== input.paymentId)) {
    throw new Error('UNVERIFIED_SANDBOX_CHECKOUT');
  }
  const current = await deps.stripe.checkout.sessions.retrieve(session.id);
  if (current.id !== session.id || current.livemode !== false || current.status !== 'complete'
    || current.payment_status !== 'paid' || current.client_reference_id !== input.paymentId
    || current.payment_link !== session.payment_link || current.amount_total !== session.amount_total
    || current.currency !== session.currency || current.mode !== session.mode) {
    throw new Error('CHECKOUT_STATE_MISMATCH');
  }
  const link = await deps.stripe.paymentLinks.retrieve(String(session.payment_link));
  if (link.livemode !== false || !link.url.startsWith('https://buy.stripe.com/test_')) throw new Error('INVALID_TEST_LINK');
  const [payment] = await deps.db`
    SELECT p.id FROM payments p
    WHERE p.id=${input.paymentId}::uuid AND p.contact_id=${input.contactId}::uuid
      AND p.environment='test' AND p.provider='stripe' AND p.pilot_quarantined_at IS NULL
      AND p.status IN ('reserved','pending','paid') AND (p.provider_session_id IS NULL OR p.provider_session_id=${session.id})
      AND p.checkout_mode=${session.mode} AND p.amount*100=${session.amount_total}
      AND lower(p.currency)=${session.currency} AND lower(p.registration_email)=${session.customer_details?.email?.toLowerCase() ?? null}
      AND split_part(p.checkout_url,'?',1)=${link.url}
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM payment_reconciliation_cases c WHERE c.payment_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM payments other WHERE other.id<>p.id AND other.contact_id=p.contact_id
        AND other.workspace_id=p.workspace_id AND other.offering_id=p.offering_id AND other.status='paid')
  `;
  if (!payment) throw new Error('SANDBOX_PAYMENT_MISMATCH');
  return applyStripeEvent(event, { db: deps.db, expectedEnvironment: 'test' });
}

async function applyStripeEvent(event: Stripe.Event, deps: Pick<StripeWebhookDeps, 'db' | 'expectedEnvironment'>): Promise<StripeWebhookResult> {
  if (!HANDLED_EVENTS.has(event.type)) {
    return { status: 200, body: { outcome: 'unhandled_event_type' } };
  }
  const eventEnvironment = event.livemode === false ? 'test'
    : event.livemode === true ? 'live' : null;
  if (!eventEnvironment || (deps.expectedEnvironment && eventEnvironment !== deps.expectedEnvironment)) {
    return { status: 200, body: { outcome: 'environment_mismatch' } };
  }

  const session = event.data.object as StripeSessionPayload;
  const paymentId = session.metadata?.payment_id ?? session.client_reference_id ?? undefined;
  const sessionId = session.id;
  if (!paymentId || !UUID_PATTERN.test(paymentId) || !sessionId) {
    logger.warn({ event: 'payments.webhook.metadata_missing', event_id: event.id });
    return { status: 200, body: { outcome: 'metadata_missing' } };
  }

  if (pilotDeployment() && (eventEnvironment !== 'test' || deps.expectedEnvironment !== 'test'
    || (session.client_reference_id && session.client_reference_id !== paymentId)
    || !await ownsPrivate7602Operation(deps.db, paymentId, 'payment'))) {
    return { status: 200, body: { outcome: 'other_line' } };
  }
  const payments = await selectStripePaymentsForLine(deps.db, { paymentId });
  const payment = payments[0];
  if (!payment) {
    logger.warn({ event: 'payments.webhook.payment_not_found', event_id: event.id });
    return { status: 200, body: { outcome: 'payment_not_found' } };
  }
  if (payment.environment !== eventEnvironment) {
    logger.warn({ event: 'payments.webhook.environment_mismatch', payment_id: payment.id, event_id: event.id });
    return { status: 200, body: { outcome: 'environment_mismatch' } };
  }

  if (payment.provider_session_id !== null && payment.provider_session_id !== sessionId) {
    // Fail closed: a signed event about some OTHER session cannot act here.
    await recordPaymentEvent(deps.db, {
      payment_id: payment.id,
      provider: 'stripe',
      provider_event_id: event.id,
      event: { type: 'checkout_amount_mismatch' },
      payload: { anomaly: 'SESSION_MISMATCH', session_id: sessionId },
    });
    logger.warn({ event: 'payments.webhook.session_mismatch', payment_id: payment.id, event_id: event.id });
    return { status: 200, body: { outcome: 'session_mismatch' } };
  }

  if (payment.provider_session_id === null
    || (payment.provider_session_id === sessionId && payment.status === 'creating_checkout')) {
    // A shared Payment Link creates its Checkout Session at Stripe, after the
    // canonical reservation. Replay the same two transitions as our API
    // checkout path before applying the provider event. Re-entered when a
    // previous delivery died after the session UPDATE but before
    // `checkout_created` (payment stuck in creating_checkout): every step is
    // idempotent (deterministic event ids, `provider_session_id IS NULL`).
    await recordPaymentEvent(deps.db, {
      payment_id: payment.id,
      provider: 'internal',
      provider_event_id: `internal:webhook_checkout_started:${sessionId}`,
      event: { type: 'checkout_creation_started' },
      payload: { session_id: sessionId, attached_by: event.id },
    });
    await deps.db`
      UPDATE payments
      SET provider_session_id = ${sessionId}
      WHERE id = ${payment.id}::uuid AND provider_session_id IS NULL
    `;
    await recordPaymentEvent(deps.db, {
      payment_id: payment.id,
      provider: 'stripe',
      provider_event_id: `internal:webhook_attach:${sessionId}`,
      event: { type: 'checkout_created' },
      payload: { session_id: sessionId, attached_by: event.id },
    });
  }

  const expectedMode = payment.checkout_mode === 'subscription' ? 'subscription' : 'payment';
  if (session.mode && session.mode !== expectedMode) {
    await recordPaymentEvent(deps.db, {
      payment_id: payment.id,
      provider: 'stripe',
      provider_event_id: event.id,
      event: { type: 'checkout_amount_mismatch' },
      payload: { anomaly: 'MODE_MISMATCH', session_id: sessionId },
    });
    logger.warn({ event: 'payments.webhook.mode_mismatch', payment_id: payment.id, event_id: event.id });
    return { status: 200, body: { outcome: 'mode_mismatch' } };
  }

  let stateEvent: PaymentStateEvent;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const isPaid = session.payment_status === 'paid';
      if (!isPaid) {
        stateEvent = { type: 'checkout_completed_unpaid' };
        break;
      }
      const amountMatches = session.amount_total === toCents(payment.amount)
        && (session.currency ?? '').toUpperCase() === payment.currency;
      if (!amountMatches) {
        stateEvent = { type: 'checkout_amount_mismatch' };
        logger.warn({
          event: 'payments.webhook.amount_mismatch',
          payment_id: payment.id,
          event_id: event.id,
        });
        break;
      }
      stateEvent = event.type === 'checkout.session.completed'
        ? { type: 'checkout_completed_paid' }
        : { type: 'async_payment_succeeded' };
      break;
    }
    case 'checkout.session.async_payment_failed':
      stateEvent = { type: 'async_payment_failed' };
      break;
    default:
      stateEvent = { type: 'checkout_expired' };
      break;
  }

  const recorded = await recordPaymentEvent(deps.db, {
    payment_id: payment.id,
    provider: 'stripe',
    provider_event_id: event.id,
    event: stateEvent,
    payload: {
      type: event.type,
      session_id: sessionId,
      payment_status: session.payment_status ?? null,
    },
  });

  return {
    status: 200,
    body: { outcome: recorded.outcome, status: recorded.status,
      ...(recorded.reconciliation_required ? {reconciliation_required:true}: {}) },
    verifiedPaymentId: recorded.status === 'paid' && !recorded.reconciliation_required ? payment.id : undefined,
  };
}
