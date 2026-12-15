import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactModelSecrets } from '@/lib/security/redact-model-secrets';

describe('redactModelSecrets minimum secret length', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('does not redact a secret shorter than 6 characters', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', '12345');
    expect(redactModelSecrets('precio 12345 usd')).toBe('precio 12345 usd');
  });
  it('redacts a secret of 6 or more characters', () => {
    vi.stubEnv('CENTRAL_CARGA_INITIAL_PASSWORD', '123456');
    expect(redactModelSecrets('clave 123456 ok')).toBe('clave [REDACTED] ok');
  });
});
