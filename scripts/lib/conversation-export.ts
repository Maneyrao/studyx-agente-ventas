/**
 * Read-only export of real conversations to an pseudonymized local-only replay fixture (privacy review still required).
 *
 * Nothing here reads DATABASE_URL or .env files: the caller passes a client built from
 * EXPORT_DATABASE_URL. The export runs inside `BEGIN READ ONLY`, with a statement timeout,
 * and aborts before any SELECT if the server does not confirm `transaction_read_only = on`.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';

export const EXPORT_WINDOW_DEFAULT = { from: '2026-12-11', to: '2026-12-13', timeZone: 'America/New_York' } as const;

/** Official numbers and mailboxes stay readable: the scorer must see "4372" and the official channels. */
const OFFICIAL_PHONE_TAILS = ['7869164378', '7867076819', '8662177282', '7869164372'] as const;
const OFFICIAL_EMAIL_DOMAINS = ['studyxacademia.com'] as const;

const PHONE_PATTERN = /\+?\d[\d\s().-]{6,}\d/gu;
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;

export function maskText(text: string, names: readonly string[] = []): string {
  // Access deliveries and authentication material are excluded as complete messages,
  // so password punctuation or an unexpected credential format cannot leak a suffix.
  if (/\b(?:contrase[nñ]a|password|credenciales|clave|bearer|api[_ -]?key|secret|token)\b|\b(?:sk_(?:live|test)_|whsec_)[A-Za-z0-9_]+/iu.test(text)) return '[CREDENTIAL_CONTENT_REDACTED]';
  for (const name of [...names].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    text = text.replace(new RegExp(`(?<![\\p{L}])${escaped}(?![\\p{L}])`, 'giu'), '[PERSON]');
  }
  const withoutEmails = text.replace(EMAIL_PATTERN, (email) => {
    const domain = email.split('@')[1]?.toLowerCase() ?? '';
    return OFFICIAL_EMAIL_DOMAINS.some((official) => domain === official || domain.endsWith(`.${official}`))
      ? email : '[EMAIL]';
  });
  return withoutEmails.replace(PHONE_PATTERN, (candidate) => {
    const digits = candidate.replace(/\D/gu, '');
    if (digits.length < 8) return candidate;
    return OFFICIAL_PHONE_TAILS.some((tail) => digits.endsWith(tail)) ? candidate : '[TEL]';
  });
}

export interface ExportedMessage {
  direction: 'inbound' | 'outbound';
  text: string;
  created_at: string;
  message_type: string;
}

export interface ExportedConversation {
  id: string;
  /** Legacy synthetic fixtures only; real exports never contain phone suffixes. */
  telefono_final?: string;
  support_issue_open?: boolean;
  day: string;
  messages: ExportedMessage[];
}

export interface ExportFixture {
  source?: 'synthetic' | 'real_export';
  privacy_review?: 'required' | 'synthetic';
  generated_at: string;
  window: { from: string; to: string; time_zone: string };
  conversations: ExportedConversation[];
}

export class ExportAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportAbortError';
  }
}

type Row = {
  conversation_id: string; phone: string; name: string | null; profile_first: string | null; profile_last: string | null; direction: string; content: string;
  created_at: Date | string; message_type: string; day: string;
};

export interface ExportOptions {
  excludePhoneSuffixes: readonly string[];
  from?: string;
  to?: string;
  timeZone?: string;
  /** Test seam: the clock of "now" for generated_at. */
  now?: () => Date;
}

/** Runs the whole export inside one read-only transaction. */
export async function exportConversationsReadOnly(
  sql: postgres.Sql,
  options: ExportOptions,
): Promise<ExportFixture> {
  const from = options.from ?? EXPORT_WINDOW_DEFAULT.from;
  const to = options.to ?? EXPORT_WINDOW_DEFAULT.to;
  const timeZone = options.timeZone ?? EXPORT_WINDOW_DEFAULT.timeZone;
  for (const suffix of options.excludePhoneSuffixes) {
    if (!/^\d{3,15}$/u.test(suffix)) throw new ExportAbortError('EXPORT_BAD_EXCLUDE_SUFFIX');
  }
  const excludes = options.excludePhoneSuffixes.map((suffix) => `%${suffix}`);

  const rows = await sql.begin('read only', async (tx) => {
    await tx`SET LOCAL statement_timeout = '20s'`;
    const [state] = await tx<{ transaction_read_only: string }[]>`SHOW transaction_read_only`;
    if (state?.transaction_read_only !== 'on') {
      throw new ExportAbortError('EXPORT_NOT_READ_ONLY: la transaccion no es de solo lectura; se aborta antes de leer');
    }
    // Window is [from 00:00, to + 1 day 00:00) in the given zone.
    return tx<Row[]>`
      WITH win AS (
        SELECT (${from}::date)::timestamp AT TIME ZONE ${timeZone} AS lo,
               ((${to}::date) + 1)::timestamp AT TIME ZONE ${timeZone} AS hi
      ), convs AS (
        SELECT DISTINCT c.id
        FROM conversations c
        JOIN channel_threads t ON t.id = c.channel_thread_id AND t.provider = 'whatsapp_cloud'
        JOIN contacts ct ON ct.id = c.contact_id
        JOIN messages m ON m.conversation_id = c.id
        CROSS JOIN win
        WHERE m.created_at >= win.lo AND m.created_at < win.hi
          AND NOT (ct.phone LIKE ANY (${excludes}::text[]))
      )
      SELECT c.id::text AS conversation_id, ct.phone, ct.name,
             ct.contact_profile_v1 #>> '{fields,nombre,value}' AS profile_first,
             ct.contact_profile_v1 #>> '{fields,apellido,value}' AS profile_last, m.direction, m.content, m.created_at,
             COALESCE(m.metadata ->> 'message_type', 'text') AS message_type,
             to_char(m.created_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day
      FROM convs
      JOIN conversations c ON c.id = convs.id
      JOIN contacts ct ON ct.id = c.contact_id
      JOIN messages m ON m.conversation_id = c.id
      CROSS JOIN win
      WHERE m.created_at < win.hi
      ORDER BY c.id, m.created_at, m.id`;
  });

  const byConversation = new Map<string, ExportedConversation>();
  for (const row of rows) {
    let conversation = byConversation.get(row.conversation_id);
    if (!conversation) {
      conversation = {
        id: `conversation-${randomUUID()}`,
        support_issue_open: ['9439', '4597'].some(tail => row.phone.endsWith(tail)),
        day: row.day,
        messages: [],
      };
      byConversation.set(row.conversation_id, conversation);
    }
    conversation.messages.push({
      direction: row.direction === 'outbound' ? 'outbound' : 'inbound',
      text: maskText(row.content, [row.name, row.profile_first, row.profile_last]
        .flatMap(name => name ? [name, ...name.split(/\s+/u).filter(part => part.length >= 3)] : [])),
      created_at: new Date(row.created_at).toISOString(),
      message_type: row.message_type,
    });
  }
  return {
    source: 'real_export', privacy_review: 'required',
    generated_at: (options.now?.() ?? new Date()).toISOString(),
    window: { from, to, time_zone: timeZone },
    conversations: [...byConversation.values()],
  };
}
