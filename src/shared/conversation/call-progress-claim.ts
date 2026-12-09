/** A reservation is not evidence that the provider started calling (P:212/236). */
export function claimsUnverifiedCallProgressV1(text: string, status?: string | null): boolean {
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/gu, '');
  // The customer can report a missed call while the provider is still
  // attempting it. Neither that report nor a start proves a final outcome.
  if (status && ['requested', 'dispatching', 'provider_accepted', 'dispatch_ambiguous', 'in_progress'].includes(status)) {
    const terminal = /\b(?:la llamada (?:ya )?(?:no (?:llego a concretarse|pudo (?:completarse|concretarse)|se (?:concreto|realizo|completo))|fallo|termino|finalizo|se corto|fue cancelada)|(?:salio|entro|cayo|fue|paso|derivo) (?:directo )?(?:al |el )?buzon|no (?:atendiste|contestaste|te llame)|ya (?:atendiste|contestaste la llamada))\b/iu;
    if ((normalized.match(/[^.!?;\n]+[.!?;]?/gu) ?? []).some(clause => {
      const match = terminal.exec(clause);
      return match && !clause.endsWith('?') && !/\b(?:si|no se si|no puedo confirmar (?:si|que)|me (?:decis|dices) que)\s*$/iu.test(clause.slice(0, match.index));
    })) return true;
  }
  if (status === 'in_progress') return false;
  return (normalized.match(/[^.!?;\n]+/gu) ?? []).some(clause => {
    const claims = clause.matchAll(/\b(?:(?:ya\s+)?(?:te\s+)?(?:estamos|estan|esta)\s+(?:llamando|comunicandose)|(?:la\s+)?(?:asesora|llamada)\s+(?:ya\s+)?(?:esta\s+(?:en\s+curso|conectada|llamando)|intenta\s+comunicarse)|(?:tu\s+)?telefono\s+(?:ya\s+)?(?:esta\s+)?sonando)\b/giu);
    return [...claims].some(match => {
      if (status === 'provider_accepted' && !/conectada|en\s+curso|sonando/iu.test(match[0])) return false;
      return !/\b(?:no|nunca|todav[ií]a no|a[uú]n no)\s*$/iu.test(clause.slice(0, match.index));
    });
  });
}
