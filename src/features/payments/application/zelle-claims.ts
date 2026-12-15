import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { logger } from '@/lib/observability/structured-log';
import {
  ZELLE_AMOUNT_USD,
  ZELLE_MAX_NOTIFY_ATTEMPTS,
  ZELLE_TOKEN_TTL_HOURS,
  zelleEmailChannelConfigured,
  zelleTelegramChannelConfigured,
  zelleConfirmBaseUrl,
  zelleEnvironment,
} from '../domain/zelle';
import { sendZelleEmail, sendZelleTelegram } from '../adapters/zelle-notify-channels';

type Env = Readonly<Record<string, string | undefined>>;

export interface ZelleNotifyDeps {
  readonly env?: Env;
  readonly fetchImpl?: typeof fetch;
}

const TOKEN_PLACEHOLDER = '{{ZELLE_TOKEN}}';
interface NotificationPayload { from: string; to: string; subject: string; text: string }

export function hashZelleToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * The customer says "ya lo mandé" (report_payment). This is only a SIGNAL for
 * the operator: payments.status is never touched. Idempotent: only the first
 * report of an awaiting claim moves it, so repeated reports change nothing.
 */
export async function markZelleReportedForContact(db: DbClient, contactId: string, evidence?: { conversationId: string; sourceMessageId: string }): Promise<string[]> {
  if (!evidence) return [];
  const rows = await db<Array<{ payment_id: string }>>`
    UPDATE zelle_payment_claims c
    SET status = 'customer_reported', reported_at = COALESCE(c.reported_at, now()), updated_at = now(),
        audit = c.audit || jsonb_build_array(jsonb_build_object('at', now(), 'event', 'customer_reported',
          'source_message_id', source.id, 'provider_message_id', source.metadata->>'provider_message_id',
          'receipt_media_id', COALESCE(source.metadata->>'provider_media_id', source.metadata#>>'{media_reference,id}')))
    FROM payments p, messages source, offerings offering, conversation_sales_context_states_v1 state
    WHERE source.id=${evidence.sourceMessageId}::uuid AND source.contact_id=${contactId}::uuid
      AND source.conversation_id=${evidence.conversationId}::uuid AND source.direction='inbound'
      AND state.workspace_id=p.workspace_id AND state.contact_id=p.contact_id
      AND state.conversation_id=source.conversation_id AND offering.id=p.offering_id
      AND offering.workspace_id=p.workspace_id AND offering.code=state.selected_offering_code
      AND sale_family_root_v1(p.workspace_id,p.contact_id,p.source_conversation_id)
        IS NOT DISTINCT FROM sale_family_root_v1(p.workspace_id,p.contact_id,source.conversation_id)
      AND p.id = c.payment_id AND p.contact_id = ${contactId}::uuid AND p.provider = 'zelle'
      AND p.environment = ${zelleEnvironment()}
      AND p.status IN ('reserved', 'creating_checkout', 'pending')
      AND c.status = 'awaiting_transfer'
      AND NOT EXISTS (SELECT 1 FROM payment_intent_supersessions s WHERE s.payment_id = p.id)
    RETURNING c.payment_id`;
  return rows.map((row) => row.payment_id);
}

async function sendOpsAlertOnce(db: DbClient, key: string, text: string, windowMinutes: number,
  env: Env, fetchImpl: typeof fetch): Promise<void> {
  if (!zelleTelegramChannelConfigured(env)) return;
  try {
    const claimed = await db<Array<{ alert_key: string }>>`
      INSERT INTO studyx_private.ops_alerts_sent(alert_key) VALUES (${key})
      ON CONFLICT (alert_key) DO UPDATE SET last_sent_at = clock_timestamp(),
        send_count = studyx_private.ops_alerts_sent.send_count + 1
        WHERE studyx_private.ops_alerts_sent.last_sent_at < clock_timestamp() - make_interval(mins => ${windowMinutes})
      RETURNING alert_key`;
    if (claimed.length === 0) return;
    try {
      await sendZelleTelegram(text, env, fetchImpl);
    } catch (error) {
      await db`UPDATE studyx_private.ops_alerts_sent SET last_sent_at = 'epoch'::timestamptz WHERE alert_key = ${key}`;
      throw error;
    }
  } catch (error) {
    logger.error({ event: 'zelle.ops_alert_failed', reason: error instanceof Error ? error.message.slice(0, 40) : 'UNKNOWN' });
  }
}

/** Public so the confirmation flow can raise "needs reconciliation" the same deduped way. */
export const raiseZelleOpsAlert = sendOpsAlertOnce;

export type ZelleNotifyOutcome = 'sent' | 'already_notified' | 'not_due' | 'unconfigured' | 'failed' | 'needs_review';

/**
 * One stable email request per payment. A durable lease serializes senders;
 * notified_at is set only after provider acceptance (not mailbox delivery). A failed delivery stays pending with
 * exponential backoff (retried by the cron) and raises a deduped ops alert.
 */
export async function notifyZelleClaim(db: DbClient, paymentId: string, deps: ZelleNotifyDeps = {}): Promise<ZelleNotifyOutcome> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const emailOn = zelleEmailChannelConfigured(env);
  const telegramOn = zelleTelegramChannelConfigured(env);
  const baseUrl = zelleConfirmBaseUrl(env);
  if (!emailOn || !baseUrl || !env.ZELLE_CONFIRM_SECRET?.trim()) return 'unconfigured';

  const leased = await db<Array<{ notify_attempts: number; notify_payload: NotificationPayload | null; notify_token_id: string | null; first_notify_attempt_at: Date | null; provider_email_id: string | null }>>`
    UPDATE zelle_payment_claims
    SET notify_lease_until = now() + interval '2 minutes', notify_attempts = notify_attempts + 1, updated_at = now()
    WHERE payment_id = ${paymentId}::uuid AND status = 'customer_reported' AND notified_at IS NULL
      AND (notify_lease_until IS NULL OR notify_lease_until < now())
      AND notify_attempts < ${ZELLE_MAX_NOTIFY_ATTEMPTS}
    RETURNING notify_attempts, notify_payload, notify_token_id, first_notify_attempt_at, provider_email_id`;
  if (!leased[0]) {
    const [claim] = await db<Array<{ notified_at: Date | null }>>`
      SELECT notified_at FROM zelle_payment_claims WHERE payment_id = ${paymentId}::uuid`;
    return claim?.notified_at ? 'already_notified' : 'not_due';
  }
  const attempt = leased[0].notify_attempts;

  const [facts] = await db<Array<{ name: string | null; phone: string; course: string; reported_at: Date }>>`
    SELECT c.name, c.phone, o.display_name AS course, k.reported_at
    FROM zelle_payment_claims k
    JOIN payments p ON p.id = k.payment_id
    JOIN contacts c ON c.id = p.contact_id
    JOIN offerings o ON o.id = p.offering_id
    WHERE k.payment_id = ${paymentId}::uuid`;
  if (!facts) return 'not_due';

  const firstAttempt = leased[0].first_notify_attempt_at;
  if (!leased[0].provider_email_id && firstAttempt && Date.now() - firstAttempt.getTime() >= 23 * 60 * 60_000) {
    await db`UPDATE zelle_payment_claims SET last_notify_error='EMAIL_ACCEPTANCE_NEEDS_REVIEW',
      notify_attempts=${ZELLE_MAX_NOTIFY_ATTEMPTS}, notify_lease_until=NULL WHERE payment_id=${paymentId}::uuid`;
    return 'needs_review';
  }
  const tokenId = leased[0].notify_token_id ?? randomUUID();
  const token = createHmac('sha256', env.ZELLE_CONFIRM_SECRET!).update(`zelle-notify:${tokenId}`).digest('base64url');
  const link = `${baseUrl}/api/zelle/confirm?t=${TOKEN_PLACEHOLDER}`;
  // Minimum data only: no e-mail, no full phone, no message text, no receipt.
  const text = [
    'Zelle: un alumno avisó que transfirió. Falta verificar el ingreso en el banco.',
    '',
    `Alumno: ${facts.name ?? '(sin nombre)'}`,
    `Curso: ${facts.course}`,
    `Monto: USD ${ZELLE_AMOUNT_USD} (pago único)`,
    `Teléfono: ****${facts.phone.replace(/\D/gu, '').slice(-4)}`,
    `Aviso: ${facts.reported_at.toISOString()}`,
    '',
    'Verificá el ingreso en el banco y confirmá o rechazá acá (necesitás el código de confirmación):',
    link,
    `El enlace vence en ${ZELLE_TOKEN_TTL_HOURS} h y se usa una sola vez.`,
  ].join('\n');

  const payload = leased[0].notify_payload ?? {
    from: env.ZELLE_NOTIFY_FROM!.trim(), to: env.ZELLE_NOTIFY_EMAIL!.trim(),
    subject: `Zelle por verificar: ${facts.name ?? 'alumno'} (USD ${ZELLE_AMOUNT_USD})`, text,
  };
  if (!leased[0].notify_payload) {
    await db`INSERT INTO zelle_confirmation_tokens (id, payment_id, token_hash, expires_at)
      VALUES (${tokenId}::uuid, ${paymentId}::uuid, ${hashZelleToken(token)}, now() + make_interval(hours => ${ZELLE_TOKEN_TTL_HOURS}))`;
    await db`UPDATE zelle_payment_claims SET notify_payload=${db.json({ from: payload.from, to: payload.to, subject: payload.subject, text: payload.text })},
      notify_token_id=${tokenId}::uuid, first_notify_attempt_at=clock_timestamp() WHERE payment_id=${paymentId}::uuid`;
  } else {
    const [stored] = await db`SELECT token_hash FROM zelle_confirmation_tokens WHERE id=${tokenId}::uuid`;
    if (stored?.token_hash !== hashZelleToken(token)) {
      await db`UPDATE zelle_payment_claims SET last_notify_error='CONFIRM_SECRET_ROTATED_NEEDS_REVIEW',
        notify_attempts=${ZELLE_MAX_NOTIFY_ATTEMPTS}, notify_lease_until=NULL WHERE payment_id=${paymentId}::uuid`;
      return 'needs_review';
    }
  }
  const body = payload.text.replace(TOKEN_PLACEHOLDER, token);
  let failure: string | null = null;
  let emailOk = Boolean(leased[0].provider_email_id);
  if (!emailOk) {
    try {
      const providerId = await sendZelleEmail({ ...payload, text: body,
        idempotency_key: `zelle-notify-${paymentId}` }, env, fetchImpl);
      await db`UPDATE zelle_payment_claims SET provider_email_id=${providerId} WHERE payment_id=${paymentId}::uuid`;
      emailOk = true;
    } catch (error) {
      failure = error instanceof Error ? error.message.slice(0, 60) : 'EMAIL_FAILED';
    }
  }
  if (telegramOn) {
    // Telegram has no idempotency key. An interrupted submission is uncertain,
    // never an acknowledgment and never automatically sent a second time.
    await db`UPDATE zelle_payment_claims SET telegram_state='uncertain'
      WHERE payment_id=${paymentId}::uuid AND telegram_state='submitting'
        AND telegram_started_at < now() - interval '2 minutes'`;
    const [claimed] = await db`UPDATE zelle_payment_claims SET telegram_state='submitting', telegram_started_at=clock_timestamp()
      WHERE payment_id=${paymentId}::uuid AND telegram_state='pending' RETURNING payment_id`;
    if (claimed) {
      try {
        await sendZelleTelegram(body, env, fetchImpl);
        await db`UPDATE zelle_payment_claims SET telegram_state='sent' WHERE payment_id=${paymentId}::uuid`;
      } catch {
        await db`UPDATE zelle_payment_claims SET telegram_state='uncertain' WHERE payment_id=${paymentId}::uuid`;
      }
    }
  }
  // The e-mail is the primary channel when configured; Telegram is then a best-effort copy.
  const delivered = emailOk;
  if (delivered) {
    await db`UPDATE zelle_payment_claims
      SET notified_at = now(), notify_lease_until = NULL, last_notify_error = NULL, updated_at = now(),
          audit = audit || jsonb_build_array(jsonb_build_object('at', now(), 'event', 'email_accepted', 'attempt', ${attempt}::integer))
      WHERE payment_id = ${paymentId}::uuid AND notified_at IS NULL`;
    return 'sent';
  }
  const backoffMinutes = Math.min(2 ** attempt, 60);
  await db`UPDATE zelle_payment_claims
    SET notify_lease_until = now() + make_interval(mins => ${backoffMinutes}), last_notify_error = ${failure ?? 'UNKNOWN'},
        updated_at = now()
    WHERE payment_id = ${paymentId}::uuid`;
  await sendOpsAlertOnce(db, `zelle:notify_failed:${paymentId}`,
    `Zelle: no se pudo avisar el pago ${paymentId} (intento ${attempt}, ${failure ?? 'UNKNOWN'}). Queda pendiente con reintento.`,
    30, env, fetchImpl);
  return 'failed';
}

/** Cron / post-commit: deliver every pending notification and flag the exhausted ones. */
export async function runPendingZelleNotifications(db: DbClient, deps: ZelleNotifyDeps = {}, limit = 5):
  Promise<{ attempted: number; sent: number; exhausted: number }> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const due = await db<Array<{ payment_id: string }>>`
    SELECT payment_id FROM zelle_payment_claims
    WHERE status = 'customer_reported' AND notified_at IS NULL AND notify_attempts < ${ZELLE_MAX_NOTIFY_ATTEMPTS}
      AND (notify_lease_until IS NULL OR notify_lease_until < now())
    ORDER BY reported_at LIMIT ${limit}`;
  let sent = 0;
  for (const row of due) {
    if (await notifyZelleClaim(db, row.payment_id, deps) === 'sent') sent += 1;
  }
  const exhausted = await db<Array<{ payment_id: string }>>`
    SELECT payment_id FROM zelle_payment_claims
    WHERE status = 'customer_reported' AND notified_at IS NULL AND notify_attempts >= ${ZELLE_MAX_NOTIFY_ATTEMPTS}`;
  for (const row of exhausted) {
    await sendOpsAlertOnce(db, `zelle:notify_exhausted:${row.payment_id}`,
      `Zelle: el aviso del pago ${row.payment_id} agotó sus reintentos. Un pago puede estar esperando verificación.`,
      360, env, fetchImpl);
  }
  return { attempted: due.length, sent, exhausted: exhausted.length };
}
