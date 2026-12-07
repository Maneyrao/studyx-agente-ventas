import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppScope } from '../ports/whatsapp-route';
export type ScopedWhatsAppIdentity = { contactId: string; canonicalThreadId: string; senderId: string; replyWindowExpiresAt: string | null };
/** Capture IDs must originate in the signature-verified webhook inbox. Never accepts a profile phone. */
export class PostgresWhatsAppScopedIdentity {
  constructor(private readonly db: DbClient = sql) {}
  async resolveIncoming(scope: WhatsAppScope, captureId: string): Promise<ScopedWhatsAppIdentity | null> {
    const [row] = await this.db<{ contact_id: string; canonical_thread_id: string; sender_id: string; reply_window_expires_at: Date | string | null }[]>`
      SELECT * FROM studyx_private.whatsapp_identity_resolve_incoming(${scope.workspaceId}::uuid,
        ${scope.wabaId},${scope.phoneNumberId},${captureId}::uuid)`;
    return row ? { contactId: row.contact_id, canonicalThreadId: row.canonical_thread_id,
      senderId: row.sender_id, replyWindowExpiresAt: row.reply_window_expires_at ? new Date(row.reply_window_expires_at).toISOString() : null } : null;
  }
  async bindVerifiedLegacy(scope: WhatsAppScope, integrationId: string, canonicalThreadId: string, senderId: string): Promise<boolean> {
    const [row] = await this.db<{ bound: boolean }[]>`SELECT studyx_private.whatsapp_identity_bind_legacy(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${integrationId},${canonicalThreadId}::uuid,${senderId}) AS bound`;
    return row.bound;
  }
}
