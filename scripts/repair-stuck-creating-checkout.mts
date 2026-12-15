/**
 * X-01 repair. DRY-RUN by default; mutates only with an explicit `--apply`.
 * Uses ONLY REPAIR_DATABASE_URL (never DATABASE_URL); a non-loopback host needs `--allow-remote`.
 * No .env loading, no provider calls: it verifies against the paid Stripe event already stored as `ignored`
 * and records synthetic events `repair:<event_id>[:attach]` through the normal payment reducer.
 * Usage: REPAIR_DATABASE_URL=postgres://... npx tsx scripts/repair-stuck-creating-checkout.mts
 *        [--minutes 5] [--payment-id <uuid>] [--apply] [--allow-remote]
 */
import postgres from 'postgres';

const args = process.argv.slice(2);
const flags = new Set(['--apply', '--allow-remote']);
const valued = new Set(['--minutes', '--payment-id']);
const values: Record<string, string> = {};
for (let i = 0; i < args.length; i++) {
  if (flags.has(args[i])) continue;
  if (!valued.has(args[i])) throw new Error('REPAIR_INVALID_ARGUMENTS');
  const value = args[++i];
  if (!value || value.startsWith('--')) throw new Error('REPAIR_INVALID_ARGUMENTS');
  values[args[i - 1]] = value;
}
const apply = args.includes('--apply');
const minutes = values['--minutes'] === undefined ? 5 : Number(values['--minutes']);
if (!Number.isFinite(minutes) || minutes < 0) throw new Error('REPAIR_INVALID_MINUTES');
const paymentId = values['--payment-id'];
if (paymentId !== undefined && !/^[0-9a-f-]{36}$/iu.test(paymentId)) throw new Error('REPAIR_INVALID_PAYMENT_ID');
const target = process.env.REPAIR_DATABASE_URL;
if (!target) throw new Error('REPAIR_EXPLICIT_DATABASE_REQUIRED');
const url = new URL(target);
if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('REPAIR_EXPLICIT_DATABASE_REQUIRED');
if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) && !args.includes('--allow-remote')) {
  throw new Error('REPAIR_REMOTE_HOST_REQUIRES_ALLOW_REMOTE');
}
// Business modules read DATABASE_URL if imported: pin it to the explicit target, never inherit another.
process.env.DATABASE_URL = target;
const { repairStuckCreatingCheckout } = await import('../src/features/payments/application/repair-stuck-creating-checkout.ts');
const db = postgres(target, { max: 1, connect_timeout: 3, connection: { application_name: 'studyx-x01-repair' } });
try {
  const results = await repairStuckCreatingCheckout(db, { apply, minutes, paymentId, operator: process.env.USER ?? 'unspecified' });
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', results }, null, 2));
} catch (error) {
  console.error(error instanceof Error && /^REPAIR_[A-Z_]+$/u.test(error.message) ? error.message : 'REPAIR_FAILED');
  process.exitCode = 1;
} finally {
  await db.end({ timeout: 3 });
}
