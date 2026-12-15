import { createHash, randomUUID } from 'node:crypto';
import { after, NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db/orchestrator';
import { logger } from '@/lib/observability/structured-log';
import { isZelleEnabled } from '@/features/payments/domain/zelle';
import { confirmZellePayment, readZelleConfirmation } from '@/features/payments/application/confirm-zelle-payment';
import { renderZelleForm, renderZelleMessage } from '@/features/payments/adapters/zelle-confirm-page';
import { runPostSalePipeline } from '@/features/fulfillment/post-sale/service';
import { upsertVerifiedPaymentProjection } from '@/lib/services/projection.service';
import { flushSheetProjectionsAfterMutation } from '@/lib/services/sheet-projection-trigger';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

/**
 * Public only by exact path in the proxy. GET never mutates (link scanners and
 * prefetchers open it). POST needs the single-use token AND the confirmation
 * secret, a "verified in the bank" tick, a bank reference and a same-origin
 * request. A customer receipt is never an input here.
 */
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store, max-age=0',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
} as const;

const html = (body: string, status = 200) => new NextResponse(body, { status, headers: HEADERS });
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,64}$/u;

// Best-effort per-instance limiter; the durable brake is the per-token secret lockout.
const attempts = new Map<string, number[]>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const recent = (attempts.get(key) ?? []).filter((at) => now - at < 10 * 60_000);
  recent.push(now);
  attempts.set(key, recent);
  if (attempts.size > 500) for (const [k, v] of attempts) if (v.every((at) => now - at >= 10 * 60_000)) attempts.delete(k);
  return recent.length > 10;
}

const MESSAGES = {
  invalid_token: 'El enlace no es válido.',
  token_used: 'Este enlace ya se usó o fue bloqueado.',
  token_expired: 'El enlace venció. Pedí uno nuevo siguiendo el runbook de Zelle.',
  already_resolved: 'Este pago ya fue resuelto.',
} as const;

export async function GET(request: NextRequest) {
  if (!isZelleEnabled()) return html(renderZelleMessage('No disponible', 'Zelle no está habilitado.'), 404);
  const token = request.nextUrl.searchParams.get('t') ?? '';
  if (!TOKEN_PATTERN.test(token)) return html(renderZelleMessage('Enlace inválido', MESSAGES.invalid_token), 400);
  const result = await readZelleConfirmation(sql, token);
  if (!result.ok) return html(renderZelleMessage('Enlace no disponible', MESSAGES[result.code]), 410);
  return html(renderZelleForm(token, result.view));
}

export async function POST(request: NextRequest) {
  if (!isZelleEnabled()) return html(renderZelleMessage('No disponible', 'Zelle no está habilitado.'), 503);
  const allowed = new Set([request.nextUrl.origin]);
  try { if (process.env.ZELLE_CONFIRM_BASE_URL) allowed.add(new URL(process.env.ZELLE_CONFIRM_BASE_URL).origin); } catch { /* ignore */ }
  const origin = request.headers.get('origin');
  if (!origin || !allowed.has(origin)) return html(renderZelleMessage('Solicitud rechazada', 'Origen no permitido.'), 403);

  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'unknown';
  if (rateLimited(ip)) return html(renderZelleMessage('Demasiados intentos', 'Esperá unos minutos.'), 429);

  const form = await request.formData().catch(() => null);
  const field = (name: string) => {
    const value = form?.get(name);
    return typeof value === 'string' ? value : '';
  };
  const token = field('t');
  if (!TOKEN_PATTERN.test(token)) return html(renderZelleMessage('Enlace inválido', MESSAGES.invalid_token), 400);
  const decision = field('decision') === 'reject' ? 'reject' as const : 'confirm' as const;
  const fingerprint = createHash('sha256').update(`${ip}|${request.headers.get('user-agent') ?? ''}`).digest('hex').slice(0, 16);

  const result = await confirmZellePayment(sql, {
    token, secret: field('secret'), decision, verified_in_bank: field('verified') === 'yes',
    bank_reference: field('bank_reference'), confirmer: field('confirmer'), note: field('note') || undefined,
    expected_secret: process.env.ZELLE_CONFIRM_SECRET ?? '', request_fingerprint: fingerprint,
  });

  if (!result.ok) {
    logger.warn({ event: 'zelle.confirm.rejected', code: result.code, payment_id: result.payment_id });
    const messages: Record<string, [string, string, number]> = {
      invalid_token: ['Enlace inválido', MESSAGES.invalid_token, 400],
      token_used: ['Enlace no disponible', MESSAGES.token_used, 410],
      token_expired: ['Enlace vencido', MESSAGES.token_expired, 410],
      bad_secret: ['Código incorrecto', 'El código de confirmación no coincide. No se hizo ningún cambio.', 403],
      locked: ['Enlace bloqueado', 'Demasiados códigos incorrectos: el enlace quedó bloqueado.', 403],
      invalid_input: ['Datos incompletos', 'Completá tu nombre, la referencia del banco y marcá que verificaste el ingreso.', 400],
      bank_reference_reused: ['Referencia repetida', 'Esa referencia bancaria ya se usó en otro pago. No se hizo ningún cambio.', 409],
      reconciliation_required: ['Requiere conciliación', 'El pago no estaba abierto. Se avisó para conciliarlo a mano; no se activó ningún acceso.', 409],
    };
    const [title, message, status] = messages[result.code] ?? ['Error', 'No se pudo procesar.', 400];
    return html(renderZelleMessage(title, message), status);
  }

  if (result.verified_payment_id) {
    const traceId = randomUUID();
    const paymentId = result.verified_payment_id;
    after(async () => {
      await Promise.allSettled([
        runPostSalePipeline(paymentId),
        upsertVerifiedPaymentProjection({ paymentId, traceId })
          .then(() => flushSheetProjectionsAfterMutation({ traceId, source: 'payment' })),
      ]);
    });
  }
  const done = result.outcome === 'confirmed'
    ? result.reconciliation_required
      ? 'Pago confirmado, pero estaba reemplazado por otro: quedó un caso de conciliación abierto y no se activó el alta automática.'
      : 'Pago confirmado. El alta sigue su curso.'
    : 'Pago rechazado. El alumno verá que no se acreditó.';
  return html(renderZelleMessage(result.outcome === 'confirmed' ? 'Listo' : 'Rechazado', done));
}
