import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TECHNICAL_FALLBACK_TEXT_V1 } from '@/features/conversation/domain/technical-fallback';

// Deterministic runtime templates speak tuteo (owner rule): no voseo in the copy
// that the pipeline writes itself. Dialect-keyed copy (commercial-followup `vos`
// variant), regexes and the Meta-approved appointment template are out of scope.
const TEMPLATE_FILES = [
  'src/features/conversation/domain/canonical-response-assembler.ts',
  'src/features/conversation/domain/technical-fallback.ts',
  'src/features/fulfillment/post-sale/access-template.ts',
  'src/features/calls/adapters/postgres-retell-orchestration-store.ts',
];
const VOSEO = /\b(?:Podés|podés|Querés|querés|Preferís|preferís|Tenés|tenés|Necesitás|necesitás|Probá|Ingresá|avisame|Avisame|Pasame|pasame|Contame|contame)\b/u;

describe('runtime templates use tuteo', () => {
  it.each(TEMPLATE_FILES)('%s has no voseo in string copy', (file) => {
    const offenders = readFileSync(file, 'utf8').split('\n')
      .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line) && !/RegExp|\/[a-z]*iu?[,;)]|\\b|\\s/u.test(line))
      .filter((line) => VOSEO.test(line));
    expect(offenders).toEqual([]);
  });

  it('the technical fallback asks to retry in tuteo', () => {
    expect(TECHNICAL_FALLBACK_TEXT_V1).toContain('Prueba nuevamente');
  });
});
