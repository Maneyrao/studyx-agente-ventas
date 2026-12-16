import postgres from 'postgres';
import {
  encodeReviewListCursor, mayChangeRating, mayReadDiagnostics, type ReviewListCursor, type ReviewMember, type ReviewNoteInput,
  type ReviewOutcome, type ReviewOutcomeDetail, type ReviewOutcomeFilter, type ReviewRating, type ReviewRatingFilter,
  type ReviewRatingInput, type ReviewReason, type ReviewReasonInput,
} from './access';

let pool: postgres.Sql | undefined;

function database() {
  if (pool) return pool;
  const url = process.env.STUDYX_REVIEW_DATABASE_URL;
  if (!url) throw new Error('REVIEW_DATABASE_UNAVAILABLE');
  pool = postgres(url, {
    max: 2, prepare: false, connect_timeout: 5, idle_timeout: 15, max_lifetime: 60,
    connection: { application_name: 'studyx-conversation-review' },
  });
  return pool;
}

type Conversation = {
  id: string; contact_name: string | null; phone_suffix: string; channel: string;
  status: string; last_turn_at: string;
  rating: ReviewRating | null; rated_by: string | null; rated_at: string | null; purchased: boolean;
  outcome: ReviewOutcome; outcome_detail: ReviewOutcomeDetail | null;
};
// Only the open chat reads these: they are costlier than the list columns.
type ConversationDetail = Conversation & {
  had_call: boolean; human_review: boolean;
  outcome_reason: ReviewReason | null; reason_by: string | null; reason_at: string | null; reason_note: string | null;
};
type Message = {
  id: string; direction: string; content: string; delivery_state: string | null;
  occurred_at: string;
};
type Note = {
  id: string; message_id: string | null; author_name: string; body: string; created_at: string;
};
type Diagnostic = {
  id: string; kind: string; status: string; error_code: string | null; occurred_at: string;
};

const listSize = 25;
const threadSize = 50;
const noteSize = 30;
const page = <T extends { id: string }>(rows: T[], size: number) => ({
  rows: rows.slice(0, size),
  next: rows.length > size ? rows[size - 1].id : undefined,
});

export async function listReviewConversations(search: string, status: string, outcome: ReviewOutcomeFilter, rating: ReviewRatingFilter, cursor?: ReviewListCursor) {
  const db = database();
  const rows = await db<Conversation[]>`
    SELECT c.id, c.contact_name, c.phone_suffix, c.channel, c.status,
      to_char(c.last_turn_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_turn_at,
      c.rating, c.rated_by, c.rated_at::text, c.purchased, c.outcome, c.outcome_detail
    FROM studyx_review.conversation_index c
    WHERE (${search} = '' OR strpos(lower(coalesce(c.contact_name, '')), lower(${search})) > 0
       OR c.phone_suffix = ${search})
      AND (${status} = '' OR c.status = ${status})
      AND (${outcome} = '' OR c.outcome = ${outcome})
      AND (${rating} = '' OR (${rating} = 'sin' AND c.rating IS NULL) OR c.rating = ${rating})
      AND (${cursor?.id ?? null}::uuid IS NULL OR (c.last_turn_at, c.id) <
        (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY c.last_turn_at DESC, c.id DESC
    LIMIT ${listSize + 1}
  `;
  const last = rows.length > listSize ? rows[listSize - 1] : undefined;
  return { rows: rows.slice(0, listSize), next: last && encodeReviewListCursor({ id: last.id, at: last.last_turn_at }) };
}

// Next unrated chat in list order (older than `after`), else the newest unrated one.
export async function nextUnratedConversation(
  after: { at: string; id: string }, search: string, status: string, outcome: ReviewOutcomeFilter,
) {
  const db = database();
  // Same search, status and outcome filters as the list.
  const [older] = await db<{ id: string }[]>`
    SELECT c.id FROM studyx_review.conversation_index c
    WHERE c.rating IS NULL AND (c.last_turn_at, c.id) < (${after.at}::timestamptz, ${after.id}::uuid)
      AND (${search} = '' OR strpos(lower(coalesce(c.contact_name, '')), lower(${search})) > 0
       OR c.phone_suffix = ${search})
      AND (${status} = '' OR c.status = ${status})
      AND (${outcome} = '' OR c.outcome = ${outcome})
    ORDER BY c.last_turn_at DESC, c.id DESC LIMIT 1
  `;
  if (older) return older.id;
  const [newest] = await db<{ id: string }[]>`
    SELECT c.id FROM studyx_review.conversation_index c
    WHERE c.rating IS NULL AND c.id <> ${after.id}::uuid
      AND (${search} = '' OR strpos(lower(coalesce(c.contact_name, '')), lower(${search})) > 0
       OR c.phone_suffix = ${search})
      AND (${status} = '' OR c.status = ${status})
      AND (${outcome} = '' OR c.outcome = ${outcome})
    ORDER BY c.last_turn_at DESC, c.id DESC LIMIT 1
  `;
  return newest?.id ?? null;
}

export async function listNotedMessageCounts(conversationId: string, messageIds: string[]) {
  if (!messageIds.length) return {} as Record<string, number>;
  const db = database();
  const rows = await db<{ message_id: string; count: number }[]>`
    SELECT message_id, count(*)::int AS count FROM studyx_review.notes
    WHERE conversation_id = ${conversationId}::uuid AND message_id = ANY(${messageIds}::uuid[])
    GROUP BY message_id
  `;
  return Object.fromEntries(rows.map(row => [row.message_id, row.count]));
}

export async function latestActivityMark() {
  const db = database();
  const [row] = await db<{ latest: string | null }[]>`SELECT latest::text FROM studyx_review.activity_mark`;
  return row?.latest ?? '';
}

export async function getReviewConversation(id: string) {
  const db = database();
  const [row] = await db<ConversationDetail[]>`
    SELECT id, contact_name, phone_suffix, channel, status, last_turn_at::text,
      rating, rated_by, rated_at::text, purchased,
      outcome, outcome_detail, had_call, human_review, outcome_reason, reason_by, reason_at::text, reason_note
    FROM studyx_review.conversation_index WHERE id = ${id}::uuid
  `;
  return row ?? null;
}

export async function listReviewMessages(id: string, cursor?: string, inclusive = false) {
  const db = database();
  const rows = await db<Message[]>`
    SELECT m.id, m.direction, m.content, m.delivery_state, m.occurred_at::text
    FROM studyx_review.messages m WHERE m.conversation_id = ${id}::uuid
      AND (${cursor ?? null}::uuid IS NULL OR (m.occurred_at, coalesce(m.conversation_seq, 0), m.part_index, m.id) < (
        SELECT anchor.occurred_at, coalesce(anchor.conversation_seq, 0), anchor.part_index, anchor.id
        FROM studyx_review.messages anchor
        WHERE anchor.id = ${cursor ?? null}::uuid AND anchor.conversation_id = m.conversation_id
      ) OR (${inclusive}::boolean AND m.id = ${cursor ?? null}::uuid))
    ORDER BY m.occurred_at DESC, coalesce(m.conversation_seq, 0) DESC, m.part_index DESC, m.id DESC
    LIMIT ${threadSize + 1}
  `;
  return page(rows, threadSize);
}

export async function listReviewNotes(id: string, cursor?: string) {
  const db = database();
  const rows = await db<Note[]>`
    SELECT n.id, n.message_id, n.author_name, n.body, n.created_at::text
    FROM studyx_review.notes n WHERE n.conversation_id = ${id}::uuid
      AND (${cursor ?? null}::uuid IS NULL OR (n.created_at, n.id) < (
        SELECT anchor.created_at, anchor.id FROM studyx_review.notes anchor
        WHERE anchor.id = ${cursor ?? null}::uuid AND anchor.conversation_id = n.conversation_id
      ))
    ORDER BY n.created_at DESC, n.id DESC
    LIMIT ${noteSize + 1}
  `;
  return page(rows, noteSize);
}

export async function listReviewDiagnostics(id: string, member: ReviewMember) {
  if (!mayReadDiagnostics(member)) return [];
  const db = database();
  return db<Diagnostic[]>`
    SELECT id, kind, status, error_code, occurred_at::text
    FROM studyx_review.diagnostics WHERE conversation_id = ${id}::uuid
    ORDER BY occurred_at DESC, id DESC LIMIT 30
  `;
}

export async function createReviewNote(note: ReviewNoteInput, author: ReviewMember) {
  const db = database();
  const [inserted] = await db<{ id: string }[]>`
    INSERT INTO studyx_review.notes (id, workspace_id, conversation_id, message_id, author_id, author_name, body)
    SELECT ${note.id}::uuid, c.workspace_id, c.id, ${note.messageId}::uuid, ${author.id}::uuid, ${author.name}, ${note.body}
    FROM studyx_review.conversations c
    WHERE c.id = ${note.conversationId}::uuid AND (${note.messageId}::uuid IS NULL OR EXISTS (
      SELECT 1 FROM studyx_review.messages m WHERE m.id = ${note.messageId}::uuid AND m.conversation_id = c.id
    ))
    ON CONFLICT (id) DO NOTHING RETURNING id
  `;
  if (inserted) return true;
  // A retry is successful only if this actor already saved the identical note.
  const [prior] = await db<{ id: string }[]>`
    SELECT id FROM studyx_review.notes WHERE id = ${note.id}::uuid AND author_id = ${author.id}::uuid
      AND conversation_id = ${note.conversationId}::uuid AND message_id IS NOT DISTINCT FROM ${note.messageId}::uuid
      AND body = ${note.body}
  `;
  return Boolean(prior);
}

export async function createReviewRating(input: ReviewRatingInput, author: ReviewMember) {
  if (!mayChangeRating(author)) return false;
  const db = database();
  const [inserted] = await db<{ id: string }[]>`
    INSERT INTO studyx_review.ratings (id, workspace_id, conversation_id, rating, author_id, author_name)
    SELECT ${input.id}::uuid, c.workspace_id, c.id, ${input.rating}, ${author.id}::uuid, ${author.name}
    FROM studyx_review.conversations c WHERE c.id = ${input.conversationId}::uuid
    ON CONFLICT (id) DO NOTHING RETURNING id
  `;
  if (inserted) return true;
  const [prior] = await db<{ id: string }[]>`
    SELECT id FROM studyx_review.ratings WHERE id = ${input.id}::uuid AND author_id = ${author.id}::uuid
      AND conversation_id = ${input.conversationId}::uuid AND rating = ${input.rating}
  `;
  return Boolean(prior);
}

export async function createReviewReason(input: ReviewReasonInput, author: ReviewMember) {
  const db = database();
  const [inserted] = await db<{ id: string }[]>`
    INSERT INTO studyx_review.outcome_reasons (id, workspace_id, conversation_id, reason, reason_note, author_id, author_name)
    SELECT ${input.id}::uuid, c.workspace_id, c.id, ${input.reason}, ${input.note}, ${author.id}::uuid, ${author.name}
    FROM studyx_review.conversations c WHERE c.id = ${input.conversationId}::uuid
    ON CONFLICT (id) DO NOTHING RETURNING id
  `;
  if (inserted) return true;
  const [prior] = await db<{ id: string }[]>`
    SELECT id FROM studyx_review.outcome_reasons WHERE id = ${input.id}::uuid AND author_id = ${author.id}::uuid
      AND conversation_id = ${input.conversationId}::uuid AND reason = ${input.reason}
      AND reason_note IS NOT DISTINCT FROM ${input.note}
  `;
  return Boolean(prior);
}
