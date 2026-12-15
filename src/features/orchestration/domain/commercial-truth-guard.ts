import { STUDYX_GENERAL_FACTS_V1 } from '../../../shared/catalog/studyx-general-facts';
import { courseLogisticsInV1 as courseLogisticsIn, type CourseLogisticsFactV1 } from '../../../shared/conversation/course-logistics';
import { hardClaimKindsInSentenceV1, stripUrlsV1 } from '../../../shared/conversation/hard-claims';
import { inspectCourseBonusClaimsV1 } from '../../../shared/conversation/course-bonus-claim';

/**
 * Frontera de verdad comercial.
 *
 * Reemplaza al par `egress-guard` + `canonical-offering-egress`, que
 * autorizaba una afirmación sólo si el modelo reproducía textualmente una
 * oración renderizada por el backend. Eso no verificaba verdad: verificaba
 * redacción, y convertía cualquier parafraseo natural en un fallback técnico.
 *
 * Acá la pregunta es otra: ¿el VALOR que el modelo afirma coincide con el
 * registro canónico? Si coincide, puede decirlo como quiera. Si no coincide,
 * cae esa ORACIÓN, no el turno.
 *
 * La única excepción es la URL: sigue fallando cerrado sobre la respuesta
 * completa, porque una URL no canónica es un canal de cobro, no una frase.
 */

export interface CanonicalTruthSetV1 {
  /** Delivered package plus the single transactionally pending proposed course. */
  readonly authorized_bonus_names?: readonly string[];
  readonly paid_offering_names?: readonly string[];
  /** Precios asertables del registro, p. ej. `['USD 360', 'USD 30']`. */
  readonly prices: readonly string[];
  /** Duraciones asertables, p. ej. `['38 clases']`. */
  readonly durations: readonly string[];
  /**
   * Duraciones de cada oferta del catálogo activo, con sus nombres. Una oración
   * que nombra un curso sólo puede afirmar las duraciones de ese curso, aunque
   * otro curso tenga ese número (Cuidador no tiene «9 clases» por más que
   * Aires Acondicionados sí).
   */
  readonly offering_durations?: readonly { readonly names: readonly string[]; readonly durations: readonly string[] }[];
  /** Plazos de cuotas mensuales; nunca duraciones académicas. */
  readonly payment_terms?: readonly { readonly months: number; readonly price: string }[];
  /** Combinaciones explícitas de cantidad de pagos e importe por pago. */
  readonly payment_plans?: readonly { readonly installments: number; readonly price: string }[];
  /** Modalidad canónica, p. ej. `'100% online'`. `null` si no está informada. */
  readonly modality: string | null;
  /** `null` cuando el registro no informa certificación: no se puede contradecir. */
  readonly certification: boolean | null;
  /** Nombres del catálogo activo, independientes del curso elegido. */
  readonly offering_names?: readonly string[];
  /** Nombres display canónicos, sin aliases, para validar efectos de bonificación. */
  readonly canonical_offering_names?: readonly string[];
  readonly area_names?: readonly string[];
  /** Logística explícita de la oferta; nunca se infiere de que sea online. */
  readonly course_logistics?: readonly CourseLogisticsFactV1[];
  /** Real persisted promotion expiry (ISO). Lets "tiempo limitado" / "vence el <esa fecha>" pass. */
  readonly authorized_promo_expires_at?: string | null;
}

export type CommercialTruthViolationCodeV1 =
  | 'UNAUTHORIZED_URL'
  | 'PRICE_NOT_CANONICAL'
  | 'PAYMENT_PLAN_NOT_CANONICAL'
  | 'DURATION_NOT_CANONICAL'
  | 'MODALITY_CONTRADICTS_CANONICAL'
  | 'CERTIFICATION_CONTRADICTS_CANONICAL'
  | 'OFFERING_NOT_CANONICAL'
  | 'LOGISTICS_NOT_CANONICAL'
  | 'FORBIDDEN_PROMISE'
  | 'HARD_CLAIM';

export interface CommercialTruthViolationV1 {
  readonly code: CommercialTruthViolationCodeV1;
  readonly value: string;
}

export interface CommercialTruthVerdictV1 {
  /** Texto entregable. `null` sólo si no sobrevivió ninguna oración. */
  readonly content: string | null;
  /** Oraciones removidas, para telemetría. Nunca se le muestran al cliente. */
  readonly removed: readonly string[];
  readonly violations: readonly CommercialTruthViolationV1[];
}

export interface CanonicalOfferingSourceV1 {
  readonly code: string;
  readonly display_name?: string;
  readonly description?: string;
  readonly price_type: 'fixed' | 'quote' | 'free';
  readonly price_amount: string | null;
  readonly currency: string | null;
  readonly delivery: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CanonicalPaymentOptionSourceV1 {
  readonly total: { readonly currency: string; readonly amount: string };
  readonly installment_amount?: string | null;
  readonly installments?: number;
  readonly label?: string;
}

function paymentOptionMatchesOffering(
  option: CanonicalPaymentOptionSourceV1,
  offering: CanonicalOfferingSourceV1,
): boolean {
  if (offering.price_type !== 'fixed' || offering.price_amount === null || offering.currency === null) {
    return false;
  }
  return normalize(offering.currency) === normalize(option.total.currency)
    && canonicalAmount(offering.price_amount) === canonicalAmount(option.total.amount);
}

const URL_PATTERN = /https?:\/\/[^\s<>"')]+/giu;

// `us$ 25`, `25 dolares` (accents are folded before matching) are USD. A bare
// `$25` is deliberately NOT USD: in this market it is as likely ARS.
const MONEY_PATTERNS = [
  /(?<![\p{L}\d])(usd|ars|eur|us\$)\s*\$?\s*(\d[\d.,]*)/giu,
  /(\d[\d.,]*)\s*(usd|ars|eur|dolar(?:es)?)(?![\p{L}\d])/giu,
] as const;
const USD_SPELLINGS = /^(?:us\$|dolar(?:es)?)$/u;

const DURATION_PATTERN =
  /\b(\d+(?:[.,]\d+)?)\s*(minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?|a[nñ]os?|clases?|m[oó]dulos?)\b/giu;

const ONLINE_MODALITY = /\b(?:online|virtual(?:es)?|remot[oa]s?|a distancia|en linea|asincronic[oa]s?)\b/u;
const PRESENTIAL_MODALITY = /\b(?:presencial(?:es)?|en sede)\b/u;

const CERTIFICATION_NOUN = /\b(?:certificad[oa]s?|certificacion(?:es)?|diplomas?|titulos?)\b/u;
const NEGATION = /\b(?:no|sin|tampoco)\b/u;

const FORBIDDEN_PROMISE =
  /(?:\bte\s+aseguramos\s+(?:empleo|trabajo)\b|\b(?:empleo|trabajo|salida\s+laboral|resultados?|exito)\s+(?:esta\s+)?(?:garantizad[oa]s?|asegurad[oa]s?)\b|\bsalida\s+laboral\s+garantizada\b|\b100\s*%\s+de\s+empleabilidad\b|\bte\s+devolvemos\s+(?:la\s+)?(?:plata|dinero)\b|\bvas\s+a\s+conseguir\s+trabajo\s+seguro\b)/u;

const COMMERCIAL_BENEFIT = /\b(?:becas?|descuentos?)\b/u;
const DENIED_BENEFIT = /\b(?:no|nunca|tampoco)\s+(?:(?:te|le|les|se|nos)\s+)?(?:ofrecemos|ofrece|hacemos|hace|tenemos|damos|aplicamos|aplica(?:n)?|hay|incluye|tenes|tienes|corresponde(?:n)?|recib(?:es|e|en|imos)|obtien(?:es|e|en)|podemos\s+ofrecer)\b[^.;]{0,40}\b(?:becas?|descuentos?)\b|\bsin\s+(?:becas?|descuentos?)\b/u;
const UNCERTAIN_BENEFIT = /\b(?:no\s+(?:(?:tengo|tenemos)\s+(?:(?:informacion|datos?)\s+)?confirmad[oa]s?|(?:puedo|podemos)\s+confirmar(?:te)?|me\s+consta|veo\s+(?:confirmad[oa]|registrad[oa])|figura\s+(?:confirmad[oa]|registrad[oa]))|(?:becas?|descuentos?)\s+no\s+(?:esta|estan)\s+(?:confirmad[oa]s?|registrad[oa]s?))\b[^.;]{0,80}\b(?:becas?|descuentos?)?\b/u;
const OFFERING_CLAIM = /\b(?:(?:studyx\s+)?(?:ofrece(?:mos)?|tenemos|brinda(?:mos)?|dicta(?:mos)?|contamos\s+con|disponemos\s+de)|studyx\s+tiene|pod[eé]s\s+estudiar|te\s+recomiendo)\s+([^.!?\n]+)/giu;
const GENERIC_CATALOG = /^(?:(?:varias|distintas|muchas|algunas|las|estas|tres)\s+)?(?:opciones|alternativas|areas|formas|planes)\b|^(?:cursos|diplomados)\s*(?:$|disponibles\b)/u;
const OFFERING_DESCRIPTION = /^(?:todos|todas|ambos|ambas|que|para|con|sin|ideal|donde|porque|si|una\s+opcion|un\s+curso|es|tiene|incluye)\b/u;
const DESCRIPTION_DISCOURSE_ANCHOR = /^(?:a(?:hi|lli)|en\s+(?:(?:ese|este|el)\s+)?(?:curso|diplomado|programa))\b/u;
// Second-person / descriptive verbs that open a description after "Curso: …" (accent-folded).
const DESCRIPTION_VERB_LED = /^(?:te\s+\p{L}+|\d+\b|(?:aprend(?:es|eras)|ve(?:ras|s)|trabaj(?:as|aras)|desarroll(?:as|aras)|domin(?:as|aras)|conoc(?:es|eras)|practic(?:as|aras)|construy(?:es)|construiras|cre(?:as|aras)|manej(?:as|aras)|us(?:as|aras)|disen(?:as|aras)|aplic(?:as|aras)|obtien(?:es)|obtendras|adquier(?:es)|adquiriras|descubr(?:es|iras)|analiz(?:as|aras)|gestion(?:as|aras)|program(?:as|aras)|edit(?:as|aras)|armas|haras|lograras|podras|sabras|tendras|incluy(?:e|en)|cubr(?:e|en)|abarca(?:n)?|ensena(?:n)?|permit(?:e|en)|ayuda(?:n)?|prepara(?:n)?|brinda(?:n)?|ofrece(?:n)?|combina(?:n)?|integra(?:n)?|es|son|sirv(?:e|en)|se)\b)/u;
const NON_COURSE_OBJECT = /^(?:(?:el|la|un|una|nuestro|nuestra)\s+)?(?:\d+\s+)?(?:pagos?|cuotas?|planes?|chat|soporte|llamadas?|asesoria|acompanamiento|ayuda|informacion|acceso|profesores|clases|certificados?|descuentos?|becas?)\b/u;
const EXPLICIT_COURSE = /^(?:(?:el|un|nuestro)\s+)?(?:curso|diplomado|diplomatura|carrera)\s+(?:de\s+|en\s+)?/u;
const AREA_MEMBERSHIP = /^(?:que\s+)?(?:justo\s+)?(?:dentro\s+(?:de|del)|(?:como\s+)?parte\s+de|(?:forma|es)\s+parte\s+de|(?:pertenece|perteneciente)\s+a|en(?=\s+(?:(?:la|el|nuestra|nuestro)\s+)?(?:area|academia)\s+de\b))\s+(?:(?:la|el|nuestra|nuestro)\s+)?(?:(?:area|academia)\s+de\s+)?/u;
const COLLECTIVE_AREA_MEMBERSHIP = /^(?:todos?|todas?)\s+(?:justo\s+)?(?:dentro\s+(?:de|del)|(?:como\s+)?parte\s+de|pertenecientes?\s+a)\s+(?:(?:la|el|nuestra|nuestro)\s+)?(?:(?:area|academia)\s+de\s+)?/u;
const OFFERING_LIST_SEPARATOR = /^(?:[,;:]\s*(?:(?:y|e|o)\s+)?|(?:y|e|o)\s+)/u;

const COURSE_NOUN_TAIL = /\b(?:curso|diplomado|diplomatura|carrera|programa)\s+(?:de\s+|en\s+)?(.+)$/u;
const CAPITALIZED_NAME = /\p{Lu}\p{L}+(?:\s+(?:(?:de|del|en|y|para|con)\s+)?\p{Lu}\p{L}+)+/gu;

/** Inside a colon description: course-type nouns and capitalized multi-word names must start with a canonical name. */
function descriptionNamesUnknownCourse(namedObject: string, after: string, canonicalNames: readonly string[]): boolean {
  const startsCanonical = (text: string) => canonicalNames.some((name) => {
    if (!text.startsWith(name) || /\p{L}/u.test(text.slice(name.length, name.length + 1))) return false;
    const remainder = text.slice(name.length);
    return remainder.length === 0
      || /^(?:[,;:.!?()]|\s+(?:que|para|con|sin|ideal|donde|porque|si|es|tiene|incluye)\b)/u.test(remainder);
  });
  // «en ese curso …» refers back to the canonical course; strip only that leading anchor.
  const tail = COURSE_NOUN_TAIL.exec(after.replace(DESCRIPTION_DISCOURSE_ANCHOR, '').trim())?.[1];
  if (tail !== undefined && !startsCanonical(tail.trim())) return true;
  let originalAfter = after;
  for (let index = namedObject.indexOf(':'); index >= 0; index = namedObject.indexOf(':', index + 1)) {
    if (normalize(namedObject.slice(index + 1)) === after) { originalAfter = namedObject.slice(index + 1); break; }
  }
  return [...originalAfter.matchAll(CAPITALIZED_NAME)].some((match) => !startsCanonical(normalize(match[0])));
}

function offersUnauthorizedBenefit(sentence: string): boolean {
  // Una negación alcanza su cláusula, nunca una oferta afirmativa posterior.
  const clauses = sentence.split(/[,;]|\b(?:pero|aunque|sin embargo)\b|\by\s+(?=(?:(?:para\s+(?:vos|ti|usted)|en\s+tu\s+caso)\s+)?(?:te\s+)?(?:damos|ofrecemos|hacemos|tenemos|aplicamos|hay)\b)/u);
  const topic = /^\s*(?:sobre|en cuanto a|respecto (?:a|de))\s+(?:(?:los|las)\s+)?(?:becas?|descuentos?)\s*[.:?]?\s*$/u;
  const deniesTopic = /^\s*(?:no|nunca|tampoco)\s+(?:ofrecemos|ofrece|hacemos|hace|tenemos|damos|aplicamos|hay|incluye|podemos\s+ofrecer)\s*(?:$|[.:]|(?:promociones?|rebajas?|becas?|descuentos?)\b)/u;
  const uncertainTopic = /^\s*no\s+(?:(?:tengo|tenemos)\s+(?:informacion|datos?)\s+confirmad[ao]s?|(?:puedo|podemos)\s+confirmar(?:te)?\s+ningun[oa]?)\s*[.:]?\s*$/u;
  const hasTopic = clauses.some(clause => topic.test(clause) || COMMERCIAL_BENEFIT.test(clause));
  return clauses.some((clause, index) => {
    // "Sobre descuentos, no hay..." names the topic before denying it.
    // Retain the topic as context for an affirmative "te ofrecemos una".
    if (topic.test(clause)) {
      return index + 1 < clauses.length
        && !deniesTopic.test(clauses[index + 1]!) && !uncertainTopic.test(clauses[index + 1]!);
    }
    const referentialOffer = hasTopic
      && /\b(?:damos|ofrecemos|tenemos|aplicamos|hay)\s+(?:un[oa]?|algun[oa]?|otr[oa])\b/u.test(clause)
      && !/^\s*(?:no|nunca|tampoco)\b/u.test(clause);
    return referentialOffer || (COMMERCIAL_BENEFIT.test(clause)
      && !DENIED_BENEFIT.test(clause)
      && !UNCERTAIN_BENEFIT.test(clause)
      && !/^\s*ni\b/u.test(clause));
  });
}

/** Compara el nombre ofrecido, dejando libre la descripción que lo acompaña. */
function containsUnknownOffering(sentence: string, names: readonly string[], areas: readonly string[]): boolean {
  const normalized = normalize(sentence);
  const canonicalNames = names.map(normalize).filter(Boolean).sort((a, b) => b.length - a.length);
  const canonicalAreas = areas.map(normalize).filter(Boolean).sort((a, b) => b.length - a.length);
  const canonicalAreaAliases = [...new Set(canonicalAreas.flatMap((area) => {
    const short = area.replace(/^(?:area|academia)\s+de\s+/u, '');
    return short === area ? [area] : [area, short];
  }))].sort((a, b) => b.length - a.length);
  for (const claim of sentence.matchAll(OFFERING_CLAIM)) {
    if (/\b(?:no|nunca|tampoco)\s*$/u.test(normalized.slice(0, claim.index))) continue;
    const namedObject = claim[1]!.trim();
    let remainder = normalize(namedObject);
    if (GENERIC_CATALOG.test(remainder)) continue;
    if (NON_COURSE_OBJECT.test(remainder)) continue;
    const areaClaim = remainder.replace(/^(?:cursos|diplomados)\s+(?:de|en)\s+/u, '');
    if (areaClaim !== remainder && areas.some((area) => normalize(area) === areaClaim)) continue;
    // "Te recomiendo seguir por chat" no identifica un curso. Sin un tipo
    // explícito, el alcance léxico son nombres propios y nombres canónicos.
    // Las acciones y course_reference se validan aparte contra sus códigos.
    if (!EXPLICIT_COURSE.test(remainder)
      && !/^\p{Lu}/u.test(namedObject)
      && !canonicalNames.some((name) => remainder.startsWith(name))
      && areaClaim === remainder) continue;
    if (!canonicalNames.some((name) => remainder.startsWith(name))) {
      remainder = remainder.replace(EXPLICIT_COURSE, '');
    }
    while (remainder.length > 0) {
      const name = canonicalNames.find((candidate) => remainder.startsWith(candidate)
        && !/\p{L}/u.test(remainder.slice(candidate.length, candidate.length + 1)));
      if (!name) return true;
      remainder = remainder.slice(name.length).trim();
      // An area descriptor after a comma or colon belongs to the preceding
      // canonical course. Accept natural wording, but resolve the area by an
      // exact canonical name (or its "Academia de" short form).
      const descriptor = remainder.replace(OFFERING_LIST_SEPARATOR, '');
      const membership = descriptor.match(AREA_MEMBERSHIP)
        ?? descriptor.match(COLLECTIVE_AREA_MEMBERSHIP);
      if (membership) {
        const areaObject = descriptor.slice(membership[0].length);
        const area = canonicalAreaAliases.find((candidate) => areaObject.startsWith(candidate)
          && !/\p{L}/u.test(areaObject.slice(candidate.length, candidate.length + 1)));
        if (!area) return true;
        remainder = areaObject.slice(area.length).trim();
        if (remainder.length === 0 || OFFERING_DESCRIPTION.test(remainder)) break;
        const following = remainder.replace(OFFERING_LIST_SEPARATOR, '');
        if (following === remainder) return true;
        remainder = following;
        if (OFFERING_DESCRIPTION.test(remainder)) break;
        continue;
      }
      // After a canonical name a colon either introduces its description
      // ("Marketing Digital: aprendes estrategias…") or is a list item that
      // names another course, which is checked against the canonical names.
      // Only a description (OFFERING_DESCRIPTION or verb-led, any case) ends the
      // check; the colon examined is always the current one.
      if (remainder.startsWith(':')) {
        const after = remainder.slice(1).trim();
        if (after.length === 0) break;
        const discourseAnchor = after.match(DESCRIPTION_DISCOURSE_ANCHOR)?.[0];
        const anchoredDescription = discourseAnchor
          ? after.slice(discourseAnchor.length).trim()
          : null;
        if (OFFERING_DESCRIPTION.test(after) || DESCRIPTION_VERB_LED.test(after)
          || (anchoredDescription !== null
            && (OFFERING_DESCRIPTION.test(anchoredDescription) || DESCRIPTION_VERB_LED.test(anchoredDescription)))) {
          // A description prefix never exempts the rest: an explicit course noun or a capitalized
          // multi-word name inside it is another course and must be canonical.
          if (descriptionNamesUnknownCourse(namedObject, after, canonicalNames)) return true;
          break;
        }
        remainder = after.replace(EXPLICIT_COURSE, '');
        continue;
      }
      if (remainder.length === 0 || OFFERING_DESCRIPTION.test(remainder)) break;
      const next = remainder.replace(OFFERING_LIST_SEPARATOR, '');
      // Extra words attached directly to an exact canonical title change its
      // identity (for example "Real Estate Pro"). Descriptions must use one
      // of the explicit description forms above.
      if (next === remainder) return true;
      remainder = next;
      if (OFFERING_DESCRIPTION.test(remainder)) break;
    }
  }
  return false;
}

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    .toLocaleLowerCase('es')
    .replace(/\s+/gu, ' ')
    .trim();
}


/**
 * `USD 360.00` y `USD 360` son el mismo precio. El primer recorte saca la
 * puntuación de cierre de oración, que el patrón de monto se lleva puesta:
 * sin eso `«...cuotas de USD 30.»` se leía como el monto `30.` y un precio
 * perfectamente canónico quedaba vetado.
 */
function canonicalAmount(value: string): string {
  return value
    .replace(/[.,]+$/u, '')
    .replace(/,/gu, '.')
    .replace(/\.0{1,2}$/u, '');
}

function extractMoney(text: string): string[] {
  const normalized = normalize(text);
  const found: string[] = [];
  for (const pattern of MONEY_PATTERNS) {
    for (const match of normalized.matchAll(pattern)) {
      const [currency, amount] = /^\d/u.test(match[1]!)
        ? [match[2]!, match[1]!]
        : [match[1]!, match[2]!];
      found.push(`${USD_SPELLINGS.test(currency) ? 'usd' : currency} ${canonicalAmount(amount)}`);
    }
  }
  return found;
}

const PAYMENT_COUNT_WORDS: Readonly<Record<string, number>> = {
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6,
  siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
};
const PAYMENT_COUNT = `(?:\\d+|${Object.keys(PAYMENT_COUNT_WORDS).join('|')})`;
const PAYMENT_PLAN_PATTERN = new RegExp(
  `\\b(${PAYMENT_COUNT})\\s*(?:(pagos?|cuotas?)(?:\\s+mensuales?)?|([x×])|de(?=\\s+(?:usd|ars|eur)\\b))`
    + `(?:\\s*(?:de|por|a))?\\s*(?:(?:usd|ars|eur|us\\$)\\s*\\$?\\s*\\d[\\d.,]*|\\d[\\d.,]*\\s*(?:usd|ars|eur|dolar(?:es)?)(?![\\p{L}\\d])|\\d[\\d.,]*)?`,
  'gu',
);

// Remove only the explicitly denied monetary object from the inspection copy,
// never the remainder of a sentence. A following positive offer is inspected
// regardless of its conjunction. The original customer-facing text is untouched.
const PAYMENT_AMOUNT = `(?:(?:usd|ars|eur|us\\$)\\s*\\$?\\s*\\d[\\d.,]*|\\d[\\d.,]*\\s*(?:usd|ars|eur|dolar(?:es)?)(?![\\p{L}\\d]))`;
const COUNTED_PAYMENT_OBJECT = `${PAYMENT_COUNT}\\s*(?:pagos?|cuotas?)\\b(?:\\s+mensuales?)?(?:\\s+(?:de|por|a)\\s+${PAYMENT_AMOUNT})?`;
const PAYMENT_OBJECT = `(?:(?:(?:el|la|un|una|ningun|ninguna|este|esta|ese|esa|otro|otra|los|las)\\s+)?(?:plan(?:es)?|opcion(?:es)?|alternativas?)\\b(?:\\s*(?::|\\b(?:de|en|con)\\b)\\s*${COUNTED_PAYMENT_OBJECT})?|${COUNTED_PAYMENT_OBJECT}|${PAYMENT_AMOUNT})`;
const DENIED_PAYMENT = new RegExp(
  `\\b(?:no|nunca|tampoco)\\s+(?:(?:lo|se)\\s+)?`
    + `(?:ofrezco|ofrecemos|ofrece|tengo|tenemos|hay|contamos|puedo|podemos|puede|puedes|podes|es|son|sale|cuesta|paga|pagas|pagar|pagamos|cobramos|incluimos|existe|existen)\\s+`
    + `(?:(?:ofrecer|dar|hacer|pagar|abonar|elegir)\\p{L}*\\s+)?(?:(?:en|con|de|mas)\\s+)*${PAYMENT_OBJECT}`,
  'gu',
);
const DENIED_PAYMENT_SUFFIX = new RegExp(`${PAYMENT_OBJECT}\\s+(?:no|nunca|tampoco)\\s+(?:(?:lo|se)\\s+)?(?:esta|estan)\\s+(?:disponibles?|habilitad[oa]s?|autorizad[oa]s?)\\b`, 'gu');
// A plan identified only by an amount ("un plan de USD 25"). Denying it is
// accepted ONLY when the customer wrote that same amount in the current
// message: the customer asked about an option that does not exist. Nothing here
// strips an affirmative use, and nothing applies without the customer's text.
const PLAN_AMOUNT_OBJECT = `(?:(?:el|la|un|una|ningun|ninguna|este|esta|ese|esa|otro|otra)\\s+)?(?:plan(?:es)?|opcion(?:es)?|alternativas?)\\s+(?:de|por|a)\\s+${PAYMENT_AMOUNT}`;
const DENIED_CUSTOMER_PLAN_PREFIX = new RegExp(
  `\\b(?:no|nunca|tampoco)\\s+(?:(?:lo|se)\\s+)?(?:ofrezco|ofrecemos|ofrece|tengo|tenemos|hay|contamos|existe|existen)\\s+(?:(?:en|con|de|mas)\\s+)*${PLAN_AMOUNT_OBJECT}`, 'gu');
const DENIED_CUSTOMER_PLAN_SUFFIX = new RegExp(
  `${PLAN_AMOUNT_OBJECT}\\s+(?:no|nunca|tampoco)\\s+(?:(?:lo|se)\\s+)?(?:existen?|(?:esta|estan)\\s+(?:disponibles?|habilitad[oa]s?|autorizad[oa]s?)|ofrecemos|ofrece|tenemos|manejamos)\\b`, 'gu');
const DENIED_COORDINATED_PAYMENT = new RegExp(`\\bni\\s+${PAYMENT_OBJECT}`, 'gu');
const DENIES_COMMERCIAL_AVAILABILITY = /\b(?:no|nunca|tampoco)\s+(?:(?:lo|la|los|las|te)\s+)?(?:ofrezco|ofrecemos|ofrece|tengo|tenemos|hay|contamos|existe|existen)\b/u;

function deniedCustomerAmountPlans(normalized: string, customerAmounts: ReadonlySet<string>): string {
  if (customerAmounts.size === 0) return normalized;
  const deniesOnlyCustomerAmounts = (match: string) => {
    const amounts = extractMoney(match);
    return amounts.length > 0 && amounts.every(amount => customerAmounts.has(amount)) ? ' ' : match;
  };
  return normalized.replace(DENIED_CUSTOMER_PLAN_PREFIX, deniesOnlyCustomerAmounts)
    .replace(DENIED_CUSTOMER_PLAN_SUFFIX, deniesOnlyCustomerAmounts);
}

function assertedPaymentClauses(sentence: string, customerAmounts: ReadonlySet<string> = NO_AMOUNTS): string[] {
  const normalized = normalize(sentence);
  const isQuestion = normalized.trim().endsWith('?');
  // An offered choice still asserts availability, even with question marks.
  const offersChoice = /\b(?:queres|quieres|preferis|prefieres|elegis|te\s+(?:gustaria|sirve|parece))\b/u.test(normalized)
    || /\b(?:podes|puedes|podemos|puedo|podrias)\s+(?:pagar|abonar|hacer|dar|ofrecer|elegir)\p{L}*\b/u.test(normalized);
  if (isQuestion && !offersChoice) return [];
  let asserted = deniedCustomerAmountPlans(normalized, customerAmounts)
    .replace(DENIED_PAYMENT, ' ').replace(DENIED_PAYMENT_SUFFIX, ' ');
  // One availability predicate can deny unlike coordinated objects:
  // "No ofrecemos Mecánica ni 2 cuotas" denies both. Strip only the payment
  // object after `ni`; later positive predicates remain inspectable.
  if (DENIES_COMMERCIAL_AVAILABILITY.test(normalized)) {
    asserted = asserted.replace(DENIED_COORDINATED_PAYMENT, ' ');
  }
  return asserted
    .split(/,(?!\d)|;|:|\b(?:pero|aunque|sino|sin embargo)\b/u);
}

const NO_AMOUNTS: ReadonlySet<string> = new Set();

/** Amounts the customer wrote in the current batch; absent text means none. */
export interface CustomerAmountScopeV1 { readonly customer_text?: string }
function customerAmountsOf(scope?: CustomerAmountScopeV1): ReadonlySet<string> {
  return scope?.customer_text ? new Set(extractMoney(scope.customer_text)) : NO_AMOUNTS;
}

/** Shared assertion scope for monetary fact extraction on both sides of commit. */
export function assertedCommercialClausesV1(content: string, scope?: CustomerAmountScopeV1): readonly string[] {
  const customerAmounts = customerAmountsOf(scope);
  return splitSentences(content).flatMap((segment) => assertedPaymentClauses(segment.text, customerAmounts));
}

/** Only asserted prices; denied availability and clarification questions are not offers. */
export function assertedCommercialPricesV1(content: string, scope?: CustomerAmountScopeV1): readonly string[] {
  return [...new Set(assertedCommercialClausesV1(content, scope).flatMap(extractMoney))];
}

function paymentPlanViolations(
  sentence: string,
  canonical: CanonicalTruthSetV1,
  customerAmounts: ReadonlySet<string>,
): CommercialTruthViolationV1[] {
  if (canonical.payment_plans === undefined) return [];
  const violations: CommercialTruthViolationV1[] = [];
  for (const clause of assertedPaymentClauses(sentence, customerAmounts)) {
    let hasExplicitPlan = false;
    for (const match of clause.matchAll(PAYMENT_PLAN_PATTERN)) {
      // An elided list item ("12 pagos de USD 30, 6 de USD 60") belongs
      // to a payment list only if the sentence itself establishes that topic.
      const explicit = Boolean(match[2] || match[3]);
      if (!explicit && !hasExplicitPlan && !/\b(?:pagos?|cuotas?|plan)\b/u.test(normalize(sentence))) continue;
      hasExplicitPlan ||= explicit;
      const installments = PAYMENT_COUNT_WORDS[match[1]!] ?? Number(match[1]);
      const [price] = extractMoney(match[0]);
      const bareAmount = match[0].match(/(?:de|por|a|[x×])\s*(\d[\d.,]*)$/u)?.[1];
      const allowed = canonical.payment_plans.some((plan) => plan.installments === installments
        && (price !== undefined ? normalize(plan.price) === price
          : bareAmount !== undefined ? extractMoney(plan.price).some((value) => value.split(' ')[1] === canonicalAmount(bareAmount))
          : true));
      if (!allowed) violations.push({
        code: 'PAYMENT_PLAN_NOT_CANONICAL',
        value: price === undefined ? String(installments) : `${installments} x ${price}`,
      });
    }
  }
  return violations;
}

function extractDurations(text: string): string[] {
  return [...normalize(text).matchAll(DURATION_PATTERN)]
    .map((match) => `${canonicalAmount(match[1]!)} ${match[2]!}`);
}

function isCanonicalPaymentDuration(
  sentence: string,
  match: RegExpMatchArray,
  terms: CanonicalTruthSetV1['payment_terms'],
): boolean {
  if (!/^mes(?:es)?$/u.test(match[2]!)) return false;
  const prefix = sentence.slice(0, match.index).split(/;|\b(?:y|pero)\b/u).at(-1) ?? '';
  const subject = [...prefix.matchAll(/\b(?:cuotas?|plan|pagas|paga|pagar|pagos?)\b/gu)].at(-1);
  if (!subject) return false;
  const paymentClause = prefix.slice(subject.index);
  // Un monto cercano no convierte «el curso dura ...» en plazo de cuotas.
  if (/\b(?:curso|programa|formacion|clases|dura|duracion|estudio)\b/u.test(paymentClause)) return false;
  const amounts = extractMoney(paymentClause);
  return (terms ?? []).some((term) => String(term.months) === canonicalAmount(match[1]!)
    && amounts.includes(normalize(term.price)));
}

interface Segment {
  readonly text: string;
  /** Espacio en blanco que seguía a la oración en el original. */
  readonly separator: string;
}

/**
 * Divide en oraciones sin partir un decimal: el delimitador sólo cuenta cuando
 * lo sigue un espacio, así `USD 360.00` queda entero.
 *
 * Cada oración se queda con el separador que la seguía. `processInboundTurn`
 * une `response.messages` con `\n\n`; rearmar todo con un espacio fusionaba
 * dos mensajes distintos en un bloque.
 */
function splitSentences(content: string): Segment[] {
  const segments: Segment[] = [];
  const pattern = /(?<=[.!?])(\s+)/gu;
  let start = 0;
  for (const match of content.matchAll(pattern)) {
    const text = content.slice(start, match.index);
    if (text.trim().length > 0) segments.push({ text, separator: match[1]! });
    start = match.index + match[0].length;
  }
  const tail = content.slice(start);
  if (tail.trim().length > 0) segments.push({ text: tail, separator: '' });
  return segments;
}

/** Rearma conservando el separador original y sin dejar uno colgando al final. */
function joinSegments(segments: readonly Segment[]): string {
  return segments
    .map((segment, index) => (
      index === segments.length - 1 ? segment.text : segment.text + segment.separator
    ))
    .join('');
}

function modalityGroup(text: string): 'online' | 'presential' | null {
  const normalized = normalize(text);
  if (PRESENTIAL_MODALITY.test(normalized)) return 'presential';
  if (ONLINE_MODALITY.test(normalized)) return 'online';
  return null;
}

function sentenceViolations(
  sentence: string,
  canonical: CanonicalTruthSetV1,
  authorizedPrices: ReadonlySet<string>,
  authorizedDurations: ReadonlySet<string>,
  scope?: CustomerAmountScopeV1,
): CommercialTruthViolationV1[] {
  const violations: CommercialTruthViolationV1[] = [];
  const normalized = normalize(sentence);

  for (const price of assertedCommercialPricesV1(sentence, scope)) {
    if (!authorizedPrices.has(price)) {
      violations.push({ code: 'PRICE_NOT_CANONICAL', value: price });
    }
  }

  violations.push(...paymentPlanViolations(sentence, canonical, customerAmountsOf(scope)));

  const namedOfferings = (canonical.offering_durations ?? []).filter((offering) => (
    offering.names.some((name) => {
      const normalizedName = normalize(name);
      return normalizedName.length >= 4 && normalized.includes(normalizedName);
    })
  ));
  const durationsInScope = namedOfferings.length > 0
    ? new Set(namedOfferings.flatMap((offering) => offering.durations.flatMap(extractDurations)))
    : authorizedDurations;
  for (const match of normalized.matchAll(DURATION_PATTERN)) {
    const duration = `${canonicalAmount(match[1]!)} ${match[2]!}`;
    if (!durationsInScope.has(duration)
      && !isCanonicalPaymentDuration(normalized, match, canonical.payment_terms)) {
      violations.push({ code: 'DURATION_NOT_CANONICAL', value: duration });
    }
  }

  const canonicalModality = canonical.modality ? modalityGroup(canonical.modality) : null;
  const claimedModality = modalityGroup(sentence);
  if (canonicalModality && claimedModality && claimedModality !== canonicalModality) {
    violations.push({ code: 'MODALITY_CONTRADICTS_CANONICAL', value: claimedModality });
  }

  // Sólo se puede contradecir un dato que el registro afirma. Con `null` el
  // modelo puede decir que no lo tiene confirmado, que es la verdad.
  if (
    canonical.certification === false
    && CERTIFICATION_NOUN.test(normalized)
    && !NEGATION.test(normalized)
  ) {
    violations.push({ code: 'CERTIFICATION_CONTRADICTS_CANONICAL', value: 'certification' });
  }

  const giftClaims = inspectCourseBonusClaimsV1({content:sentence,
    authorized_bonus_names:canonical.authorized_bonus_names ?? [],
    known_offering_names:canonical.canonical_offering_names ?? canonical.offering_names ?? [],
    paid_offering_names:canonical.paid_offering_names});
  if (FORBIDDEN_PROMISE.test(normalized) || offersUnauthorizedBenefit(normalized)
    || giftClaims.has_unauthorized_claim) {
    violations.push({ code: 'FORBIDDEN_PROMISE', value: 'promise' });
  }

  if (containsUnknownOffering(sentence, canonical.offering_names ?? [], canonical.area_names ?? [])) {
    violations.push({ code: 'OFFERING_NOT_CANONICAL', value: 'offering' });
  }

  // The backend-inserted payment/test URL has opaque ids ("699", "beca"): it is not prose.
  const prose = stripUrlsV1(sentence);
  for (const kind of hardClaimKindsInSentenceV1(prose, { promoExpiresAt: canonical.authorized_promo_expires_at })) {
    violations.push({ code: 'HARD_CLAIM', value: kind });
  }

  const authorizedLogistics = new Set(canonical.course_logistics ?? []);
  if (courseLogisticsIn(prose).some((fact) => !authorizedLogistics.has(fact))) {
    violations.push({ code: 'LOGISTICS_NOT_CANONICAL', value: 'course_logistics' });
  }

  return violations;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function offeringDurationsV1(offering: CanonicalOfferingSourceV1): string[] {
  const durations: string[] = [];
  const classes = positiveInteger(offering.delivery.classes);
  if (classes !== null) durations.push(`${classes} ${classes === 1 ? 'clase' : 'clases'}`);
  const modules = positiveInteger(offering.delivery.modules);
  if (modules !== null) durations.push(`${modules} ${modules === 1 ? 'módulo' : 'módulos'}`);
  const hours = positiveInteger(offering.delivery.hours_per_month);
  if (hours !== null) durations.push(`${hours} horas por mes`);
  return durations;
}

/** Un único valor compartido por todo el alcance, o `null` si difieren. */
function unanimous<T>(values: readonly T[]): T | null {
  if (values.length === 0) return null;
  const [first] = values;
  return values.every((value) => value === first) ? first! : null;
}

/**
 * Con una oferta seleccionada el alcance es esa oferta y nada más: es el turno
 * en el que el precio decide una compra. Sin selección —un turno de
 * exploración— el alcance es el catálogo activo: alcanza con que el valor
 * exista de verdad en alguna oferta publicada.
 */
export function canonicalTruthSetFromOfferingsV1(input: {
  readonly offerings: readonly CanonicalOfferingSourceV1[];
  readonly selected_offering_code: string | null;
  readonly payment_options?: readonly CanonicalPaymentOptionSourceV1[];
  /** Public workspace configuration, never a selected-course price override. */
  readonly allow_workspace_payment_options?: boolean;
}): CanonicalTruthSetV1 {
  const selected = input.selected_offering_code === null
    ? null
    : input.offerings.filter((offering) => offering.code === input.selected_offering_code);
  const scope = selected ?? input.offerings;

  const prices: string[] = [];
  const durations: string[] = [];
  const paymentTerms: { months: number; price: string }[] = [];
  const paymentPlans: { installments: number; price: string }[] = [];
  const courseLogistics = new Set<CourseLogisticsFactV1>();
  // Manual-verified general facts hold for every course (never schedules or dates).
  for (const general of STUDYX_GENERAL_FACTS_V1) for (const fact of courseLogisticsIn(general.value)) courseLogistics.add(fact);
  for (const offering of scope) {
    const currency = offering.currency?.trim() ?? '';
    if (offering.price_type === 'fixed' && offering.price_amount && currency.length > 0) {
      prices.push(`${currency} ${canonicalAmount(offering.price_amount)}`);
    }
    durations.push(...offeringDurationsV1(offering));
    const logisticsSource = [
      offering.description ?? '',
      ...Object.values(offering.delivery).filter((value): value is string => typeof value === 'string'),
    ].join(' ');
    for (const fact of courseLogisticsIn(logisticsSource)) courseLogistics.add(fact);
    if (offering.delivery.access_24_7 === true) courseLogistics.add('access_24_7');
    if (offering.delivery.open_ended === true) courseLogistics.add('open_ended');
    if (positiveInteger(offering.delivery.access_months) !== null) {
      courseLogistics.add('access_duration');
    }
  }

  // Browsing may cite workspace configuration explicitly. Once a course is
  // scoped, its total must still match; global facts cannot override it.
  const applicablePaymentOptions = selected === null
    ? (input.allow_workspace_payment_options ? input.payment_options ?? [] : [])
    : (input.payment_options ?? []).filter((option) => (
        selected.some((offering) => paymentOptionMatchesOffering(option, offering))
      ));
  for (const option of applicablePaymentOptions) {
    const currency = option.total.currency.trim();
    if (currency.length === 0) continue;
    prices.push(`${currency} ${canonicalAmount(option.total.amount)}`);
    const installments = positiveInteger(option.installments);
    const installmentAmount = option.installment_amount ?? (installments === 1 ? option.total.amount : null);
    if (installments !== null && installmentAmount !== null) {
      paymentPlans.push({ installments, price: `${currency} ${canonicalAmount(installmentAmount)}` });
    }
    if (option.installment_amount) {
      prices.push(`${currency} ${canonicalAmount(option.installment_amount)}`);
      const months = positiveInteger(option.installments);
      if (months !== null && months > 1 && /\bmensuales?\b/iu.test(option.label ?? '')) {
        paymentTerms.push({ months, price: `${currency} ${canonicalAmount(option.installment_amount)}` });
      }
    }
  }

  const modalities = scope
    .map((offering) => offering.delivery.modality)
    .filter((modality): modality is string => typeof modality === 'string' && modality.trim() !== '')
    .map((modality) => modality.trim());
  const certifications = scope
    .map((offering) => offering.delivery.certification)
    .filter((certification): certification is boolean => typeof certification === 'boolean');

  return {
    canonical_offering_names: [...new Set(input.offerings.flatMap((offering) => (
      offering.display_name ? [offering.display_name] : []
    )))],
    offering_names: [...new Set(input.offerings.flatMap((offering) => [
      ...(offering.display_name ? [offering.display_name] : []),
      ...(Array.isArray(offering.metadata?.aliases)
        ? offering.metadata.aliases.filter((alias): alias is string => (
            typeof alias === 'string' && alias.trim().length > 0
          ))
        : []),
    ]))],
    area_names: [...new Set(input.offerings.flatMap((offering) => (
      typeof offering.metadata?.academy === 'string' ? [offering.metadata.academy] : []
    )))],
    course_logistics: [...courseLogistics],
    prices: [...new Set(prices)],
    durations: [...new Set(durations)],
    offering_durations: input.offerings.map((offering) => ({
      names: [
        ...(offering.display_name ? [offering.display_name] : []),
        ...(Array.isArray(offering.metadata?.aliases)
          ? offering.metadata.aliases.filter((alias): alias is string => (
              typeof alias === 'string' && alias.trim().length > 0
            ))
          : []),
      ],
      durations: offeringDurationsV1(offering),
    })),
    payment_terms: paymentTerms,
    payment_plans: paymentPlans,
    // Con modalidades distintas en el alcance no hay una sola verdad que
    // contradecir: el guard no puede vetar sin saber de qué curso se habla.
    modality: modalities.length === scope.length ? unanimous(modalities) : null,
    certification: certifications.length === scope.length ? unanimous(certifications) : null,
  };
}

export function enforceCommercialTruthV1(input: {
  readonly content: string;
  readonly authorized_urls: readonly string[];
  readonly canonical: CanonicalTruthSetV1;
  /** The current batch's customer text. Only lets a denial of an amount the customer wrote pass. */
  readonly customer_text?: string;
}): CommercialTruthVerdictV1 {
  // La URL es la única frontera que sigue siendo del turno completo: entregar
  // el resto de un mensaje que además incluía un cobro falso sería peor que
  // callarse.
  const authorizedUrls = new Set(input.authorized_urls);
  const unauthorizedUrls = [...input.content.matchAll(URL_PATTERN)]
    .map((match) => match[0].replace(/[.,!?;:]+$/u, ''))
    .filter((url) => !authorizedUrls.has(url));
  if (unauthorizedUrls.length > 0) {
    return {
      content: null,
      removed: [input.content],
      violations: unauthorizedUrls.map((url) => ({ code: 'UNAUTHORIZED_URL' as const, value: url })),
    };
  }

  const authorizedPrices = new Set(input.canonical.prices.flatMap(extractMoney));
  const authorizedDurations = new Set(input.canonical.durations.flatMap(extractDurations));

  const kept: Segment[] = [];
  const removed: string[] = [];
  const violations: CommercialTruthViolationV1[] = [];

  for (const segment of splitSentences(input.content)) {
    const sentenceFailures = sentenceViolations(
      segment.text,
      input.canonical,
      authorizedPrices,
      authorizedDurations,
      { customer_text: input.customer_text },
    );
    if (sentenceFailures.length === 0) {
      kept.push(segment);
      continue;
    }
    removed.push(segment.text);
    violations.push(...sentenceFailures);
  }

  return {
    content: kept.length > 0 ? joinSegments(kept) : null,
    removed,
    violations,
  };
}
