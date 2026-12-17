import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  catalogDetailRequestOmitsSubject,
  isCatalogDetailRequest,
  isCatalogRequestNeutral,
  resolveCatalogRequest,
  type CatalogResolutionSnapshot,
  type CatalogSnapshotOffering,
} from '@/features/orchestration/domain/catalog-resolution';

function offering(
  code: string,
  displayName: string,
  academy: string | null,
  aliases: readonly string[] = [],
): CatalogSnapshotOffering {
  return { code, display_name: displayName, academy, aliases };
}

function snapshot(
  offerings: readonly CatalogSnapshotOffering[],
  offeringsTruncated = 0,
): CatalogResolutionSnapshot {
  return { offerings, offerings_truncated: offeringsTruncated };
}

const MARKETING = offering(
  'marketing_digital',
  'Marketing Digital',
  'Academia de Marketing',
);
const COMMUNITY = offering(
  'community_manager',
  'Community Manager',
  'Academia de Marketing',
  ['Gestión de comunidades'],
);
const CELLPHONES = offering(
  'reparacion_celulares',
  'Reparación de Celulares',
  'Academia de Oficios',
);
const PHOTOGRAPHY = offering('fotografia_profesional', 'Fotografía Profesional', 'Emprendedores');
const MOBILE_PHOTOGRAPHY = offering(
  'fotografia_celulares_tiendas_online',
  'Fotografía con Celulares para Tiendas Online',
  'Marketing',
);
const SOLAR = offering('energia_solar_fotovoltaica', 'Energía Solar Fotovoltaica', 'Oficios');

describe('resolveCatalogRequest', () => {
  it.each([
    'Me coparia mas vender, para eso sirve cm?',
    'Sirve comunity manager para eso?',
  ])('resolves a shorthand or typo against courses named in the previous agent turn: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([
      COMMUNITY,
      MARKETING,
      offering('especialista_ventas', 'Especialista en Ventas', 'Academia de Marketing'),
    ]), {
      contextualMessages: [
        'Dentro de marketing tienes tres opciones: Community Manager, Marketing Digital y Especialista en Ventas.',
      ],
    })).toMatchObject({
      kind: 'exact',
      offeringCode: 'community_manager',
    });
  });

  it('does not treat a bare acronym as a catalog reference without dialogue context', () => {
    expect(resolveCatalogRequest('Para eso sirve cm?', snapshot([
      COMMUNITY,
      MARKETING,
    ]))).toEqual({ kind: 'no_catalog_intent' });
  });

  it('keeps an informal no-accent family request inside its canonical course family', () => {
    expect(resolveCatalogRequest('holaa, qiero info d ingles', snapshot([
      offering('ingles_1', 'Inglés 1', 'Idiomas'),
      offering('ingles_2', 'Inglés 2', 'Idiomas'),
      offering('ingles_3', 'Inglés 3', 'Idiomas'),
      MARKETING,
    ]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'holaa, qiero info d ingles',
      candidateCodes: ['ingles_1', 'ingles_2', 'ingles_3'],
      clarification: 'choose_offering',
    });
  });

  it('recovers a misspelled family after an informal availability question', () => {
    expect(resolveCatalogRequest('tenes algo d fotogrfia? con camara', snapshot([
      PHOTOGRAPHY,
      MOBILE_PHOTOGRAPHY,
      MARKETING,
    ]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'tenes algo d fotogrfia? con camara',
      candidateCodes: ['fotografia_celulares_tiendas_online', 'fotografia_profesional'],
      clarification: 'choose_offering',
    });
  });

  it('keeps a hedged final fragment in a burst inside its canonical family', () => {
    expect(resolveCatalogRequest([
      'hola', 'quiero estudiar', 'algo d compu', 'redes creo',
    ], snapshot([
      offering('redes_informaticas', 'Redes Informáticas', 'Tecnología'),
      CELLPHONES,
    ]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'hola\nquiero estudiar\nalgo d compu\nredes creo',
      candidateCodes: ['redes_informaticas'],
      clarification: 'choose_offering',
    });
  });

  it('uses the full burst to distinguish computer repair from phone repair', () => {
    expect(resolveCatalogRequest([
      'soy lucas', 'quiero reparacion', 'de compus', 'cuanto sale?',
    ], snapshot([
      CELLPHONES,
      offering('armado_reparacion_pc', 'Armado y Reparación de PC', 'Tecnología'),
      offering('redes_informaticas', 'Redes Informáticas', 'Tecnología'),
    ]))).toMatchObject({
      kind: 'exact',
      offeringCode: 'armado_reparacion_pc',
    });
  });

  it.each([
    'Fotografía',
    'Hola! Colo estas? Me pasas información del curso de fotografia?',
    'Ya tenía pensado estudiar fotografia.',
    'Quiero aprender fotografía.',
    '¿Qué cursos de fotografía tienen?',
    'Me interesa fotografía, ¿qué opciones hay?',
  ])('asks which photography course a partial subject means: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([
      SOLAR, PHOTOGRAPHY, MARKETING, MOBILE_PHOTOGRAPHY,
    ]))).toEqual({
      kind: 'ambiguous',
      requestedText: text,
      candidateCodes: ['fotografia_celulares_tiendas_online', 'fotografia_profesional'],
      clarification: 'choose_offering',
    });
  });

  it('keeps a positive replacement after rejecting the previously offered choices', () => {
    expect(resolveCatalogRequest('Ninguno, el de fotografía', snapshot([
      SOLAR, PHOTOGRAPHY, MARKETING, MOBILE_PHOTOGRAPHY,
    ]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'Ninguno, el de fotografía',
      candidateCodes: ['fotografia_celulares_tiendas_online', 'fotografia_profesional'],
      clarification: 'choose_offering',
    });
  });

  it.each([
    ['Ninguno, el de fotografía. Gracias'],
    [['Ninguno, el de fotografía', 'Gracias']],
  ])('keeps the latest explicit replacement across a neutral trailing fragment: %j', (messages) => {
    expect(resolveCatalogRequest(messages, snapshot([
      SOLAR, PHOTOGRAPHY, MARKETING, MOBILE_PHOTOGRAPHY,
    ]))).toMatchObject({
      kind: 'ambiguous',
      candidateCodes: ['fotografia_celulares_tiendas_online', 'fotografia_profesional'],
      clarification: 'choose_offering',
    });
  });

  it.each([
    [['Ninguno, el de fotografía', 'No, ninguno']],
    [['Ninguno, el de fotografía. No, ninguno.']],
    [['Ninguno, el de fotografía, no']],
  ])('lets the latest rejection override an earlier replacement: %j', (messages) => {
    expect(resolveCatalogRequest(messages, snapshot([
      SOLAR, PHOTOGRAPHY, MARKETING, MOBILE_PHOTOGRAPHY,
    ]))).toEqual({ kind: 'no_catalog_intent' });
  });

  it.each([
    'Me gusta la fotografía',
    'Trabajo con la fotografía',
  ])('does not infer catalog intent from an ordinary article: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([
      SOLAR, PHOTOGRAPHY, MARKETING, MOBILE_PHOTOGRAPHY,
    ]))).toEqual({ kind: 'no_catalog_intent' });
  });

  it('uses whole topic words for other partial course families', () => {
    expect(resolveCatalogRequest('Busco un curso de reparación', snapshot([
      CELLPHONES,
      offering('reparacion_pc', 'Reparación de Computadoras', 'Oficios'),
      SOLAR,
    ]))).toMatchObject({
      kind: 'ambiguous',
      candidateCodes: ['reparacion_celulares', 'reparacion_pc'],
      clarification: 'choose_offering',
    });
  });

  it('asks to confirm a partial title even when only one course matches', () => {
    expect(resolveCatalogRequest('Curso de fotografía con celulares', snapshot([
      MOBILE_PHOTOGRAPHY, PHOTOGRAPHY,
    ]))).toMatchObject({
      kind: 'ambiguous',
      candidateCodes: ['fotografia_celulares_tiendas_online'],
      clarification: 'choose_offering',
    });
  });

  it.each([
    'Fotografía Profesional',
    'Me interesa Fotografía Profesional.',
  ])('preserves exact title priority over its partial family: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([
      MOBILE_PHOTOGRAPHY, PHOTOGRAPHY, SOLAR,
    ]))).toMatchObject({ kind: 'exact', offeringCode: 'fotografia_profesional' });
  });

  it('lets a later exact selection resolve an earlier partial subject', () => {
    expect(resolveCatalogRequest([
      'Curso de fotografía', 'Elijo Fotografía Profesional',
    ], snapshot([MOBILE_PHOTOGRAPHY, PHOTOGRAPHY]))).toMatchObject({
      kind: 'exact', offeringCode: 'fotografia_profesional',
    });
  });

  it.each(['Curso de fot', 'Curso de fotografía forense', 'Curso de fotomontaje'])(
    'does not turn prefixes or unknown subject qualifiers into an available course: %s',
    (text) => {
      expect(resolveCatalogRequest(text, snapshot([
        MOBILE_PHOTOGRAPHY, PHOTOGRAPHY, SOLAR,
      ]))).toMatchObject({ kind: 'not_found' });
    },
  );

  it.each(['No quiero fotografía', 'Necesito guardar una fotografía'])(
    'does not turn a refusal or unrelated photo mention into a course request: %s',
    (text) => {
      expect(resolveCatalogRequest(text, snapshot([
        MOBILE_PHOTOGRAPHY, PHOTOGRAPHY,
      ]))).toEqual({ kind: 'no_catalog_intent' });
    },
  );

  it('does not resolve partial course identity from a truncated catalog', () => {
    expect(resolveCatalogRequest('Curso de fotografía', snapshot([PHOTOGRAPHY], 1)))
      .toEqual({ kind: 'unavailable', reason: 'snapshot_truncated' });
  });

  it('resolves the reviewed short catalog alias used with a price question', () => {
    const manual = JSON.parse(readFileSync(
      path.join(process.cwd(), 'supabase/seed/data/studyx-manual.json'),
      'utf8',
    )) as {
      courses: Array<{
        code: string;
        name: string;
        academy: string;
        aliases?: string[];
      }>;
    };
    const coaching = manual.courses.find((course) => course.code === 'coaching_liderazgo');
    expect(coaching).toBeDefined();
    expect(resolveCatalogRequest(
      'Coaching, decime también precios',
      snapshot([offering(
        coaching!.code,
        coaching!.name,
        coaching!.academy,
        coaching!.aliases,
      )]),
    )).toMatchObject({
      kind: 'exact',
      offeringCode: 'coaching_liderazgo',
    });
  });

  it.each([
    ['me das el plan de estudio', 'de coaching?'],
    ['me das el plan de estudio de coaching?'],
    ['me pasás el temario de coaching?'],
    ['me pasás el temario del curso de coaching?'],
  ])('resolves a plan-of-study request from a unique canonical title even when the production alias is missing: %j', (...messages) => {
    expect(resolveCatalogRequest(
      messages,
      snapshot([
        offering(
          'coaching_liderazgo',
          'Coaching y Liderazgo',
          'Academia de Negocios',
          [],
        ),
      ]),
    )).toMatchObject({
      kind: 'exact',
      offeringCode: 'coaching_liderazgo',
    });
  });

  it.each([
    'me pasás el programa de las clases?',
    'quiero el programa del curso',
    'quiero el cronograma de Marketing Digital',
  ])('recognizes the real course-detail wording used in WhatsApp: %s', (text) => {
    expect(isCatalogDetailRequest(text)).toBe(true);
  });

  it.each([
    'quiero aprender a usar un programa de diseño',
    'necesito un programa para editar fotos',
  ])('does not confuse software needs with a course-detail request: %s', (text) => {
    expect(isCatalogDetailRequest(text)).toBe(false);
  });

  it.each([
    'Me interesa Inglés 2, me pasás el temario?',
    'Inglés 2: pasame el programa',
  ])('keeps an explicit course reference ahead of the implicit-detail fallback: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([
      offering('ingles_1', 'Inglés 1', 'Idiomas'),
      offering('ingles_2', 'Inglés 2', 'Idiomas'),
    ]))).toMatchObject({ kind: 'exact', offeringCode: 'ingles_2' });
  });

  it.each([
    '¿Me das el plan de estudio?',
    '¿Cuál es el plan de pago?',
  ])('keeps a generic plan request neutral when it does not identify a course: %s', (text) => {
    expect(resolveCatalogRequest(
      text,
      snapshot([offering('coaching_liderazgo', 'Coaching y Liderazgo', 'Academia de Negocios')]),
    )).toEqual({ kind: 'no_catalog_intent' });
  });

  it.each([
    ['¿Me pasás el temario?', true],
    ['¿Me pasás el programa de las clases?', true],
    ['¿Me pasás el cronograma?', true],
    ['¿Me pasás el temario de Astronomía?', false],
    ['¿Me pasás el programa de Astronomía?', false],
    ['¿Me pasás el cronograma de Astronomía?', false],
    [['¿Me pasás el temario?', 'de Astronomía'], false],
    ['¿Me das el plan de estudio sobre Coaching deportivo?', false],
  ])('detects whether a course-detail request genuinely omits its subject: %j', (text, expected) => {
    expect(catalogDetailRequestOmitsSubject(text)).toBe(expected);
  });

  it('keeps an administrative identity confirmation neutral to the remembered course', () => {
    const text = 'Repetime con qué datos quedé anotada, quiero confirmar que están bien.';

    expect(resolveCatalogRequest(text, snapshot([offering('excel', 'Excel Integral', null)]))).toEqual({
      kind: 'no_catalog_intent',
    });
    expect(isCatalogRequestNeutral(text)).toBe(true);
  });

  it('does not treat design software prerequisites as a new course request', () => {
    const text = '¿Se puede hacer sin haber usado nunca un programa de diseño?';
    expect(resolveCatalogRequest(text, snapshot([
      offering('autocad', 'AutoCAD orientado al Diseño de Interiores', 'Tecnología'),
    ]))).toEqual({ kind: 'no_catalog_intent' });
    expect(isCatalogRequestNeutral(text)).toBe(true);
  });

  it('keeps a generic request about the selected course out of catalog resolution', () => {
    const text = 'Contame en detalle qué incluye el curso.';
    expect(resolveCatalogRequest(text, snapshot([
      offering('autocad', 'AutoCAD orientado al Diseño de Interiores', 'Tecnología'),
      offering('coaching_liderazgo', 'Coaching y Liderazgo', 'Administración'),
      offering('illustrator', 'Adobe Illustrator', 'Diseño'),
    ]))).toEqual({ kind: 'no_catalog_intent' });
    expect(isCatalogRequestNeutral(text)).toBe(true);
  });

  it('treats a split generic catalog enquiry as browsing, not as an unknown course', () => {
    const text = ['Dame info', 'De los cursos'];
    expect(resolveCatalogRequest(text, snapshot([
      offering('ingles-1', 'Inglés 1', 'Idiomas'),
      offering('redes', 'Redes Informáticas', 'Tecnología'),
    ]))).toEqual({ kind: 'no_catalog_intent' });
  });

  it.each([
    '¿Se puede hacer sin usar un programa de diseño?',
    'Nunca usé un programa de diseño, ¿igual puedo hacer el curso?',
  ])('keeps a bounded program-requirement phrase neutral: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([MARKETING]))).toEqual({
      kind: 'no_catalog_intent',
    });
    expect(isCatalogRequestNeutral(text)).toBe(true);
    expect(isCatalogDetailRequest(text)).toBe(false);
  });

  it.each([
    'Necesito información del programa de Astronomía',
    'Necesito información del programa de Marketing de Afiliados',
  ])('keeps a genuinely requested unknown program fail-closed: %s', (text) => {
    expect(resolveCatalogRequest(text, snapshot([MARKETING]))).toMatchObject({
      kind: 'not_found',
      requestedText: text,
    });
    expect(isCatalogRequestNeutral(text)).toBe(false);
  });

  it('lets a later explicit unknown-program request outrank experience context in the same message', () => {
    const text = 'Nunca usé un programa de diseño; necesito información del programa de Astronomía';

    expect(resolveCatalogRequest(text, snapshot([MARKETING]))).toMatchObject({
      kind: 'not_found',
      requestedText: text,
    });
    expect(isCatalogRequestNeutral(text)).toBe(false);
  });

  it('resolves a descriptive "el de" reply against two previously presented course names', () => {
    expect(resolveCatalogRequest(
      'El de sacar fotos de productos con el celu.',
      snapshot([
        offering(
          'foto_celular',
          'Fotografía con Celulares para Tiendas Online',
          'Marketing',
          ['fotos de productos con el celu'],
        ),
        offering('foto_profesional', 'Fotografía Profesional', 'Emprendedores'),
      ]),
    )).toEqual({
      kind: 'exact',
      offeringCode: 'foto_celular',
      displayName: 'Fotografía con Celulares para Tiendas Online',
      academy: 'Marketing',
      match: 'canonical',
    });
  });

  it('returns the canonical SKU and name for an exact course mention', () => {
    expect(resolveCatalogRequest('Quiero Marketing Digital', snapshot([MARKETING]))).toEqual({
      kind: 'exact',
      offeringCode: 'marketing_digital',
      displayName: 'Marketing Digital',
      academy: 'Academia de Marketing',
      match: 'canonical',
    });
  });

  it('normalizes Spanish accents, case, whitespace, and punctuation', () => {
    expect(
      resolveCatalogRequest(
        '  ¿REPARACION...   DE CELULARES?! ',
        snapshot([CELLPHONES]),
      ),
    ).toMatchObject({
      kind: 'exact',
      offeringCode: 'reparacion_celulares',
      displayName: 'Reparación de Celulares',
      match: 'canonical',
    });
  });

  it('resolves only aliases supplied structurally by the snapshot', () => {
    expect(
      resolveCatalogRequest(
        '¿Tienen GESTION, de comunidades?',
        snapshot([MARKETING, COMMUNITY]),
      ),
    ).toMatchObject({
      kind: 'exact',
      offeringCode: 'community_manager',
      displayName: 'Community Manager',
      match: 'canonical',
    });
  });

  it('resolves a canonical SKU without exposing another match dialect', () => {
    const coded = offering('mkt_101', 'Marketing para Negocios', 'Academia de Marketing');

    expect(resolveCatalogRequest('Quiero mkt_101', snapshot([coded]))).toEqual({
      kind: 'exact',
      offeringCode: 'mkt_101',
      displayName: 'Marketing para Negocios',
      academy: 'Academia de Marketing',
      match: 'canonical',
    });
  });

  it('accepts a typo only when one canonical course is sufficiently close', () => {
    expect(
      resolveCatalogRequest(
        '¿Tienen el curso de reparacion de celulare?',
        snapshot([CELLPHONES, MARKETING]),
      ),
    ).toMatchObject({
      kind: 'exact',
      offeringCode: 'reparacion_celulares',
      displayName: 'Reparación de Celulares',
      match: 'unique_typo',
    });
  });

  it('does not run typo matching without explicit catalog intent', () => {
    const oratory = offering('oratoria', 'Oratoria', 'Academia de Comunicación');

    expect(resolveCatalogRequest('El oratorio está cerrado', snapshot([oratory]))).toEqual({
      kind: 'no_catalog_intent',
    });
  });

  it('does not choose arbitrarily when a typo is close to multiple courses', () => {
    const result = resolveCatalogRequest(
      'Busco el curso de diseño interiore',
      snapshot([
        offering('diseno_interior', 'Diseño Interior', 'Academia de Diseño'),
        offering('diseno_interiores', 'Diseño Interiores', 'Academia de Diseño'),
      ]),
    );

    expect(result).toEqual({
      kind: 'ambiguous',
      requestedText: 'Busco el curso de diseño interiore',
      candidateCodes: ['diseno_interior', 'diseno_interiores'],
      clarification: 'choose_offering',
    });
  });

  it('returns not_found only when a non-empty snapshot is complete', () => {
    const result = resolveCatalogRequest(
      '¿Tienen un curso de Astronomía?',
      snapshot([MARKETING, COMMUNITY, CELLPHONES]),
    );

    expect(result).toEqual({
      kind: 'not_found',
      requestedText: '¿Tienen un curso de Astronomía?',
      requestedArea: null,
      alternativeCodes: ['community_manager', 'marketing_digital', 'reparacion_celulares'],
    });
  });

  it('treats a bare availability question about an absent subject as catalog intent', () => {
    expect(resolveCatalogRequest('¿Tienen Astronomía?', snapshot([MARKETING, COMMUNITY]))).toEqual({
      kind: 'not_found',
      requestedText: '¿Tienen Astronomía?',
      requestedArea: null,
      alternativeCodes: ['community_manager', 'marketing_digital'],
    });
  });

  it('keeps a concrete fallback course after an unavailable first choice', () => {
    expect(resolveCatalogRequest(
      'tenes medicina? sino excel',
      snapshot([
        offering('excel_integral', 'Excel Integral', 'Academia de Negocios'),
        MARKETING,
      ]),
    )).toEqual({
      kind: 'ambiguous',
      requestedText: 'tenes medicina? sino excel',
      candidateCodes: ['excel_integral'],
      clarification: 'choose_offering',
    });
  });

  it('treats a bare explicit unknown-course selection as catalog intent', () => {
    expect(resolveCatalogRequest('Quiero Python', snapshot([MARKETING, COMMUNITY]))).toEqual({
      kind: 'not_found',
      requestedText: 'Quiero Python',
      requestedArea: null,
      alternativeCodes: ['community_manager', 'marketing_digital'],
    });
  });

  it('returns unavailable instead of asserting absence from a truncated snapshot', () => {
    expect(
      resolveCatalogRequest(
        '¿Tienen un curso de Astronomía?',
        snapshot([MARKETING, COMMUNITY], 4),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_truncated' });
  });

  it('returns unavailable when the snapshot is missing', () => {
    expect(resolveCatalogRequest('¿Tienen cursos de ventas?', null)).toEqual({
      kind: 'unavailable',
      reason: 'snapshot_missing',
    });
  });

  it('does not require a snapshot for a neutral message', () => {
    expect(resolveCatalogRequest('Hola', null)).toEqual({ kind: 'no_catalog_intent' });
  });

  it('returns unavailable for catalog intent when the snapshot is invalid', () => {
    expect(resolveCatalogRequest('¿Tienen cursos de ventas?', snapshot([]))).toEqual({
      kind: 'unavailable',
      reason: 'snapshot_invalid',
    });
  });

  it('does not expose an invalid snapshot error for a neutral message', () => {
    expect(resolveCatalogRequest('Hola', snapshot([]))).toEqual({ kind: 'no_catalog_intent' });
  });

  it('returns no_catalog_intent when the user did not mention or ask for a course', () => {
    expect(resolveCatalogRequest('Hola, muchas gracias.', snapshot([MARKETING]))).toEqual({
      kind: 'no_catalog_intent',
    });
  });

  it('does not treat a generic availability question as catalog intent', () => {
    expect(
      resolveCatalogRequest('¿Tienen horarios los sábados?', snapshot([MARKETING])),
    ).toEqual({ kind: 'no_catalog_intent' });
  });

  it('does not treat a generic fact follow-up about the selected program as a new catalog search', () => {
    expect(
      resolveCatalogRequest('¿Cuántas clases tiene el programa completo?', snapshot([MARKETING])),
    ).toEqual({ kind: 'no_catalog_intent' });
  });

  it.each([
    'Lo busco para trabajar en soporte técnico.',
    'Lo busco para mejorar como líder de equipo.',
    'Lo quiero para promocionar mi emprendimiento.',
    'Quiero aprender para empezar un emprendimiento.',
  ])('does not reinterpret a diagnostic goal as a new catalog search: %s', (message) => {
    expect(resolveCatalogRequest(message, snapshot([MARKETING, COMMUNITY]))).toEqual({
      kind: 'no_catalog_intent',
    });
  });

  it('does not treat a demonstrative payment-plan choice as a new course selection', () => {
    expect(
      resolveCatalogRequest(
        'Buenísimo. Lo quiero pagar en 6 cuotas de 60 dólares, ya elegí esa opción.',
        snapshot([MARKETING]),
      ),
    ).toEqual({ kind: 'no_catalog_intent' });
  });

  it('does not treat a generic payment option as a course selection', () => {
    expect(
      resolveCatalogRequest(
        'Mejor voy con la opción más liviana por mes. Confirmo 12 pagos de 30 dólares.',
        snapshot([MARKETING]),
      ),
    ).toEqual({ kind: 'no_catalog_intent' });
  });

  it.each([
    'Perfecto, quiero las 12 cuotas de 30 dólares.',
    'Elijo los 12 pagos de 30 dólares.',
    'Bueno, prefiero sacármelo de encima. Pago único de 360 dólares.',
    'No me mandes el link todavía, quiero pensarlo.',
    'Quiero the cheapest plan.',
  ])('keeps payment and link-control language out of course selection: %s', (message) => {
    expect(resolveCatalogRequest(message, snapshot([MARKETING]))).toEqual({
      kind: 'no_catalog_intent',
    });
    expect(isCatalogRequestNeutral(message)).toBe(true);
  });

  it('returns at most three safe alternatives and prefers an explicitly named academy', () => {
    const sameAcademy = [
      offering('autocad', 'AutoCAD', 'Academia de Tecnología'),
      offering('excel', 'Excel Integral', 'Academia de Tecnología'),
      offering('redes', 'Redes Informáticas', 'Academia de Tecnología'),
      offering('soporte_pc', 'Soporte de PC', 'Academia de Tecnología'),
    ];
    const result = resolveCatalogRequest(
      'Busco un curso de Astronomía en la Academia de Tecnología',
      snapshot([MARKETING, ...sameAcademy]),
    );

    expect(result).toEqual({
      kind: 'not_found',
      requestedText: 'Busco un curso de Astronomía en la Academia de Tecnología',
      requestedArea: 'Academia de Tecnología',
      alternativeCodes: ['autocad', 'excel', 'redes'],
    });
  });

  it('returns ambiguous when two courses are mentioned without a selection', () => {
    expect(
      resolveCatalogRequest(
        '¿Marketing Digital o Community Manager?',
        snapshot([MARKETING, COMMUNITY]),
      ),
    ).toEqual({
      kind: 'ambiguous',
      requestedText: '¿Marketing Digital o Community Manager?',
      candidateCodes: ['community_manager', 'marketing_digital'],
      clarification: 'choose_offering',
    });
  });

  it('honors an unequivocal selection from the latest message in a batch', () => {
    expect(
      resolveCatalogRequest(
        ['¿Marketing Digital o Community Manager?', 'Prefiero Community Manager.'],
        snapshot([MARKETING, COMMUNITY]),
      ),
    ).toMatchObject({
      kind: 'exact',
      offeringCode: 'community_manager',
      displayName: 'Community Manager',
      match: 'canonical',
    });
  });

  it('does not select a canonically named course that the customer negated', () => {
    expect(resolveCatalogRequest('No quiero Marketing Digital', snapshot([MARKETING]))).toEqual({
      kind: 'no_catalog_intent',
    });
  });

  it('lets a latest batch correction cancel an earlier exact selection', () => {
    expect(
      resolveCatalogRequest(
        ['Quiero Marketing Digital', 'No mejor no'],
        snapshot([MARKETING]),
      ),
    ).toEqual({ kind: 'no_catalog_intent' });
  });

  it('marks a generic course switch as a history boundary instead of a neutral follow-up', () => {
    const message = 'Cambiemos de curso.';

    expect(resolveCatalogRequest(message, snapshot([MARKETING]))).toEqual({
      kind: 'no_catalog_intent',
    });
    expect(isCatalogRequestNeutral(message)).toBe(false);
  });

  it('keeps a colliding structural alias ambiguous', () => {
    const first = offering('fotografia_movil', 'Fotografía Móvil', 'Academia Creativa', [
      'Fotos con celular',
    ]);
    const second = offering('foto_smartphone', 'Fotografía con Smartphone', 'Academia Creativa', [
      'Fotos con celular',
    ]);

    expect(resolveCatalogRequest('Curso de fotos con celular', snapshot([first, second]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'Curso de fotos con celular',
      candidateCodes: ['foto_smartphone', 'fotografia_movil'],
      clarification: 'choose_offering',
    });
  });

  it('asks to choose an area when the same canonical name exists in multiple academies', () => {
    const north = offering('ingles_norte', 'Inglés Inicial', 'Academia Norte');
    const south = offering('ingles_sur', 'Inglés Inicial', 'Academia Sur');

    expect(resolveCatalogRequest('Quiero Inglés Inicial', snapshot([south, north]))).toEqual({
      kind: 'ambiguous',
      requestedText: 'Quiero Inglés Inicial',
      candidateCodes: ['ingles_norte', 'ingles_sur'],
      clarification: 'choose_area',
    });
  });

  it('uses an explicitly named academy to resolve one homonymous course', () => {
    const north = offering('ingles_norte', 'Inglés Inicial', 'Academia Norte');
    const south = offering('ingles_sur', 'Inglés Inicial', 'Academia Sur');

    expect(
      resolveCatalogRequest(
        'Quiero Inglés Inicial en Academia Norte',
        snapshot([south, north]),
      ),
    ).toEqual({
      kind: 'exact',
      offeringCode: 'ingles_norte',
      displayName: 'Inglés Inicial',
      academy: 'Academia Norte',
      match: 'canonical',
    });
  });

  it('rejects snapshot codes that collide after normalization', () => {
    expect(
      resolveCatalogRequest(
        'Quiero un curso',
        snapshot([
          offering('x-1', 'Ventas Inicial', 'Ventas'),
          offering('x_1', 'Ventas Avanzadas', 'Ventas'),
        ]),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_invalid' });
  });

  it('rejects aliases that normalize to an empty value', () => {
    expect(
      resolveCatalogRequest(
        'Quiero un curso',
        snapshot([offering('ventas', 'Ventas', 'Ventas', ['   '])]),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_invalid' });
  });

  it('rejects an alias that impersonates another offering canonical identity', () => {
    expect(
      resolveCatalogRequest(
        'Quiero un curso',
        snapshot([
          offering('ventas', 'Ventas', 'Negocios', ['Community Manager']),
          offering('community', 'Community Manager', 'Marketing'),
        ]),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_invalid' });
  });

  it('does not claim that a typo is unique when the snapshot is truncated', () => {
    expect(
      resolveCatalogRequest(
        'Quiero reparacion de celulare',
        snapshot([CELLPHONES, MARKETING], 1),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_truncated' });
  });

  it('does not claim an exact course identity from a truncated snapshot', () => {
    expect(
      resolveCatalogRequest(
        'Quiero Marketing Digital',
        snapshot([MARKETING, COMMUNITY], 1),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_truncated' });
  });
});

describe('redundant aliases of the same offering (7602 pilot index)', () => {
  const fixture = JSON.parse(
    readFileSync(path.join(process.cwd(), 'tests/fixtures/catalog-index-redundant-aliases.json'), 'utf8'),
  ) as { offerings: Array<{ code: string; display_name: string; academy: string | null; aliases: string[] }> };
  const real = snapshot(fixture.offerings);

  it.each([
    ['plomeria', 'plomeria'],
    ['ingles 1', 'ingles_1'],
    ['dame info sobre el curso de plomeria', 'plomeria'],
    ['quiero comprar el curso de ingles 1', 'ingles_1'],
    ['quiero el curso de ingles iv', 'ingles_4'],
    ['quiero el curso de real estate', 'real_estate'],
  ])('does not invalidate the snapshot for %j', (message, code) => {
    expect(resolveCatalogRequest(message, real)).toMatchObject({ kind: 'exact', offeringCode: code });
  });

  it('keeps useful aliases after dropping the redundant ones', () => {
    expect(resolveCatalogRequest('quiero el curso de plomero', real)).toMatchObject({
      kind: 'exact',
      offeringCode: 'plomeria',
    });
  });

  it('still rejects a real collision between different offerings', () => {
    expect(
      resolveCatalogRequest(
        'Quiero un curso',
        snapshot([
          offering('plomeria', 'Plomería', 'Oficios', ['Real Estate']),
          offering('real_estate', 'Real Estate', 'Emprendedores', ['plomería']),
        ]),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_invalid' });
  });

  it('still rejects an alias equal to another offering code, even if it also repeats its own', () => {
    expect(
      resolveCatalogRequest(
        'Quiero un curso',
        snapshot([
          offering('plomeria', 'Plomería', 'Oficios', ['plomería', 'word']),
          offering('word', 'Word', 'Negocios'),
        ]),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'snapshot_invalid' });
  });
});
