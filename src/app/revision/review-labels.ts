import type { ReviewOutcome, ReviewOutcomeDetail, ReviewRating, ReviewReason } from '@/lib/conversation-review/access';

export const ratingLabel: Record<ReviewRating, string> = {
  positive: 'Positivo',
  neutral: 'Neutral',
  negative: 'Negativo',
};

export const deliveryLabel = (state: string | null) => {
  if (state === 'delivered') return { text: 'Entregado', failed: false };
  if (state === 'submitted') return { text: 'Enviado', failed: false };
  if (state && /fail|error/iu.test(state)) return { text: 'Falló', failed: true };
  return { text: 'Pendiente', failed: false };
};

const statusLabel: Record<string, string> = {
  delivered: 'Entregado', submitted: 'Enviado', failed: 'Falló', pending: 'Pendiente',
  completed: 'Completada', in_progress: 'En curso',
};
export const diagnosticStatus = (status: string) => statusLabel[status] ?? status;
export const diagnosticKind = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1);

export const outcomeLabel: Record<ReviewOutcome, string> = {
  compro: 'Compró', venta_caida: 'Venta caída', sin_respuesta: 'Sin respuesta', en_curso: 'En curso', cerrada: 'Cerrada',
};
export const outcomeDetailLabel: Record<ReviewOutcomeDetail, string> = {
  link_vencido: 'El link de pago venció', pago_fallido: 'El pago falló', devuelto: 'El pago fue devuelto',
};
export const reasonLabel: Record<ReviewReason, string> = {
  precio: 'Precio', no_es_momento: 'No es el momento', no_era_el_curso: 'No era el curso',
  compro_en_otro_lado: 'Compró en otro lado', solo_consulta: 'Sólo consulta',
  spam_o_equivocado: 'Spam o equivocado', otro: 'Otro',
};
