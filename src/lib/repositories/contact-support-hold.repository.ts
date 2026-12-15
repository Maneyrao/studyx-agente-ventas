import type { DbClient } from '@/lib/db/types';
import type { SupportIssueKindV1 } from '@/shared/conversation/support-hold';

export interface OpenSupportHoldV1 {
  readonly id: string;
  readonly kind: SupportIssueKindV1;
  readonly opened_at: string;
}

/** The open hold of a contact, or null. One open hold per contact, across conversations. */
export async function loadOpenSupportHoldV1(db: DbClient, contactId: string): Promise<OpenSupportHoldV1 | null> {
  const [row] = await db<Array<{ id: string; kind: SupportIssueKindV1; opened_at: Date }>>`
    SELECT id, kind, opened_at FROM contact_support_holds WHERE contact_id=${contactId}::uuid AND status='open'`;
  return row ? { id: row.id, kind: row.kind, opened_at: row.opened_at.toISOString() } : null;
}

/** Deterministic student: a payment verified by the signed provider webhook. A message or a model never makes one. */
export async function contactIsVerifiedStudentV1(db: DbClient, input: {
  readonly workspace_id: string; readonly contact_id: string;
}): Promise<boolean> {
  const [row] = await db<Array<{ student: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM payments WHERE workspace_id=${input.workspace_id}::uuid
      AND contact_id=${input.contact_id}::uuid AND ((status='paid' AND paid_at IS NOT NULL) OR EXISTS (
        SELECT 1 FROM central_enrollments e WHERE e.payment_id=payments.id
          AND e.enrollment_status IN ('active','already_enrolled')))) AS student`;
  return row?.student === true;
}

/** Shared contact lock: acquire before sale/offer/session locks, inside the caller's transaction. */
export async function lockSupportContactV1(db: DbClient, contactId: string): Promise<void> {
  await db`SELECT id FROM contacts WHERE id=${contactId}::uuid FOR UPDATE`;
}

/** Idempotent: a second open for the same contact keeps the first row (and its age). */
export async function openSupportHoldV1(db: DbClient, input: {
  readonly workspace_id: string; readonly contact_id: string; readonly conversation_id: string;
  readonly turn_id: string; readonly kind: SupportIssueKindV1;
  readonly source_message_id: string; readonly source_quote: string;
}): Promise<boolean> {
  const begin = (db as DbClient & { begin?: <T>(work: (tx: DbClient) => Promise<T>) => Promise<T> }).begin;
  if (typeof begin === 'function') return await begin.call(db, tx => openSupportHoldV1(tx, input)) as boolean;
  await lockSupportContactV1(db, input.contact_id);
  const rows = await db<Array<{ id: string }>>`
    INSERT INTO contact_support_holds (workspace_id, contact_id, conversation_id, kind, opened_turn_id, source_message_id, source_quote)
    VALUES (${input.workspace_id}::uuid, ${input.contact_id}::uuid, ${input.conversation_id}::uuid, ${input.kind},
      ${input.turn_id}::uuid, ${input.source_message_id}::uuid, ${input.source_quote})
    ON CONFLICT (contact_id) WHERE status='open' DO NOTHING
    RETURNING id`;
  return rows.length === 1;
}

/** Closes the open hold. `resolved_by` is the customer (with the quoted message) or an operator. */
export async function resolveSupportHoldV1(db: DbClient, input: {
  readonly contact_id: string; readonly resolved_by: 'customer' | 'operator';
  readonly turn_id?: string; readonly source_message_id?: string; readonly quote?: string;
  readonly operator_id?: string; readonly operator_reason?: string;
}): Promise<boolean> {
  if (input.resolved_by === 'customer' && (!input.turn_id || !input.source_message_id || !input.quote)) return false;
  if (input.resolved_by === 'operator' && (!input.operator_id?.trim() || !input.operator_reason?.trim())) return false;
  const rows = await db<Array<{ id: string }>>`
    UPDATE contact_support_holds SET status='resolved', resolved_at=clock_timestamp(), resolved_by=${input.resolved_by},
      resolved_turn_id=${input.turn_id ?? null}::uuid, resolved_quote=${input.quote ?? null},
      resolved_source_message_id=${input.source_message_id ?? null}::uuid,
      resolved_operator_id=${input.operator_id ?? null}, resolved_operator_reason=${input.operator_reason ?? null}
    WHERE contact_id=${input.contact_id}::uuid AND status='open'
      AND (${input.resolved_by}='operator' OR EXISTS (SELECT 1 FROM messages m
        WHERE m.id=${input.source_message_id ?? null}::uuid AND m.contact_id=contact_support_holds.contact_id
          AND m.direction='inbound' AND m.created_at>contact_support_holds.opened_at
          AND strpos(m.content,${input.quote ?? ''})>0)) RETURNING id`;
  return rows.length === 1;
}
