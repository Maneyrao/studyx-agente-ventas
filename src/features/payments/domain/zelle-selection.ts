/** Customer evidence for the payment rail, independent of sales copy/style. */
export interface ZelleSelectionEvidenceV1 {
  readonly source_message_id: string;
  readonly source_quote: string;
}
export function selectsZelleV1(text: string): boolean {
  return /\bzelle\b/iu.test(text)
    && !/\b(?:aceptan|acept[aá]is|tienen|admiten)\b[^.!]*\bzelle\b/iu.test(text)
    && /(?:\b(?:quiero|prefiero|elijo|pago|pagar|transferir|transfiero|env[ií]o|envi[eé]|mand[eé]|usemos)\b[^.!?]*\bzelle\b|^\s*zelle(?:\s+por favor)?[.!]?\s*$)/iu.test(text)
    && !/\b(?:no|sin|nunca)\s+(?:(?:quiero|puedo|uso|usar|tengo|prefiero|elijo|elegir|pagar|por|con)\s+){0,4}zelle\b/iu.test(text);
}

/** A delivered instruction is resent only after an explicit customer request. */
export function requestsZelleInstructionsV1(text: string): boolean {
  if (/\b(?:no|nunca)\s+(?:(?:me|las|los|vuelvas|a|quiero|necesito)\s+){0,5}(?:reenv|env[ií]|mand|pas|compart)/iu.test(text)) return false;
  return selectsZelleV1(text) || /\b(?:reenv[ií]ame|reenv[ií]a|reenv[ií]es|reenv[ií]as|reenviar|env[ií]ame|manda(?:me)?|p[aá]same|comparte)\b[^.!?]{0,60}\b(?:instrucciones|datos|zelle|pagar)\b/iu.test(text);
}

/** A later explicit refusal retires earlier channel-selection evidence. */
export function withdrawsZelleSelectionV1(text: string): boolean {
  return /\bzelle\b/iu.test(text) && /(?:\b(?:no|nunca|sin|olvida|cancela)\b[^.!?]{0,80}\bzelle\b|\bzelle\b[^.!?]{0,30}\b(?:no|cancelado)\b)/iu.test(text);
}
