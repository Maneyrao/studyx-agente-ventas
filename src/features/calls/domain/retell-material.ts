import { courseProgramAssetV1, courseProgramUrlV1 } from '@/shared/catalog/course-programs';
import { fichaAcademyV1 } from '@/shared/catalog/gabi-fichas';

// Verbatim cases in the canonical Studyx sales manual, never attributed to a different course.
export const STUDYX_STORIES = {
  'Academia de Oficios': 'Felipe Serrano (Oficios) creó su empresa y hoy tiene un equipo que instala paneles solares y aires acondicionados y hace reparaciones',
  'Academia Gastronómica': 'Cristian y Ana María (Gastronomía) abrieron su negocio gastronómico con los diplomados de catering, cocina y pastelería',
  'Academia de Diseño Informático': 'Amparo y Edson (Diseño Informático) consiguieron empleo como diseñadores gráficos y suman ingresos extra',
} as const;

export function officialVoiceMaterial(type: 'temario' | 'testimonios', course: string) {
  if (type === 'testimonios') {
    const academy = fichaAcademyV1(course);
    const area = academy === 'Academia Gastronómica' || academy === 'Academia de Diseño Informático'
      ? academy : 'Academia de Oficios';
    const key = {
      'Academia Gastronómica': 'cristian-ana',
      'Academia de Diseño Informático': 'amparo-edson',
      'Academia de Oficios': 'felipe',
    }[area];
    return { id: `testimonios:${key}:v1`,
      content: `Te comparto un caso real de Studyx.\n\n${STUDYX_STORIES[area]}.`,
      metadata: { protected_facts: area === 'Academia Gastronómica' ? [{ kind: 'certification', value: 'diploma' }] : [] } };
  }
  const asset = courseProgramAssetV1(course);
  const url = courseProgramUrlV1(course, process.env);
  if (!asset || !url) return null;
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const label = asset.has_program_pdf ? 'el programa' : 'la ficha';
  return { id: `temario:${course}`, content: `Te comparto ${label} de ${asset.name} en PDF.\n${url}`,
    metadata: { authorized_urls: [url], protected_facts: [{ kind: 'modality', value: 'online' }] } };
}
