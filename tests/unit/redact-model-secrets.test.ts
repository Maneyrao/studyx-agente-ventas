import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';

describe('redactModelSecrets fails closed for short secrets', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('redacts a short secret when it stands alone', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', 'Ab1.5');
    expect(redactModelSecrets('📌 CONTRASEÑA: Ab1.5\nlisto')).toBe('📌 CONTRASEÑA: [REDACTED]\nlisto');
  });
  it('leaves a short secret that is only part of a price or phone', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', '12345');
    expect(redactModelSecrets('precio 123456 usd, tel 5491112345')).toBe('precio 123456 usd, tel 5491112345');
    expect(redactModelSecrets('clave 12345 ok')).toBe('clave [REDACTED] ok');
  });
  it('redacts a long secret anywhere it appears', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', 'Estudio2026');
    expect(redactModelSecrets('xEstudio2026y')).toBe('x[REDACTED]y');
  });
});
