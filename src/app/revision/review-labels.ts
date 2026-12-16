import type { ReviewRating } from '@/lib/conversation-review/access';

export const ratingLabel: Record<ReviewRating, string> = {
  positive: 'Positivo',
  neutral: 'Neutral',
  negative: 'Negativo',
};
