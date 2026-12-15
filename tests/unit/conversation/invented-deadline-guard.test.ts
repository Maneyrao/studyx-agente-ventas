import { describe, expect, it } from 'vitest';
import { hardClaimKindsInTextV1 } from '@/shared/conversation/hard-claims';

const kinds = (text: string) => hardClaimKindsInTextV1(text);

describe('invented deadlines without a promo subject', () => {
  it.each([
    'Tienes hasta el lunes.',
    'Tenés hasta el lunes para aprovechar.',
    'Solo hasta mañana.',
    'Vence el viernes.',
    'El precio es hasta el lunes.',
    'Esto queda disponible hasta el martes.',
    'Tienes hasta el 20 de diciembre.',
    'Solo tienes hasta hoy.',
    'Te conviene inscribirte antes del lunes.',
    'Tienes hasta el próximo lunes.',
  ])('blocks %s', (text) => {
    expect(kinds(text)).toContain('invented_deadline');
  });

  it.each([
    'Arrancas el próximo lunes.',
    'Empiezas el próximo lunes con el próximo inicio.',
    'El próximo inicio es el lunes.',
    'Te conviene inscribirte antes del próximo lunes para empezar con el próximo inicio.',
    'Hasta mañana, que tengas buen día.',
    'Nos vemos, hasta el lunes.',
  ])('allows %s', (text) => {
    expect(kinds(text)).not.toContain('invented_deadline');
  });
});
