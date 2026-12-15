import { describe, expect, it } from 'vitest';
import { maskText } from '../../../scripts/lib/conversation-export';

describe('export text privacy', () => {
  it('pseudonymizes profile names without replacing parts of other words', () => {
    expect(maskText('María Pérez: hola María. Academia.', ['María Pérez', 'María', 'Pérez']))
      .not.toMatch(/María|Pérez/u);
    expect(maskText('Ana: mañana', ['Ana'])).toContain('mañana');
  });
  it('removes credential-bearing messages and unlabelled service tokens', () => {
    for (const text of ['Tu contraseña es Estudia123!', 'Usuario ana y clave SecretoEspecial!', 'Bearer abcdefghijklmnopqrstuvwxyz', 'sk_live_123456789abcdefghijk']) {
      const masked = maskText(text);
      expect(masked).not.toMatch(/Estudia123|SecretoEspecial|abcdefghijklmnopqrstuvwxyz|123456789abcdefghijk/u);
    }
  });
});
