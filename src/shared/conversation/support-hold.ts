/**
 * Retention of a student's open support problem (owner rule, 2026-12-15).
 *
 * A contact who complains about access, the campus, a certificate, a charge or a
 * course change is not a lead. While the problem is open no payment link,
 * promotion, call offer or commercial follow-up is produced or sent for them.
 * Emma still answers normally and the post-sale access message is never held.
 *
 * The brain proposes `support_issue` with a verbatim quote of the customer; the
 * backend accepts it only when the quote is in the current batch and the contact
 * is a student (deterministic: verified payment) or declares being one. A
 * payment failure BEFORE buying ("la tarjeta no pasa") is never a support issue.
 */

export const SUPPORT_ISSUE_KINDS_V1 = [
  'access', 'campus', 'certificate', 'billing', 'course_change', 'complaint',
] as const;
export type SupportIssueKindV1 = typeof SUPPORT_ISSUE_KINDS_V1[number];

export interface SupportIssueProposalV1 {
  readonly status: 'open' | 'resolved';
  readonly kind?: SupportIssueKindV1;
  readonly source_message_id: string;
  readonly source_quote: string;
}

/** The pipeline holds a hold for this long before ops is alerted. */
export const SUPPORT_HOLD_ALERT_DAYS_V1 = 3;

function fold(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase();
}

// Post-sale problems. Deliberately wider than "access": the owner's list is
// access, campus, certificate, charge, course change and claim.
const POST_SALE_PROBLEM = new RegExp(
  '\\b(?:'
  + 'no\\s+(?:me\\s+)?(?:puedo|pude|logro|logre|dejan?|deja|llega(?:ron)?|llego|aparece|figura|funciona)\\b[^.!?\\n]{0,40}\\b(?:ingresar|entrar|acceder|acceso|campus|usuario|clave|contrasena|curso|certificado|correo|mail)'
  + '|(?:acceso|campus|usuario|clave|contrasena|certificado)\\b[^.!?\\n]{0,40}\\b(?:no\\s+(?:llega|llego|funciona|anda|aparece|me\\s+(?:deja|dejan|llego|llega))|error|problema|falla)'
  + '|me\\s+(?:cobraron|cobro|debitaron|descontaron)\\b'
  + '|cobro\\s+(?:doble|duplicado|de\\s+mas|indebido)|doble\\s+cobro|cobraron\\s+(?:dos\\s+veces|de\\s+mas)'
  + '|cambi(?:ar|o)\\s+(?:de|el|mi)\\s+curso|cambio\\s+de\\s+curso|quiero\\s+cambiar\\s+(?:de\\s+)?curso'
  + '|reclamo|queja|reembolso|devolucion'
  + '|mi\\s+(?:certificado|acceso|usuario|cuenta|campus)'
  + ')',
  'u',
);

// A customer who says they already studied/paid. Not enough alone: it must come with a problem.
const STUDENT_DECLARATION = new RegExp(
  '\\b(?:'
  + 'soy\\s+(?:alumn[oa]|estudiante)|ya\\s+(?:soy\\s+)?(?:alumn[oa]|estudiante)|estoy\\s+(?:inscript[oa]|anotad[oa]|cursando)'
  + '|ya\\s+(?:pague|abone|compre|me\\s+inscribi|estoy\\s+inscript[oa])|mi\\s+curso|mis\\s+clases|curso\\s+que\\s+(?:pague|compre)'
  + '|(?:pague|abone|compre)\\s+(?:el|mi|un)\\s+curso|hice\\s+el\\s+pago'
  + ')',
  'u',
);

// Failing to pay BEFORE buying. These customers are leads with a checkout problem, not students.
const PRE_PURCHASE_PAYMENT_FAILURE = new RegExp(
  '\\b(?:'
  + '(?:tarjeta|pago|link|enlace|checkout|stripe|cuota|transferencia)\\b[^.!?\\n]{0,40}\\b(?:no\\s+(?:pasa|paso|funciona|anda|carga|abre|me\\s+deja|deja|permite|acepta|va)|rechaz\\w+|error|falla)'
  + '|no\\s+(?:me\\s+)?(?:deja|dejan|puedo|logro|pude)\\s+(?:pagar|abonar|completar\\s+el\\s+pago)'
  + '|no\\s+puedo\\s+(?:hacer|realizar)\\s+el\\s+pago'
  + ')',
  'u',
);

const RESOLUTION = new RegExp(
  '\\b(?:'
  + 'ya\\s+(?:pude|puedo|logre|ingrese|entre|accedi|funciona|funciono|anda|ando|me\\s+llego|me\\s+llegaron|lo\\s+recibi|lo\\s+solucionaron|se\\s+soluciono|quedo\\s+(?:solucionado|resuelto|arreglado))'
  + '|(?:esta|quedo|ya\\s+esta)\\s+(?:solucionado|resuelto|arreglado)|(?:solucionado|resuelto|arreglado)'
  + '|ya\\s+no\\s+(?:tengo|hay)\\s+(?:ningun\\s+)?problema|problema\\s+resuelto|todo\\s+(?:resuelto|solucionado|arreglado)'
  + ')',
  'u',
);

export type SupportIssueRejectionV1 =
  | 'SOURCE_NOT_IN_BATCH'
  | 'PRE_PURCHASE_PAYMENT_FAILURE'
  | 'NO_PROBLEM_IN_QUOTE'
  | 'NOT_A_STUDENT'
  | 'NO_RESOLUTION_IN_QUOTE';

export type SupportIssueEvaluationV1 =
  | { readonly accepted: true; readonly kind: SupportIssueKindV1 }
  | { readonly accepted: false; readonly reason: SupportIssueRejectionV1 };

function inferKind(text: string): SupportIssueKindV1 {
  if (/\bcertificad/u.test(text)) return 'certificate';
  if (/\bacceso\b/u.test(text)) return 'access';
  if (/\bcampus\b/u.test(text)) return 'campus';
  if (/cobr|debit|descont|reembolso|devolucion/u.test(text)) return 'billing';
  if (/cambi\w*\s+(?:de\s+|el\s+|mi\s+)?curso/u.test(text)) return 'course_change';
  if (/reclamo|queja/u.test(text)) return 'complaint';
  return 'access';
}

/**
 * Decides whether a model-proposed support issue is real. Pure: the caller
 * supplies the current batch and whether the contact is a student by durable
 * evidence (verified payment / enrolment), never by the model's say-so.
 */
export function evaluateSupportIssueV1(input: {
  readonly issue: SupportIssueProposalV1;
  readonly batch: readonly { readonly id: string; readonly text: string }[];
  readonly is_student: boolean;
}): SupportIssueEvaluationV1 {
  const source = input.batch.find(message => message.id === input.issue.source_message_id);
  const quote = input.issue.source_quote.trim();
  if (!source || quote.length === 0 || !source.text.includes(quote)) return { accepted: false, reason: 'SOURCE_NOT_IN_BATCH' };
  const quoteText = fold(quote);
  const sourceIndex = input.batch.indexOf(source);
  const messageText = fold(input.batch.map(message => message.text).join('\n'));
  if (input.issue.status === 'resolved') {
    const resolutionContext = fold(input.batch.slice(sourceIndex).map(message => message.text).join('\n'));
    const contradicted = /\b(?:no|nunca|todavia|aun)\b[^.!?\n]{0,35}\b(?:solucionado|resuelto|arreglado|funciona|puedo|pude|acceder|ingresar|entrar)\b|\b(?:sigue|sigo)\b[^.!?\n]{0,35}\b(?:sin|problema|falla)\b/u.test(resolutionContext);
    return !contradicted && RESOLUTION.test(quoteText) && !/\b(?:no|nunca|todavia|aun)\b/u.test(quoteText.replace(/ya\s+no\s+(?:tengo|hay)\s+(?:ningun\s+)?problema/u, '')) ? { accepted: true, kind: input.issue.kind ?? inferKind(quoteText) }
      : { accepted: false, reason: 'NO_RESOLUTION_IN_QUOTE' };
  }
  const problem = POST_SALE_PROBLEM.test(quoteText);
  if (PRE_PURCHASE_PAYMENT_FAILURE.test(quoteText) && !problem) return { accepted: false, reason: 'PRE_PURCHASE_PAYMENT_FAILURE' };
  if (!problem) return { accepted: false, reason: 'NO_PROBLEM_IN_QUOTE' };
  const declaresStudent = [...messageText.matchAll(new RegExp(STUDENT_DECLARATION.source, 'gu'))]
    .some(match => !/\b(?:no|nunca|todavia\s+no|aun\s+no)\s*(?:ya\s+)?$/u.test(messageText.slice(0, match.index)));
  if (!input.is_student && !declaresStudent) return { accepted: false, reason: 'NOT_A_STUDENT' };
  return { accepted: true, kind: input.issue.kind ?? inferKind(quoteText) };
}
