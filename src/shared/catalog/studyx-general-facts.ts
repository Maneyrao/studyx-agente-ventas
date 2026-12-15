import data from '../../../supabase/seed/data/studyx-general-facts-2026-11-03.json';

/**
 * Course facts from Gabi's manual ("Lo que el alumno recibe", "Cómo se
 * cursa"): authorized value arguments that hold for every course. Verified
 * against the manual by scripts/verify-studyx-general-facts.mjs; they never
 * carry a price or the scholarship. The same ids reach the model context, the
 * backend registry and the logistics guard.
 */
export interface StudyxGeneralFactV1 {
  readonly id: string;
  readonly kind: 'offering_description';
  readonly value: string;
}

const courseFacts = data.facts.map((fact) => ({
  id: fact.id, kind: 'offering_description' as const, value: fact.value,
}));

export const STUDYX_GENERAL_FACTS_V1: readonly StudyxGeneralFactV1[] = [
  ...courseFacts,
  // Institutional information supplied by the owner on 2026-12-10, separate from the course manual.
  {
    id: 'studyx:administrative_office:v1',
    kind: 'offering_description',
    value: 'Studyx tiene una oficina administrativa central. Su dirección física es 16500 Collins Ave, Sunny Isles, FL 33160, Estados Unidos. Es exclusivamente administrativa. Allí no se dictan clases presenciales. La cursada es online. No hay información confirmada sobre visitas a la oficina.',
  },
  // Official channels confirmed by the owner on 2026-12-15 (advisors 4378 and 7076819, support 2177282; the earlier 4372 was wrong); 24/7 attention confirmed on 2026-12-14.
  {
    id: 'studyx:official_channels:v1',
    kind: 'offering_description',
    value: 'Canales oficiales de Studyx: asesores comerciales por WhatsApp +1 786 916 4378 y +1 786 707 6819. Número de asistencia al alumno +1 866 217 7282. Administración: info@mystudyx.com. Departamento de profesores: studyxtutorias@gmail.com. Por este chat la asesora atiende todos los días, a cualquier hora.',
  },
];

export const STUDYX_GENERAL_FACT_IDS_V1: ReadonlySet<string> = new Set(STUDYX_GENERAL_FACTS_V1.map((fact) => fact.id));
