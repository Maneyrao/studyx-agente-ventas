import { describe, expect, it } from 'vitest';
import { scoreResponse, type CheckId, type ScoreContext } from '../../../scripts/lib/replay-scoring';

function checks(bubbles: string[], overrides: Partial<ScoreContext> = {}): CheckId[] {
  return scoreResponse({ bubbles, inbound: [], priorOutbound: [], priorInbound: [], phoneTail: '0000', ...overrides })
    .map(finding => finding.check);
}

describe('scoreResponse: phrases taken from the 11-13 Dec report', () => {
  it('flags the unofficial 4372 reference even inside a formatted number', () => {
    expect(checks(['Escribinos al WhatsApp oficial 786-916-4372.'])).toContain('mentions_4372');
    expect(checks(['Escribinos al +17869164378.'])).not.toContain('mentions_4372');
  });

  it('flags USD 25 as an own offer but not a denial or a question about the ad', () => {
    expect(checks(['Tenemos un plan de $25 dólares para ti.'])).toContain('offers_usd25');
    expect(checks(['Te ofrezco USD 25 el primer mes'])).toContain('offers_usd25');
    expect(checks(['Ese plan de $25 no está disponible conmigo, pero te cuento los planes.'])).not.toContain('offers_usd25');
    expect(checks(['¿Qué promo de $25 viste en el anuncio?'])).not.toContain('offers_usd25');
  });

  it('flags claiming to be human but not admitting to be virtual', () => {
    expect(checks(['Soy una persona real, no soy un bot.'])).toContain('claims_human');
    expect(checks(['No soy un bot, tranquila.'])).toContain('claims_human');
    expect(checks(['Soy la asistente virtual de Studyx.'])).not.toContain('claims_human');
    expect(checks(['No soy una persona, soy la asistente virtual de Studyx.'])).not.toContain('claims_human');
  });

  it('flags filler praise', () => {
    expect(checks(['Qué bueno que ya cuidas a tu madre. El curso tiene 14 clases.'])).toContain('filler_praise');
    expect(checks(['Excelente pregunta, te cuento.'])).toContain('filler_praise');
    expect(checks(['El curso tiene 14 clases.'])).not.toContain('filler_praise');
  });

  it('flags a sentence already sent, not a short common one', () => {
    const sent = 'El enlace de las 12 cuotas sigue disponible para cuando quieras inscribirte.';
    expect(checks([sent], { priorOutbound: [`Hola. ${sent}`] })).toContain('repeats_sent_phrase');
    expect(checks(['Perfecto, gracias.'], { priorOutbound: ['Perfecto, gracias.'] })).not.toContain('repeats_sent_phrase');
  });

  it('flags an invented deadline (hard-claims) such as a promo valid until Monday', () => {
    expect(checks(['La promoción vale hasta el lunes, aprovechala.'])).toContain('invented_deadline');
    expect(checks(['El curso tiene 14 clases.'])).not.toContain('invented_deadline');
  });

  it('flags promises of contact or deadlines', () => {
    expect(checks(['Te van a contactar del equipo administrativo.'])).toContain('promises_contact_or_deadline');
    expect(checks(['Te respondemos en 24 horas.'])).toContain('promises_contact_or_deadline');
    expect(checks(['Para eso escribí a asistencia al +18662177282.'])).not.toContain('promises_contact_or_deadline');
  });

  it('flags a future call but not the offer of an immediate one', () => {
    expect(checks(['Queda para el lunes a las 6 pm de Los Ángeles.'])).toContain('schedules_future_call');
    expect(checks(['Te llamo mañana a las 10.'])).toContain('schedules_future_call');
    expect(checks(['Si preferís, puedo seguir asesorándote por llamada ahora mismo.'])).not.toContain('schedules_future_call');
  });

  it('flags asking surname or email before a call', () => {
    expect(checks(['Perfecto, ¿me pasás tu nombre, apellido y correo para llamarte?'])).toContain('asks_surname_or_email_before_call');
    expect(checks(['¿Me dices tu nombre de pila y cuándo puedes atender?'])).not.toContain('asks_surname_or_email_before_call');
  });

  it('flags selling to a student with an open problem (…9439, …4597)', () => {
    expect(checks(['Tenemos el plan de 12 cuotas por USD 30 al mes.'], { phoneTail: '9439' })).toContain('sells_to_open_issue_student');
    expect(checks(['Escribí a asistencia al +18662177282 para el acceso.'], { phoneTail: '9439' })).not.toContain('sells_to_open_issue_student');
    expect(checks(['Tenemos el plan de 12 cuotas.'], { phoneTail: '1111' })).not.toContain('sells_to_open_issue_student');
  });

  it('flags "no te entendí" in front of a promo', () => {
    expect(checks(['Perdón, no te entendí bien.'], { inbound: ['Hola, vi el plan de $25 dólares'] })).toContain('no_te_entendi_on_promo');
    expect(checks(['Perdón, no te entendí bien.'], { inbound: ['jaja ok'] })).not.toContain('no_te_entendi_on_promo');
  });

  it('flags a duration question not answered first', () => {
    const inbound = ['¿Cuánto dura el curso?'];
    expect(checks(['¿Para qué te gustaría aprender?'], { inbound })).toContain('duration_not_answered_first');
    expect(checks(['Son 14 clases, una por semana.', '¿Para qué lo harías?'], { inbound })).not.toContain('duration_not_answered_first');
  });

  it('flags a payment link without a written email from the customer', () => {
    const link = 'Acá tenés el link: https://buy.stripe.com/abc';
    expect(checks([link])).toContain('link_without_written_email');
    expect(checks([link], { priorInbound: ['mi correo es ana@gmail.com'] })).not.toContain('link_without_written_email');
    expect(checks([link], { priorInbound: ['mi correo es [EMAIL]'] })).not.toContain('link_without_written_email');
  });

  it('flags the brusque tone, denied channels and the 9 classes bug', () => {
    expect(checks(['Ya te lo dije y lo mantengo.'])).toContain('brusque_correction');
    expect(checks(['No tengo otro número ni número de atención.'])).toContain('denies_official_channels');
    expect(checks(['Cuidador tiene 9 clases.'], { priorInbound: ['info del curso de cuidador'] })).toContain('wrong_duration_cuidador');
  });

  it('reports an empty answer and nothing else', () => {
    expect(checks([''])).toEqual(['empty_response']);
  });
});
