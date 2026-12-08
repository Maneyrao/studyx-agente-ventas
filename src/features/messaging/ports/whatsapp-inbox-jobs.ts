import type { WhatsAppScope } from './whatsapp-route';

export type WhatsAppInboxJob = {
  deadlineAt?: number;
  captureId: string; scope: WhatsAppScope; expectedRevision: number;
  kind: 'message' | 'status'; token: string; attempts: number; decisionId: string | null;
  resultReason?: string;
  resultKind?: 'completed' | 'waiting' | 'superseded' | 'quarantined' | 'held' | 'failed_transient' | 'failed_final';
};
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
export interface WhatsAppInboxProcessors {
  processCapture(job: WhatsAppInboxJob): Promise<WhatsAppInboxProcessResult>;
  processStatus(job: WhatsAppInboxJob): Promise<WhatsAppInboxProcessResult>;
}
