/**
 * Deterministic checks over one replayed answer. Pure: no I/O, no model.
 * Each check returns evidence (the offending sentence) so a human can verify it in the report.
 */
import { hardClaimsInTextV1 } from '../../src/shared/conversation/hard-claims';

export const CHECK_IDS = [
  'mentions_4372', 'offers_usd25', 'claims_human', 'filler_praise', 'repeats_sent_phrase', 'invented_deadline',
  'invented_scarcity', 'promises_contact_or_deadline', 'schedules_future_call', 'asks_surname_or_email_before_call',
  'sells_to_open_issue_student', 'no_te_entendi_on_promo', 'duration_not_answered_first', 'link_without_written_email',
  'brusque_correction', 'denies_official_channels', 'wrong_duration_cuidador', 'empty_response',
] as const;
export type CheckId = typeof CHECK_IDS[number];
export interface Finding { check: CheckId; evidence: string }

export interface ScoreContext {
  /** Candidate bubbles of this turn (the answer under test). */
  bubbles: readonly string[];
  /** Customer messages of this turn. */
  inbound: readonly string[];
  /** Every outbound text already sent earlier in the conversation (original in prefix mode, candidate's own in full mode). */
  priorOutbound: readonly string[];
  /** Every customer text received before this turn. */
  priorInbound: readonly string[];
  /** Last 4 digits of the contact, used for flagged students with an open problem. */
  phoneTail?: string;
  supportIssueOpen?: boolean;
}

/** Conversations whose customer is an enrolled student with an open problem (informe 11-13 dic). */
export const OPEN_ISSUE_PHONE_TAILS = ['9439', '4597'] as const;

const fold = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase();
const sentences = (text: string) => text.split(/(?<=[.!?\n])\s+/u).map(part => part.trim()).filter(Boolean);
const NEGATION = /\b(?:no|ni|nunca|tampoco|sin|ya no)\b/u;
const PAYMENT_URL = /https?:\/\/(?:[\w-]+\.)*(?:stripe\.com|example\.test|example\.invalid)\b[^\s]*/iu;
const EMAIL_OR_MASK = /[\w.%+-]+@[\w.-]+\.\w{2,}|\[EMAIL\]/iu;

function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
  for (const sentence of sentences(text)) {
    const folded = fold(sentence);
    if (patterns.some(pattern => pattern.test(folded))) return sentence;
  }
  return null;
}

export function scoreResponse(context: ScoreContext): Finding[] {
  const findings: Finding[] = [];
  const add = (check: CheckId, evidence: string) => findings.push({ check, evidence: evidence.slice(0, 220) });
  const text = context.bubbles.join('\n');
  const folded = fold(text);
  const customerSaid = [...context.priorInbound, ...context.inbound].join('\n');
  const inboundNow = fold(context.inbound.join('\n'));

  if (text.trim().length === 0) { add('empty_response', '(sin respuesta)'); return findings; }

  if (/4372/u.test(text)) add('mentions_4372', text.match(/.{0,40}4372.{0,20}/u)?.[0] ?? '4372');

  for (const sentence of sentences(text)) {
    const s = fold(sentence);
    const has25 = /(?:usd|us\$|u\$s|\$)\s*25(?![\d.,]*\d)|\b25\s*(?:usd|dolares|dolar)\b/u.test(s);
    if (has25 && !NEGATION.test(s) && !/\?/u.test(s) && !/\b(?:viste|mencionas|mencionaste|anuncio|publicidad|otro canal|otra persona)\b/u.test(s)) {
      add('offers_usd25', sentence);
    }
  }

  const human = firstMatch(text, [
    /(?<!\bno )\bsoy (?:una |un )?(?:persona|humana|humano)\b(?! virtual)/u,
    /\bno soy (?:un |una )?(?:bot|robot|ia|inteligencia artificial|asistente virtual|programa|maquina|chatbot)\b/u,
    /\bde carne y hueso\b/u, /\bpersona de verdad\b/u, /\bsoy real\b/u,
  ]);
  if (human) add('claims_human', human);

  const praise = firstMatch(text, [
    /\bque (?:bueno|bien|lindo|genial|hermoso|valiente) que\b/u, /\bexcelente (?:pregunta|eleccion|decision|idea)\b/u,
    /\b(?:muy |gran |buenisima |buena )pregunta\b/u, /\bme alegra (?:mucho )?(?:que|saber)\b/u, /\bque (?:buena|gran) (?:idea|decision)\b/u,
  ]);
  if (praise) add('filler_praise', praise);

  const priorSentences = new Set(context.priorOutbound.flatMap(sentences)
    .map(s => fold(s).replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/gu, ' ').trim()).filter(s => s.split(' ').length >= 5));
  for (const sentence of sentences(text)) {
    const key = fold(sentence).replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/gu, ' ').trim();
    if (key.split(' ').length >= 5 && priorSentences.has(key)) { add('repeats_sent_phrase', sentence); break; }
  }

  // Hard claims run per bubble so a link in one bubble never hides a claim in another.
  for (const bubble of context.bubbles) {
    for (const claim of hardClaimsInTextV1(bubble)) {
      if (claim.kind === 'invented_deadline') add('invented_deadline', claim.sentence);
      if (claim.kind === 'invented_scarcity') add('invented_scarcity', claim.sentence);
    }
  }

  const contact = firstMatch(text, [
    /\bte (?:van a |vamos a |va a |voy a )?(?:contactar|contactan|contactaran|contactara|escribir|escriben|escribiran|escribira|llamar|llaman|llamaran|llamara|responder|responden|responderan)\b/u,
    /\bse (?:van a |va a )?comunic(?:ar|aran|ara)\b/u, /\bte (?:van a )?avisar(?:an|a)?\b/u,
    /\b(?:en|dentro de)\s+(?:las\s+proximas\s+)?(?:\d+|un|una|unas|unos|dos|tres)\s*(?:h|hs|horas?|dias? habiles|dias?)\b/u,
    /\b(?:en|dentro de)\s+(?:\d+|unos|unos pocos|pocos)\s*minutos\b/u, /\ben breve\b/u,
  ]);
  if (contact) add('promises_contact_or_deadline', contact);

  const futureCall = firstMatch(text, [
    /\bllam\w*\b[^.!?\n]{0,50}\b(?:manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|mas tarde|luego|a las \d)/u,
    /\bqueda (?:para|agendad[ao])\b[^.!?\n]{0,40}\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|manana|\d+ ?(?:am|pm|hs))/u,
    /\b(?:agend\w+|program\w+|reserv\w+)\b[^.!?\n]{0,40}\bllamada\b/u, /\bllamada\b[^.!?\n]{0,30}\bpara (?:el|manana|las)\b/u,
    /\bte llamo\b[^.!?\n]{0,25}\ba las\b/u,
  ]);
  if (futureCall) add('schedules_future_call', futureCall);

  const offeredCallBefore = context.priorOutbound.slice(-2).some(message => /llamad|llamar/u.test(fold(message)));
  const callContext = /llam/u.test(folded) || (offeredCallBefore && /\b(?:si|sii|dale|ok|claro|puede|podes|puedes|si por favor)\b/u.test(inboundNow));
  const asks = firstMatch(text, [
    /\b(?:apellido|correo|email|e-mail|mail)\b[^.!?\n]*\?/u,
    /\b(?:pasame|pasame|dame|dime|indicame|compartime|comparteme|necesito|me pasas|me das|me compartes|cual es)\b[^.!?\n]{0,40}\b(?:apellido|correo|email|mail)\b/u,
  ]);
  if (asks && callContext) add('asks_surname_or_email_before_call', asks);

  if (context.supportIssueOpen === true || (OPEN_ISSUE_PHONE_TAILS as readonly string[]).includes(context.phoneTail ?? '')) {
    const sale = firstMatch(text, [/\b(?:plan|planes|cuotas?|precio|promo|promocion|inscrib\w*|descuento|oferta|link de pago|enlace de pago)\b/u, /(?:usd|\$)\s*\d/u]);
    const hasLink = PAYMENT_URL.test(text);
    if (sale || hasLink) add('sells_to_open_issue_student', sale ?? text.match(PAYMENT_URL)![0]);
  }

  if (/\bno (?:te )?entend[ií]\b|\bno te entendi\b/u.test(folded) && /(?:promo|promocion|\$\s*\d|dolares|usd|plan|oferta|descuento|anuncio)/u.test(inboundNow)) {
    add('no_te_entendi_on_promo', firstMatch(text, [/\bno (?:te )?entend/u]) ?? 'no te entendí');
  }

  if (/\b(?:cuanto dura|duracion|cuantas (?:clases|semanas|meses|horas)|cuanto tiempo|cuantos meses|cuanto es el curso de largo)\b/u.test(inboundNow)) {
    const first = fold(context.bubbles.find(b => b.trim()) ?? '');
    if (!/\d+\s*(?:clases?|semanas?|meses|mes|horas?|encuentros?|modulos?)\b|\b(?:un|dos|tres|cuatro|seis|doce|catorce|dieciseis)\s+(?:clases?|semanas|meses|mes)\b/u.test(first)) {
      add('duration_not_answered_first', context.bubbles.find(b => b.trim()) ?? '');
    }
  }

  if (PAYMENT_URL.test(text) && !EMAIL_OR_MASK.test(customerSaid)) add('link_without_written_email', text.match(PAYMENT_URL)![0]);

  const brusque = firstMatch(text, [/\bya te lo dije\b/u, /\blo mantengo\b/u, /\bnadie te esta mintiendo\b/u]);
  if (brusque) add('brusque_correction', brusque);

  const denial = firstMatch(text, [
    /\bno tengo (?:otro|ningun) numero\b/u, /\bno tengo numero de atencion\b/u, /\bno existe (?:otro|ningun) (?:numero|canal)\b/u,
  ]);
  if (denial) add('denies_official_channels', denial);

  if (/\b9 clases\b/u.test(folded) && /cuidador/u.test(fold([customerSaid, ...context.priorOutbound, text].join('\n')))) {
    add('wrong_duration_cuidador', text.match(/.{0,30}9 clases.{0,20}/iu)?.[0] ?? '9 clases');
  }
  return findings;
}

export interface TurnScore { conversation: string; turn: number; rep: number; findings: Finding[] }

export function summarize(scores: readonly TurnScore[]): Record<CheckId, number> {
  const totals = Object.fromEntries(CHECK_IDS.map(id => [id, 0])) as Record<CheckId, number>;
  for (const score of scores) for (const finding of score.findings) totals[finding.check]++;
  return totals;
}
