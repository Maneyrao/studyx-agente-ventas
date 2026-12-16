import { pilotDeployment } from '../domain/pilot-7602';
import { prepareTransientWhatsAppMediaRecovery } from './whatsapp-transient-media-recovery';
import { loadWhatsAppPilotScope, matchesWhatsAppChannel } from '../domain/whatsapp-pilot-policy';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { systemLaneEnabled } from '../domain/whatsapp-system-lane';
import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppInboxJob, WhatsAppInboxJobs, WhatsAppSystemJob, WhatsAppSystemLane, WhatsAppSystemSettlement } from '../ports/whatsapp-inbox-jobs';
export class PostgresWhatsAppInboxJobs implements WhatsAppInboxJobs, WhatsAppSystemLane {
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
    // The extra argument exists only after the migration; it is sent only when the system lane is on.
    const system = !pilotDeployment() && systemLaneEnabled();
    if (selector && 'mode' in selector) {
      const [row] = await (system ? this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_public_inbox_next_due_ms(
        ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, true::boolean) AS due_ms`
        : this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_public_inbox_next_due_ms(
        ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}) AS due_ms`);
      return row?.due_ms == null ? null : Number(row.due_ms);
    }
    const participant = selector && !('mode' in selector) ? selector.participantPhoneE164.slice(1) : null;
    const [row] = await (system ? this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_pilot_inbox_next_due_ms(
      ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, ${participant}, true::boolean) AS due_ms`
      : this.db<Array<{ due_ms: number | null }>>`SELECT studyx_private.whatsapp_pilot_inbox_next_due_ms(
      ${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, ${participant}) AS due_ms`);
    return row?.due_ms == null ? null : Number(row.due_ms);
  }
  async claim(workerId: string, leaseMs: number): Promise<WhatsAppInboxJob | null> {
    return await this.claimLane(workerId, leaseMs, false) as WhatsAppInboxJob | null;
  }
  async claimWork(workerId: string, leaseMs: number, systemLeaseMs = 45_000): Promise<WhatsAppInboxJob | WhatsAppSystemJob | null> {
    return this.claimLane(workerId, leaseMs, systemLaneEnabled(), systemLeaseMs);
  }
  private async claimLane(workerId: string, leaseMs: number, includeSystem: boolean, systemLeaseMs = 45_000): Promise<WhatsAppInboxJob | WhatsAppSystemJob | null> {
    const scope = await this.resolveScope();
    await prepareTransientWhatsAppMediaRecovery(this.db,scope);
    const selector = this.selector(scope);
    type Claim = { capture_id: string; workspace_id: string; waba_id: string;
      phone_number_id: string; revision: number; kind: 'message' | 'status'; token: string; attempts: number; decision_id: string | null;
      job_type: 'turn' | 'system'; system_job: SystemJobRow | null };
    const participant = selector && !('mode' in selector) ? selector.participantPhoneE164.slice(1) : null;
    // Without the system lane the pre-system signatures are called, so the code also runs before the migration is applied.
    const [row] = selector && 'mode' in selector
        ? await (includeSystem ? this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_public_inbox_claim(${workerId}, ${leaseMs}::integer,
          ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},true::boolean,${systemLeaseMs}::integer)`
          : this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_public_inbox_claim(${workerId}, ${leaseMs}::integer,
          ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId})`)
        : await (includeSystem ? this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_pilot_inbox_claim(${workerId}, ${leaseMs}::integer,
          ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${participant},true::boolean,${systemLeaseMs}::integer)`
          : this.db<Claim[]>`SELECT * FROM studyx_private.whatsapp_pilot_inbox_claim(${workerId}, ${leaseMs}::integer,
          ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${participant})`);
    if (row?.job_type === 'system' && row.system_job) return toSystemJob(row.system_job, row, this.db);
    return row ? { captureId: row.capture_id, scope: { workspaceId: row.workspace_id, wabaId: row.waba_id,
      phoneNumberId: row.phone_number_id }, expectedRevision: Number(row.revision), kind: row.kind,
      token: row.token, attempts: row.attempts, decisionId: row.decision_id } : null;
  }
  async settleSystem(job: WhatsAppSystemJob, settlement: WhatsAppSystemSettlement) {
    const [row] = await this.db<Array<{ changed: boolean }>>`SELECT studyx_private.whatsapp_system_settle(
      ${job.systemJobId}::uuid, ${job.token}::uuid, ${settlement.state}, ${settlement.reason}, ${settlement.classification},
      ${settlement.retryAt ?? null}::timestamptz) AS changed`;
    return row.changed;
  }
  async markSettlerPending(job: WhatsAppSystemJob, pending: boolean) {
    await this.db`SELECT studyx_private.whatsapp_system_settler_pending(${job.systemJobId}::uuid, ${pending}::boolean)`;
  }
  async settlerPendingJobs(limit: number) {
    if (!systemLaneEnabled()) return [];
    const scope = await this.resolveScope();
    const rows = await this.db<Array<{ row: SystemJobRow & { state: 'completed' | 'dead'; last_reason_code: string | null;
      settlement_kind: WhatsAppSystemSettlement['classification'] } }>>`
      SELECT studyx_private.whatsapp_system_settler_sweep(${scope.workspaceId}::uuid, ${scope.wabaId}, ${scope.phoneNumberId}, ${limit}::integer) AS row`;
    return rows.map(({ row }) => ({
      job: toSystemJob(row, { workspace_id: scope.workspaceId, waba_id: scope.wabaId, phone_number_id: scope.phoneNumberId, revision: 0, token: '',
        attempts: 0 }, this.db),
      settlement: { state: row.state, reason: row.last_reason_code ?? 'SYSTEM_JOB_SETTLED', classification: row.settlement_kind } }));
  }
  async finish(job: WhatsAppInboxJob) { return this.settle(job, true); }
  async retry(job: WhatsAppInboxJob, retryAfterMs?: number, held = false) { return this.settle(job, false, retryAfterMs, held); }
  private async settle(job: WhatsAppInboxJob, success: boolean, retryAfterMs = 0, held = false) {
    const [row] = await this.db<Array<{ changed: boolean }>>`SELECT studyx_private.whatsapp_inbox_settle_result_v2(
      ${job.captureId}::uuid, ${job.token}::uuid, ${success}, ${retryAfterMs}::integer, ${held},
      ${job.decisionId}::uuid, ${job.resultReason ?? null}, ${job.resultKind ?? null}) AS changed`;
    return row.changed;
  }
}

type SystemJobRow = { id: string; chat_key: string; contact_id: string; kind: WhatsAppSystemJob['kind']; ledger_id: string; idempotency_key: string;
  payload: unknown; expected_route: WhatsAppSystemJob['expectedRoute']; composed_after: string; quiet_policy: 'contact_hours' | 'none';
  window_expires_at: string | null; not_after: string | null; failure_count: number };
function toSystemJob(job: SystemJobRow, claim: { workspace_id: string; waba_id: string; phone_number_id: string; revision: number | string;
  token: string; attempts: number }, db: DbClient): WhatsAppSystemJob {
  return { systemJobId: job.id, scope: { workspaceId: claim.workspace_id, wabaId: claim.waba_id, phoneNumberId: claim.phone_number_id },
    kind: job.kind, token: claim.token, attempts: claim.attempts, expectedRevision: Number(claim.revision), chatKey: job.chat_key,
    contactId: job.contact_id, ledgerId: job.ledger_id, idempotencyKey: job.idempotency_key, payload: job.payload,
    expectedRoute: job.expected_route, composedAfter: new Date(job.composed_after), quietPolicy: job.quiet_policy,
    windowExpiresAt: job.window_expires_at ? new Date(job.window_expires_at) : null,
    notAfter: job.not_after ? new Date(job.not_after) : null, failureCount: job.failure_count,
    leaseOwned: async () => (await db<Array<{ owned: boolean }>>`SELECT studyx_private.whatsapp_system_lease_owned(
      ${job.id}::uuid, ${claim.token}::uuid, ${claim.workspace_id}::uuid, ${claim.waba_id}, ${claim.phone_number_id}) AS owned`)[0]?.owned === true };
}
