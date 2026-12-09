// An operator must select one verified checkout. This command never charges a card.
import Stripe from 'stripe';
import postgres from 'postgres';
import { z } from 'zod';
import { recoverSandboxCheckout } from '../src/features/payments/application/process-stripe-webhook';

const [eventId, paymentId, contactId, mode] = z.tuple([
  z.string().regex(/^evt_[A-Za-z0-9]+$/), z.string().uuid(), z.string().uuid(), z.literal('--apply'),
]).parse(process.argv.slice(2));
const { DATABASE_URL, STRIPE_SECRET_KEY } = process.env;
if (!DATABASE_URL || !STRIPE_SECRET_KEY?.startsWith('sk_test_')) throw new Error('Sandbox credentials required');
const db = postgres(DATABASE_URL, { prepare: false, max: 1, connect_timeout: 8, onnotice: () => {} });
try {
  const result = await recoverSandboxCheckout({
    db, stripe: new Stripe(STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 }),
  }, { eventId, paymentId, contactId });
  if (result.verifiedPaymentId !== paymentId) throw new Error('Manual reconciliation required');
  console.log({ mode, status: result.body.status, outcome: result.body.outcome });
} catch {
  console.error('Recovery could not be confirmed. Inspect the ledger and Stripe before retrying.');
  process.exitCode = 1;
} finally {
  await db.end();
}
