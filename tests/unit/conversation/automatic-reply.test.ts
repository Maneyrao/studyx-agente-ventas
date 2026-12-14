import { describe, expect, it } from 'vitest';

import { isAutomaticReplyV1 } from '../../../src/shared/conversation/automatic-reply';

describe('isAutomaticReplyV1', () => {
  it.each([
    "Thank you for your message. We're unavailable right now, but will respond as soon as possible.",
    'Thank you for contacting Mary Maid Service LLC! Please let us know how we can help you.',
    'Thanks for reaching out! We’re currently closed. We will get back to you soon.',
    'This is an automated message. Please do not reply.',
    'Gracias por contactarnos. En este momento no estamos disponibles, te responderemos a la brevedad.',
    'Gracias por escribirnos! ¿En qué podemos ayudarte?',
    'Este es un mensaje automático: nuestro horario es de 9 a 18.',
  ])('detects the business auto-reply %j', (text) => {
    expect(isAutomaticReplyV1(text)).toBe(true);
  });

  it.each([
    '',
    'gracias',
    'Gracias por la info',
    'ok gracias por tu ayuda',
    'thank you',
    'Thank you for your message',
    'gracias por tu mensaje, me interesa el curso de fotografía',
    'Gracias por contactarme, quiero saber el precio',
    'Hola, en este momento no puedo hablar, te escribo luego',
    'How can we pay the course?',
    'Thanks for reaching out. I will respond tomorrow',
    'esto es una respuesta automática?',
    'Is this an automated message?',
    'sos un bot? me mandaste un mensaje automático',
  ])('keeps the ordinary customer text %j', (text) => {
    expect(isAutomaticReplyV1(text)).toBe(false);
  });
});
