import { z } from 'zod';

const memberSchema = z.object({
  name: z.string().trim().min(1).max(80),
  role: z.enum(['admin', 'reviewer']),
}).strict();
const membersSchema = z.record(z.uuid(), memberSchema);

export type ReviewMember = z.infer<typeof memberSchema> & { id: string };

export function reviewMemberFor(id: string, allowlist: string): ReviewMember | null {
  try {
    const parsed = membersSchema.safeParse(JSON.parse(allowlist));
    const member = parsed.success && Object.hasOwn(parsed.data, id) ? parsed.data[id] : undefined;
    return member ? { ...member, id } : null;
  } catch {
    return null;
  }
}

export function mayReadDiagnostics(member: ReviewMember | null): boolean {
  return member?.role === 'admin';
}

export function mayChangeRating(member: ReviewMember | null): boolean {
  return member?.role === 'admin';
}

export const reviewId = z.uuid();
const conversationCursor = z.object({ id: reviewId, at: z.iso.datetime({ precision: 6 }) });
export type ReviewListCursor = z.infer<typeof conversationCursor>;

export function decodeReviewListCursor(value?: string): ReviewListCursor | undefined {
  if (!value || value.length > 80) return undefined;
  const [at, id, extra] = value.split('~');
  if (extra !== undefined) return undefined;
  const parsed = conversationCursor.safeParse({ id, at });
  return parsed.success ? parsed.data : undefined;
}

export function encodeReviewListCursor(cursor: ReviewListCursor): string {
  return `${cursor.at}~${cursor.id}`;
}

export const reviewNote = z.object({
  id: reviewId,
  conversationId: reviewId,
  messageId: reviewId.nullable(),
  body: z.string().trim().min(1).max(2000),
});

export type ReviewNoteInput = z.infer<typeof reviewNote>;

export const ratings = ['positive', 'neutral', 'negative'] as const;
export type ReviewRating = typeof ratings[number];
export type ReviewSaleFilter = '' | 'pending' | 'paid';
export type ReviewRatingFilter = '' | 'sin' | ReviewRating;

export const reviewRating = z.object({
  id: reviewId,
  conversationId: reviewId,
  rating: z.enum([...ratings, 'unrated']),
});

export type ReviewRatingInput = z.infer<typeof reviewRating>;
