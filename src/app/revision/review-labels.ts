import type { ReviewRating } from '@/lib/conversation-review/access';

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
