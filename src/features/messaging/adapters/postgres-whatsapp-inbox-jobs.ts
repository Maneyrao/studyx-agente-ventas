import { loadWhatsAppPilotScope, isWhatsAppPilotAllowed } from '../domain/whatsapp-pilot-policy';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppInboxJob, WhatsAppInboxJobs } from '../ports/whatsapp-inbox-jobs';
export class PostgresWhatsAppInboxJobs implements WhatsAppInboxJobs {
  constructor(private readonly db: DbClient = sql, private readonly scope?: WhatsAppScope) {}
  private resolvedScope?: WhatsAppScope;
  private async resolveScope(): Promise<WhatsAppScope> {
    if (this.scope) return this.scope;
    if (this.resolvedScope) return this.resolvedScope;
    const { workspaceSlug } = loadBusinessWorkspaceConfig();
    const wabaId = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim();
    const phoneNumberId = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim();
    if (!wabaId || !phoneNumberId) throw new Error('DIRECT_ACCOUNT_UNCONFIGURED');
    const [workspace] = await this.db<Array<{ id: string }>>`SELECT id FROM public.workspaces WHERE slug=${workspaceSlug} AND status='active'`;
    if (!workspace) throw new Error('DIRECT_WORKSPACE_UNAVAILABLE');
    this.resolvedScope = { workspaceId: workspace.id, wabaId, phoneNumberId };
    return this.resolvedScope;
  }
  private participant(scope: WhatsAppScope): string | null {
    const pilot = loadWhatsAppPilotScope();
    return pilot && isWhatsAppPilotAllowed(scope,pilot.participantPhoneE164,pilot.participantPhoneE164,'turn')
      ? pilot.participantPhoneE164.slice(1) : null;
  }
  async nextDueInMs(): Promise<number | null> {
    const scope = await this.resolveScope();
    const [row] = await this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_pilot_inbox_next_due_ms(
      ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, ${this.participant(scope)}) AS due_ms`;
    return row?.due_ms == null ? null : Number(row.due_ms);
  }
  async claim(workerId: string, leaseMs: number): Promise<WhatsAppInboxJob | null> {
    const scope = await this.resolveScope();
    const [row] = await this.db<Array<{ capture_id: string; workspace_id: string; waba_id: string;
      phone_number_id: string; revision: number; kind: 'message' | 'status'; token: string; attempts: number; decision_id: string | null }>>`
      SELECT * FROM studyx_private.whatsapp_pilot_inbox_claim(${workerId}, ${leaseMs}::integer,
        ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${this.participant(scope)})`;
    return row ? { captureId: row.capture_id, scope: { workspaceId: row.workspace_id, wabaId: row.waba_id,
      phoneNumberId: row.phone_number_id }, expectedRevision: Number(row.revision), kind: row.kind,
      token: row.token, attempts: row.attempts, decisionId: row.decision_id } : null;
  }
  async finish(job: WhatsAppInboxJob) { return this.settle(job, true); }
  async retry(job: WhatsAppInboxJob, retryAfterMs?: number, held = false) { return this.settle(job, false, retryAfterMs, held); }
  private async settle(job: WhatsAppInboxJob, success: boolean, retryAfterMs = 0, held = false) {
    const [row] = await this.db<Array<{ changed: boolean }>>`SELECT studyx_private.whatsapp_inbox_settle(
      ${job.captureId}::uuid, ${job.token}::uuid, ${success}, ${retryAfterMs}::integer, ${held}) AS changed`;
    return row.changed;
  }
}
