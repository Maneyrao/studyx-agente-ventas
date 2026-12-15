import { describe, expect, it } from 'vitest';
import { dropUnsupportedStateAssertionsV1 } from '@/features/conversation/domain/operational-promise-guard';
import { claimsImmediateCallDispatchV1, withoutCallDispatchClaimsV1 } from '@/shared/conversation/call-dispatch-claim';

describe('promises of human contact or response times', () => {
  it.each([
    'Te van a contactar.',
    'Te van a escribir pronto.',
    'Te van a llamar del equipo.',
    'Alguien se comunica con vos.',
    'Alguien se comunica contigo.',
    'Se van a comunicar contigo.',
    'En 24 h te responden.',
    'En unas horas te contestan.',
    'Mañana te responden.',
    'El equipo administrativo te contacta por este chat.',
    'Asistencia al alumno responde en 24 horas.',
    'El equipo administrativo responderá en dos días.',
    'Recibirás una respuesta en unos minutos.',
    'Lo reviso yo.',
    'Yo lo reviso y te cuento.',
  ])('removes: %s', (claim) => {
    expect(dropUnsupportedStateAssertionsV1(`Gracias por escribir. ${claim}`, new Set()))
      .toBe('Gracias por escribir.');
  });

  it.each([
    'Te aviso por este chat cuando se confirme el pago.',
    'Atiendo todos los días, a cualquier hora.',
    'Estoy disponible 24/7 por este chat.',
    'Comunícate con asistencia al alumno al +1 866 217 7282.',
    'Te respondo ahora mismo por acá.',
  ])('keeps: %s', (copy) => {
    expect(dropUnsupportedStateAssertionsV1(copy, new Set())).toBe(copy);
  });
});

describe('future call scheduling claims', () => {
  it.each([
    'Queda agendada.',
    'Tu llamada queda agendada para el lunes.',
    'Te llamo el lunes.',
    'Mañana te llamo.',
    'Queda para el lunes a las 6.',
    'Quedamos para el lunes a las 6.',
    'Te agendé la llamada.',
  ])('detects: %s', (text) => {
    expect(claimsImmediateCallDispatchV1(text)).toBe(true);
    // a registered call never makes a scheduled future call true
    expect(claimsImmediateCallDispatchV1(text, 'requested')).toBe(true);
  });

  it('prunes the sentence and keeps the rest', () => {
    expect(withoutCallDispatchClaimsV1('Queda para el lunes a las 6. Pasame tu correo.')).toBe('Pasame tu correo.');
  });

  it.each([
    'El próximo inicio queda para el lunes.',
    'No te llamo hasta que confirmes.',
    '¿Querés que te llame mañana?',
  ])('does not flag: %s', (text) => {
    expect(claimsImmediateCallDispatchV1(text)).toBe(false);
  });
});
