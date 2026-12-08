import { prepareTransientWhatsAppMediaRecovery } from './whatsapp-transient-media-recovery';
import { loadWhatsAppPilotScope, matchesWhatsAppChannel } from '../domain/whatsapp-pilot-policy';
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
  private selector(scope: WhatsAppScope) {
    const policy = loadWhatsAppPilotScope();
    if (!policy || !matchesWhatsAppChannel(policy, scope) || !policy.allowedEffects.includes('turn')) return null;
    return policy;
  }
  async nextDueInMs(): Promise<number | null> {
    const scope = await this.resolveScope();
    const selector = this.selector(scope);
    if (selector && 'mode' in selector) {
      const [row] = await this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_public_inbox_next_due_ms(
        ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}) AS due_ms`;
      return row?.due_ms == null ? null : Number(row.due_ms);
    }
    const [row] = await this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_pilot_inbox_next_due_ms(
      ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, ${selector?.participantPhoneE164.slice(1) ?? null}) AS due_ms`;
    return row?.due_ms == null ? null : Number(row.due_ms);
  }
  async claim(workerId: string, leaseMs: number): Promise<WhatsAppInboxJob | null> {
    const scope = await this.resolveScope();
    await prepareTransientWhatsAppMediaRecovery(this.db,scope);
    const selector = this.selector(scope);
    type Claim = { capture_id: string; workspace_id: string; waba_id: string;
      phone_number_id: string; revision: number; kind: 'message' | 'status'; token: string; attempts: number; decision_id: string | null };
    const [row] = selector && 'mode' in selector
        ? await this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_public_inbox_claim(${workerId}, ${leaseMs}::integer,
          ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`
        : await this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_pilot_inbox_claim(${workerId}, ${leaseMs}::integer,
        ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${selector?.participantPhoneE164.slice(1) ?? null})`;
    return row ? { captureId: row.capture_id, scope: { workspaceId: row.workspace_id, wabaId: row.waba_id,
      phoneNumberId: row.phone_number_id }, expectedRevision: Number(row.revision), kind: row.kind,
      token: row.token, attempts: row.attempts, decisionId: row.decision_id } : null;
  }
  async finish(job: WhatsAppInboxJob) { return this.settle(job, true); }
  async retry(job: WhatsAppInboxJob, retryAfterMs?: number, held = false) { return this.settle(job, false, retryAfterMs, held); }
  private async settle(job: WhatsAppInboxJob, success: boolean, retryAfterMs = 0, held = false) {
    const [row] = await this.db<Array<{ changed: boolean }>>`SELECT studyx_private.whatsapp_inbox_settle_result(
      ${job.captureId}::uuid, ${job.token}::uuid, ${success}, ${retryAfterMs}::integer, ${held},
      ${job.decisionId}::uuid, ${job.resultReason ?? null}, ${job.resultKind ?? null}) AS changed`;
    return row.changed;
  }
}
