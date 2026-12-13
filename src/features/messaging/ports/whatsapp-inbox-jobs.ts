import type { WhatsAppScope } from './whatsapp-route';

export type WhatsAppInboxJob = {
  deadlineAt?: number;
  captureId: string; scope: WhatsAppScope; expectedRevision: number;
  kind: 'message' | 'status'; token: string; attempts: number; decisionId: string | null;
  resultReason?: string;
  resultKind?: 'completed' | 'waiting' | 'superseded' | 'quarantined' | 'held' | 'failed_transient' | 'failed_final';
};
export const WHATSAPP_SYSTEM_JOB_KINDS = ['chat_followup', 'course_bonus', 'silence_offer', 'post_call', 'appointment_reminder', 'post_sale'] as const;
export type WhatsAppSystemJobKind = typeof WHATSAPP_SYSTEM_JOB_KINDS[number];
/** A system-initiated send claimed from the same per-chat lane as the turns. Distinguished by `systemJobId`. */
export type WhatsAppSystemJob = {
  systemJobId: string; scope: WhatsAppScope; kind: WhatsAppSystemJobKind; token: string; attempts: number;
  /** Current route revision at claim time (not the revision the writer expected). */
  expectedRevision: number; deadlineAt?: number;
  chatKey: string; contactId: string; ledgerId: string; idempotencyKey: string; payload: unknown;
  expectedRoute: { owner?: string; revision?: number } | null; composedAfter: Date; quietPolicy: 'contact_hours' | 'none';
  windowExpiresAt: Date | null; notAfter: Date | null; failureCount: number;
  /**
   * True while this worker still holds the job's lease. Handlers pass it to their sender as `leaseGuard` so a handler
   * that outlived its lease never reaches the provider. Absent only for jobs built outside the adapter (unit tests).
   */
  leaseOwned?: () => Promise<boolean>;
};
export type WhatsAppSystemSettlement = {
  state: 'pending' | 'completed' | 'dead' | 'held'; reason: string;
  classification: 'completed' | 'waiting' | 'superseded' | 'expired' | 'held' | 'failed_transient' | 'failed_final';
  /** Only for state 'pending'. */
  retryAt?: Date;
};
export const isWhatsAppSystemJob = (job: WhatsAppInboxJob | WhatsAppSystemJob): job is WhatsAppSystemJob => 'systemJobId' in job;
/** Implemented by stores that also serve system jobs; `claim` stays turn/status-only for existing callers. */
export interface WhatsAppSystemLane {
  /** `systemLeaseMs` is the (short) lease of a system job; turns keep `leaseMs`. */
  claimWork(workerId: string, leaseMs: number, systemLeaseMs?: number): Promise<WhatsAppInboxJob | WhatsAppSystemJob | null>;
  settleSystem(job: WhatsAppSystemJob, settlement: WhatsAppSystemSettlement): Promise<boolean>;
  /** Flags (or clears) a terminal job whose writer settler could not finish, so a later drain re-runs it. */
  markSettlerPending?(job: WhatsAppSystemJob, pending: boolean): Promise<void>;
  /** Claims (clears the flag of) terminal jobs flagged by markSettlerPending, oldest first, with the settlement they were stored with. */
  settlerPendingJobs?(limit: number): Promise<Array<{ job: WhatsAppSystemJob; settlement: WhatsAppSystemSettlement }>>;
}
export interface WhatsAppInboxJobs {
  claim(workerId: string, leaseMs: number): Promise<WhatsAppInboxJob | null>;
  finish(job: WhatsAppInboxJob): Promise<boolean>;
  retry(job: WhatsAppInboxJob, retryAfterMs?: number, held?: boolean): Promise<boolean>;
  /** Milliseconds until the earliest pending job in scope is claimable; 0 if due now; null if none pending. */
  nextDueInMs(): Promise<number | null>;
}
/** Implementations resume an existing confirmed decision instead of generating another one. */
export type WhatsAppInboxProcessResult = { outcome: 'done' | 'waiting' | 'held'; retryAfterMs?: number; decisionId?: string;
  reason?: string; classification?: WhatsAppInboxJob['resultKind'] };
export interface WhatsAppSystemProcessors { processSystem(job: WhatsAppSystemJob): Promise<WhatsAppSystemSettlement>; }
export interface WhatsAppInboxProcessors {
  processCapture(job: WhatsAppInboxJob): Promise<WhatsAppInboxProcessResult>;
  processStatus(job: WhatsAppInboxJob): Promise<WhatsAppInboxProcessResult>;
}
