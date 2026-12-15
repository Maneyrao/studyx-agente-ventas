import type { ZelleConfirmationView } from '../application/confirm-zelle-payment';

const escapeHtml = (value: string): string => value
  .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');

const shell = (title: string, body: string): string => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#111}
label{display:block;margin:.8rem 0 .2rem}input[type=text],input[type=password]{width:100%;padding:.5rem;box-sizing:border-box}
button{margin-top:1rem;padding:.6rem 1rem;font-size:1rem}dl{display:grid;grid-template-columns:7rem 1fr;gap:.3rem}dt{color:#555}</style>
</head><body>${body}</body></html>`;

export function renderZelleMessage(title: string, message: string): string {
  return shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export function renderZelleForm(token: string, view: ZelleConfirmationView, notice?: string): string {
  return shell('Confirmar pago Zelle', `<h1>Confirmar pago Zelle</h1>
${notice ? `<p><strong>${escapeHtml(notice)}</strong></p>` : ''}
<dl><dt>Alumno</dt><dd>${escapeHtml(view.name ?? '(sin nombre)')}</dd>
<dt>Curso</dt><dd>${escapeHtml(view.course)}</dd>
<dt>Monto</dt><dd>${escapeHtml(view.amount)}</dd>
<dt>Teléfono</dt><dd>****${escapeHtml(view.phone_last4)}</dd>
<dt>Avisó</dt><dd>${escapeHtml(view.reported_at ?? '-')}</dd></dl>
<p>Entrá al banco y comprobá que el ingreso de ${escapeHtml(view.amount)} figura acreditado. Una captura del alumno no alcanza.</p>
<form method="post" action="/api/zelle/confirm" autocomplete="off">
<input type="hidden" name="t" value="${escapeHtml(token)}">
<label for="confirmer">Tu nombre</label><input type="text" id="confirmer" name="confirmer" required minlength="2" maxlength="80">
<label for="bank_reference">Referencia o ID del movimiento en el banco</label><input type="text" id="bank_reference" name="bank_reference" maxlength="64">
<label for="secret">Código de confirmación</label><input type="password" id="secret" name="secret" required>
<label><input type="checkbox" name="verified" value="yes"> Verifiqué el ingreso en el banco</label>
<button type="submit" name="decision" value="confirm">Confirmar pago</button>
<button type="submit" name="decision" value="reject">Rechazar (no ingresó)</button>
</form>`);
}
