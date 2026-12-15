import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';

const SECRET = 'synthetic-Secret-9x!';
afterEach(() => vi.unstubAllEnvs());

describe('redactModelSecrets', () => {
  it('replaces every occurrence of the configured initial password', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', SECRET);
    expect(redactModelSecrets(`USUARIO: a@b.com\nCONTRASEÑA: ${SECRET}\n(${SECRET})`))
      .toBe('USUARIO: a@b.com\nCONTRASEÑA: [REDACTED]\n([REDACTED])');
  });
  it('is a no-op without a configured secret or with an empty one', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', '');
    expect(redactModelSecrets('hola')).toBe('hola');
  });
  it('leaves non-strings untouched', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', SECRET);
    expect(redactModelSecrets(null)).toBeNull();
    expect(redactModelSecrets(undefined)).toBeUndefined();
  });
});
