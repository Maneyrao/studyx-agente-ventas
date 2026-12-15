import { timingSafeEqual } from 'node:crypto';
import type postgres from 'postgres';
import type { DbClient } from '@/lib/db/types';
import { lockPaymentSaleV1, paymentSaleScopeV1 } from './negotiation-payment-state';
import { ZELLE_AMOUNT_USD } from '../domain/zelle';
import { recordPaymentEventInTransaction } from './record-payment-event';
import { hashZelleToken, raiseZelleOpsAlert, type ZelleNotifyDeps } from './zelle-claims';

const MAX_SECRET_ATTEMPTS = 5;

export interface ZelleConfirmationView {
  readonly payment_id: string;
  readonly name: string | null;
  readonly course: string;
  readonly amount: string;
  readonly phone_last4: string;
  readonly reported_at: string | null;
}

export type ZelleViewResult =
  | { readonly ok: true; readonly view: ZelleConfirmationView }
  | { readonly ok: false; readonly code: 'invalid_token' | 'token_used' | 'token_expired' | 'already_resolved' };

interface TokenRow {
  id: string; payment_id: string; expires_at: Date; used_at: Date | null; revoked_at: Date | null;
  payment_status: string; claim_status: string;
  name: string | null; phone: string; course: string; reported_at: Date | null;
}

async function loadToken(db: DbClient, token: string, lock = false): Promise<TokenRow | null> {
  const [row] = await db<TokenRow[]>`
    SELECT t.id, t.payment_id, t.expires_at, t.used_at, t.revoked_at,
           p.status AS payment_status, k.status AS claim_status,
           c.name, c.phone, o.display_name AS course, k.reported_at
    FROM zelle_confirmation_tokens t
    JOIN payments p ON p.id = t.payment_id AND p.provider = 'zelle'
    JOIN zelle_payment_claims k ON k.payment_id = p.id
    JOIN contacts c ON c.id = p.contact_id
    JOIN offerings o ON o.id = p.offering_id
    WHERE t.token_hash = ${hashZelleToken(token)}
    ${lock ? db`FOR UPDATE OF t, k, p` : db``}`;
  return row ?? null;
}

function tokenProblem(row: TokenRow | null): 'invalid_token' | 'token_used' | 'token_expired' | null {
  if (!row) return 'invalid_token';
  if (row.used_at || row.revoked_at) return 'token_used';
  if (row.expires_at.getTime() <= Date.now()) return 'token_expired';
  return null;
}

/** GET: validates the token and returns what the page shows. Never mutates anything. */
export async function readZelleConfirmation(db: DbClient, token: string): Promise<ZelleViewResult> {
  const row = await loadToken(db, token);
  const problem = tokenProblem(row);
  if (problem) return { ok: false, code: problem };
  if (row!.claim_status === 'confirmed' || row!.claim_status === 'rejected') return { ok: false, code: 'already_resolved' };
  return { ok: true, view: {
    payment_id: row!.payment_id, name: row!.name, course: row!.course, amount: `USD ${ZELLE_AMOUNT_USD}`,
    phone_last4: row!.phone.replace(/\D/gu, '').slice(-4), reported_at: row!.reported_at?.toISOString() ?? null,
  } };
}

export interface ConfirmZelleInput {
  readonly token: string;
  readonly secret: string;
  readonly decision: 'confirm' | 'reject';
  readonly verified_in_bank: boolean;
  readonly bank_reference: string;
  readonly confirmer: string;
  readonly note?: string;
  readonly expected_secret: string;
  readonly request_fingerprint?: string;
}

export type ConfirmZelleResult =
  | { readonly ok: true; readonly outcome: 'confirmed' | 'rejected'; readonly payment_id: string;
      readonly verified_payment_id?: string; readonly reconciliation_required: boolean; readonly replay: boolean }
  | { readonly ok: false; readonly code: 'invalid_token' | 'token_used' | 'token_expired' | 'bad_secret' | 'locked'
      | 'invalid_input' | 'bank_reference_reused' | 'reconciliation_required'; readonly payment_id?: string };

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  // Equal-length digests keep the comparison constant-time for any input length.
  const pad = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(pad); a.copy(pa);
  const pb = Buffer.alloc(pad); b.copy(pb);
  return timingSafeEqual(pa, pb) && a.length === b.length;
};

/** Token, bank reference, payment events and fulfillment are one local transaction. */
export async function confirmZellePayment(db: postgres.Sql, input: ConfirmZelleInput, deps: ZelleNotifyDeps = {}):
  Promise<ConfirmZelleResult> {
  const result = await db.begin(async tx => {
    const client = tx as unknown as DbClient;
    // Match the payment ledger's lock order before taking token/payment row locks.
    const initial = await loadToken(client, input.token);
    if (initial) {
      const scope = await paymentSaleScopeV1(client, initial.payment_id);
      if (scope) await lockPaymentSaleV1(client, scope);
    }
    return confirmInTransaction(client, input);
  });
  // Never perform network I/O while holding payment/authorization locks.
  if (result.payment_id && ((!result.ok && result.code === 'reconciliation_required')
    || (result.ok && result.reconciliation_required))) {
    await raiseZelleOpsAlert(db, `zelle:reconcile:${result.payment_id}`,
      `Zelle: el pago ${result.payment_id} requiere conciliación manual.`,
      360, deps.env ?? process.env, deps.fetchImpl ?? fetch);
  }
  return result;
}

async function confirmInTransaction(db: DbClient, input: ConfirmZelleInput): Promise<ConfirmZelleResult> {
  const row = await loadToken(db, input.token, true);
  const problem = tokenProblem(row);
  if (problem) return { ok: false, code: problem };
  const paymentId = row!.payment_id;

  if (!input.expected_secret || !sameSecret(input.secret, input.expected_secret)) {
    const [bumped] = await db<Array<{ failed_attempts: number }>>`
      UPDATE zelle_confirmation_tokens SET failed_attempts = failed_attempts + 1,
        revoked_at = CASE WHEN failed_attempts + 1 >= ${MAX_SECRET_ATTEMPTS} THEN now() ELSE revoked_at END
      WHERE id = ${row!.id}::uuid RETURNING failed_attempts`;
    await db`UPDATE zelle_payment_claims SET updated_at = now(),
      audit = audit || jsonb_build_array(jsonb_build_object('at', now(), 'event', 'bad_secret', 'by', ${input.request_fingerprint ?? null}::text))
      WHERE payment_id = ${paymentId}::uuid`;
    return { ok: false, code: (bumped?.failed_attempts ?? 0) >= MAX_SECRET_ATTEMPTS ? 'locked' : 'bad_secret', payment_id: paymentId };
  }

  const bankReference = input.bank_reference.trim().toUpperCase();
  const confirmer = input.confirmer.trim();
  if (!input.verified_in_bank && input.decision === 'confirm') return { ok: false, code: 'invalid_input', payment_id: paymentId };
  if (!/^[A-Z0-9][A-Z0-9 ._/-]{2,63}$/u.test(bankReference) && input.decision === 'confirm') {
    return { ok: false, code: 'invalid_input', payment_id: paymentId };
  }
  if (confirmer.length < 2 || confirmer.length > 80) return { ok: false, code: 'invalid_input', payment_id: paymentId };

  const finish = async (status: 'confirmed' | 'rejected', extra: { reconciliation: string | null }) => {
    await db`UPDATE zelle_confirmation_tokens SET used_at = now() WHERE payment_id = ${paymentId}::uuid AND used_at IS NULL`;
    await db`UPDATE zelle_payment_claims
      SET status = ${status}::text, updated_at = now(),
          confirmed_by = CASE WHEN ${status}::text = 'confirmed' THEN ${confirmer}::text ELSE confirmed_by END,
          confirmed_at = CASE WHEN ${status}::text = 'confirmed' THEN COALESCE(confirmed_at, now()) ELSE confirmed_at END,
          bank_reference = CASE WHEN ${status}::text = 'confirmed' THEN COALESCE(bank_reference, ${bankReference}::text) ELSE bank_reference END,
          rejected_at = CASE WHEN ${status}::text = 'rejected' THEN COALESCE(rejected_at, now()) ELSE rejected_at END,
          rejection_note = CASE WHEN ${status}::text = 'rejected' THEN ${input.note?.slice(0, 300) ?? null}::text ELSE rejection_note END,
          reconciliation_required_at = CASE WHEN ${extra.reconciliation}::text IS NOT NULL
            THEN COALESCE(reconciliation_required_at, now()) ELSE reconciliation_required_at END,
          reconciliation_reason = COALESCE(reconciliation_reason, ${extra.reconciliation}::text),
          audit = audit || jsonb_build_array(jsonb_build_object('at', now(), 'event', ${status}::text,
            'by', ${confirmer}::text, 'fingerprint', ${input.request_fingerprint ?? null}::text))
      WHERE payment_id = ${paymentId}::uuid AND status NOT IN ('confirmed', 'rejected')`;
  };

  // A Zelle row that is already closed (failed/expired/refunded) can never become paid here.
  const paymentStatus = row!.payment_status;
  if (['failed', 'expired', 'refunded'].includes(paymentStatus)) {
    const reason = `PAYMENT_NOT_OPEN:${paymentStatus}`;
    await db`UPDATE zelle_confirmation_tokens SET used_at = now() WHERE payment_id = ${paymentId}::uuid AND used_at IS NULL`;
    await db`UPDATE zelle_payment_claims SET reconciliation_required_at = COALESCE(reconciliation_required_at, now()),
      reconciliation_reason = COALESCE(reconciliation_reason, ${reason}), updated_at = now(),
      audit = audit || jsonb_build_array(jsonb_build_object('at', now(), 'event', 'late_confirmation', 'status', ${paymentStatus}::text))
      WHERE payment_id = ${paymentId}::uuid`;
    return { ok: false, code: 'reconciliation_required', payment_id: paymentId };
  }

  // The payment must be `pending` for the reducer; reserved Zelle rows walk there
  // with idempotent internal events (same ids on any retry).
  const walk = async () => {
    for (const type of ['checkout_creation_started', 'checkout_created'] as const) {
      await recordPaymentEventInTransaction(db, { payment_id: paymentId, provider: 'internal',
        provider_event_id: `internal:zelle:${type}:${paymentId}`, event: { type }, payload: { source: 'zelle_manual' } });
    }
  };

  if (input.decision === 'reject') {
    await walk();
    await recordPaymentEventInTransaction(db, { payment_id: paymentId, provider: 'zelle',
      provider_event_id: `zelle:reject:${paymentId}`, event: { type: 'async_payment_failed' },
      payload: { by: confirmer, note: input.note?.slice(0, 300) ?? null } });
    await finish('rejected', { reconciliation: null });
    return { ok: true, outcome: 'rejected', payment_id: paymentId, reconciliation_required: false, replay: row!.claim_status === 'rejected' };
  }

  await db`SELECT pg_advisory_xact_lock(hashtextextended(${'zelle-bank-reference:' + bankReference}, 0))`;
  const [clash] = await db<Array<{ payment_id: string }>>`
    SELECT payment_id FROM zelle_payment_claims WHERE bank_reference = ${bankReference} AND payment_id <> ${paymentId}::uuid`;
  if (clash) return { ok: false, code: 'bank_reference_reused', payment_id: paymentId };
  await db`UPDATE zelle_payment_claims SET bank_reference = ${bankReference} WHERE payment_id = ${paymentId}::uuid`;

  await walk();
  const recorded = await recordPaymentEventInTransaction(db, { payment_id: paymentId, provider: 'zelle',
    provider_event_id: `zelle:confirm:${paymentId}`, event: { type: 'checkout_completed_paid' },
    payload: { by: confirmer, bank_reference: bankReference, amount: ZELLE_AMOUNT_USD, currency: 'USD' } });
  if (recorded.status !== 'paid') {
    // Reject/other terminal state won the race: money arrived for a closed payment.
    const reason = `PAYMENT_NOT_OPEN:${recorded.status}`;
    await finish('confirmed', { reconciliation: reason });
    return { ok: false, code: 'reconciliation_required', payment_id: paymentId };
  }
  const reconciliation = recorded.reconciliation_required === true;
  await finish('confirmed', { reconciliation: reconciliation ? 'SUPERSEDED_PAYMENT_PAID' : null });
  return { ok: true, outcome: 'confirmed', payment_id: paymentId, reconciliation_required: reconciliation,
    replay: recorded.outcome === 'duplicate', ...(reconciliation ? {} : { verified_payment_id: paymentId }) };
}
