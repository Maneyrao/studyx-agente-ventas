/**
 * X-01 detector. READ ONLY: one READ ONLY transaction, never mutates, no provider calls, no .env loading.
 * Lists payments stuck in `creating_checkout` with a provider session whose paid Stripe event was
 * recorded but ignored (webhook died between the session UPDATE and `checkout_created`).
 * Usage: DETECT_DATABASE_URL=postgres://... npx tsx scripts/detect-stuck-creating-checkout.mts [--minutes 5]
 * Repair is NOT done by re-sending the Stripe event: that event is already stored as `ignored`, so
 * `recordPaymentEvent` answers `duplicate` (unique (provider, provider_event_id)) and the payment never reaches
 * `paid`. Use `scripts/repair-stuck-creating-checkout.mts` (dry-run by default, `--apply` explicit,
 * `REPAIR_DATABASE_URL`), which records synthetic `repair:<event_id>` events through the same reducer.
 * Verify the charge in Stripe first. Do NOT bulk-update `payments.status`.
 */
import postgres from 'postgres';
const minutesIdx = process.argv.indexOf('--minutes');
const minutes = minutesIdx > -1 ? Number(process.argv[minutesIdx + 1]) : 5;
if (!Number.isFinite(minutes) || minutes < 0) throw new Error('DETECTOR_INVALID_MINUTES');
if (!process.env.DETECT_DATABASE_URL) throw new Error('DETECTOR_EXPLICIT_DATABASE_REQUIRED');
const db = postgres(process.env.DETECT_DATABASE_URL, { max: 1, connect_timeout: 3, connection: { application_name: 'studyx-readonly-x01-detector' } });
try {
  const rows = await db.begin('READ ONLY', async (tx) => tx`
    SELECT p.id, p.workspace_id, p.status, p.provider_session_id, p.updated_at,
           EXISTS (SELECT 1 FROM payment_events e WHERE e.payment_id = p.id
                   AND e.event_type IN ('checkout_completed_paid', 'async_payment_succeeded')) AS has_paid_event,
           EXISTS (SELECT 1 FROM fulfillment_jobs j WHERE j.payment_id = p.id) AS has_fulfillment
    FROM payments p
    WHERE p.status = 'creating_checkout' AND p.provider_session_id IS NOT NULL
      AND p.updated_at < now() - make_interval(mins => ${minutes})
    ORDER BY p.updated_at`);
  console.log(JSON.stringify(rows, null, 2));
} catch {
  console.error('DETECTOR_FAILED');
  process.exitCode = 1;
} finally {
  await db.end({ timeout: 3 });
}
