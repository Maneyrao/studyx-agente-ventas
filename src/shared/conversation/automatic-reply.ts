/**
 * Deterministic detector for the away/greeting auto-reply that a WhatsApp
 * Business account sends on its own. Conservative on purpose: silencing a real
 * customer is worse than answering a bot, so a text matches only when it has
 * BOTH a thank-you-for-contacting opener AND a business-voice cue (we/nosotros
 * unavailable, we will respond, how can we help), or it names itself automatic.
 */

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[‘’´`]/gu, "'")
    .replace(/\s+/gu, ' ')
    .trim()
}

// Only the template's own declarative wording: a customer asking «esto es una
// respuesta automática?» is a person and must get an answer.
const SELF_DECLARED = [
  /\bthis is an? (?:automated|automatic) (?:message|reply|response)\b/u,
  /\b(?:este es un mensaje|esta es una respuesta) automatic[oa]\b/u,
]

const THANKS = [
  /\bthank(?:s| you) for (?:your message|contacting|reaching out|getting in touch|messaging)\b/u,
  /\bgracias por (?:comunicarte|comunicarse|contactarte|contactarse|contactarnos|escribirnos|tu mensaje|su mensaje|tu consulta|su consulta)\b/u,
]

const BUSINESS_CUES = [
  /\bwe(?:'re| are) (?:currently |presently |temporarily )?(?:unavailable|closed|away|out of (?:the )?office|not available)\b/u,
  /\b(?:we|we'll|we will) (?:respond|get back|reply|be in touch)\b/u,
  /\blet us know how we can help\b/u,
  /\bhow (?:can|may) we help(?: you)?\b/u,
  /\b(?:en este momento|ahora|por el momento) no (?:estamos disponibles|podemos atender|nos encontramos disponibles)\b/u,
  /\bestamos (?:cerrados|fuera de horario)\b/u,
  /\b(?:te|le) (?:responderemos|contestaremos|atenderemos)\b/u,
  /\ba la brevedad\b/u,
  /\ben que (?:te |le )?podemos ayudar(?:te|le)?\b/u,
]

export function isAutomaticReplyV1(text: string): boolean {
  const normalized = normalize(text)
  if (normalized.length === 0) return false
  // A self-declared template states it; a customer asking about it does not.
  if (!normalized.includes('?') && SELF_DECLARED.some((pattern) => pattern.test(normalized))) return true
  return THANKS.some((pattern) => pattern.test(normalized))
    && BUSINESS_CUES.some((pattern) => pattern.test(normalized))
}
