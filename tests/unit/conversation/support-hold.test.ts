import { describe, expect, it } from 'vitest';
import { evaluateSupportIssueV1 } from '@/shared/conversation/support-hold';

const id = '11111111-1111-4111-8111-111111111111';
const open = (text: string, is_student: boolean, quote = text) => evaluateSupportIssueV1({
  issue: { status: 'open', source_message_id: id, source_quote: quote }, batch: [{ id, text }], is_student,
});

describe('support issue evaluation', () => {
  it.each([
    'No me llegó el acceso al campus',
    'No puedo ingresar al campus',
    'Me cobraron dos veces',
    'Quiero cambiar de curso',
    'Mi certificado no aparece',
    'Tengo un reclamo',
  ])('opens for a verified student: %s', (text) => {
    expect(open(text, true)).toMatchObject({ accepted: true });
  });

  it('opens when the customer declares being a student with a problem', () => {
    expect(open('Soy alumna y no puedo entrar al campus', false)).toMatchObject({ accepted: true, kind: 'campus' });
    expect(open('Ya pagué y no me llegó el acceso', false)).toMatchObject({ accepted: true });
  });

  it('does not treat a negated student declaration as enrollment evidence', () => {
    expect(open('No soy alumna y no puedo entrar al campus', false)).toEqual({ accepted: false, reason: 'NOT_A_STUDENT' });
  });

  it('does not open for an unknown contact who never declares being a student', () => {
    expect(open('No puedo ingresar al campus de ustedes', false)).toEqual({ accepted: false, reason: 'NOT_A_STUDENT' });
  });

  it.each([
    'La tarjeta no pasa',
    'No me deja pagar el link',
    'No puedo pagar, me da error el checkout',
    'El link de pago no funciona',
  ])('never opens for a payment failure before buying: %s', (text) => {
    expect(open(text, false)).toEqual({ accepted: false, reason: 'PRE_PURCHASE_PAYMENT_FAILURE' });
    expect(open(text, true)).toEqual({ accepted: false, reason: 'PRE_PURCHASE_PAYMENT_FAILURE' });
  });

  it('rejects a quote that is not in the current batch', () => {
    expect(open('Hola', true, 'No me llegó el acceso')).toEqual({ accepted: false, reason: 'SOURCE_NOT_IN_BATCH' });
    expect(evaluateSupportIssueV1({
      issue: { status: 'open', source_message_id: '22222222-2222-4222-8222-222222222222', source_quote: 'x' },
      batch: [{ id, text: 'x' }], is_student: true,
    })).toEqual({ accepted: false, reason: 'SOURCE_NOT_IN_BATCH' });
  });

  it('does not close with a positive substring inside a negated resolution, or a later correction', () => {
    expect(evaluateSupportIssueV1({ issue: { status: 'resolved', source_message_id: id, source_quote: 'resuelto' },
      batch: [{ id, text: 'No está resuelto' }], is_student: true,
    })).toMatchObject({ accepted: false });
    expect(evaluateSupportIssueV1({ issue: { status: 'resolved', source_message_id: id, source_quote: 'Ya pude ingresar' },
      batch: [{ id, text: 'Ya pude ingresar' }, { id: 'later', text: 'No, sigue sin funcionar' }], is_student: true,
    })).toMatchObject({ accepted: false });
  });

  it('uses a student declaration from another inbound in the same burst', () => {
    expect(evaluateSupportIssueV1({ issue: { status: 'open', source_message_id: id, source_quote: 'No puedo ingresar al campus' },
      batch: [{ id: 'previous', text: 'Soy alumna' }, { id, text: 'No puedo ingresar al campus' }], is_student: false,
    })).toMatchObject({ accepted: true });
  });

  it('closes only with a quoted resolution', () => {
    const resolve = (text: string) => evaluateSupportIssueV1({
      issue: { status: 'resolved', source_message_id: id, source_quote: text }, batch: [{ id, text }], is_student: true,
    });
    expect(resolve('Ya pude ingresar, gracias')).toMatchObject({ accepted: true });
    expect(resolve('No está resuelto')).toEqual({ accepted: false, reason: 'NO_RESOLUTION_IN_QUOTE' });
    expect(resolve('Todavía no funciona')).toEqual({ accepted: false, reason: 'NO_RESOLUTION_IN_QUOTE' });
    expect(resolve('Gracias')).toEqual({ accepted: false, reason: 'NO_RESOLUTION_IN_QUOTE' });
  });
});
