import type { CallEndReason, CallResult } from '@/lib/contracts/call-event';
import type { CallStatus } from '../domain/call-state';
import type { PostCallFollowupBriefV1 } from '../domain/post-call-followup';
import type { PostCallNarrativeContext } from './post-call-followup-composer';

/**
 * Port for the post-call followup sweep (spec 007). Narrow on purpose, same
 * spirit as the orchestration reconciliation port: this is the only process
 * that initiates a channel message nobody asked for, so the surface it can
 * touch is exactly what closing that loop requires.
 */

export interface TerminalCallForFollowup {
  readonly call_id: string;
  readonly contact_id: string;
  readonly conversation_id: string;
  /** NULL is retained for ambiguous/orphan legacy calls; only DNC may act on it. */
  readonly workspace_id: string | null;
  readonly channel: 'telegram' | 'whatsapp';
  readonly provider: 'telegram_sandbox' | 'retell';
  readonly status: CallStatus;
  readonly result: CallResult | null;
  readonly reported_result?: CallResult | null;
  readonly followup_schedule_version?: string;
  readonly analysis_status: 'pending' | 'completed' | 'failed';
  readonly prompt_version: string;
  readonly disconnection_reason: CallEndReason | null;
  readonly provider_disconnection_reason: string | null;
  readonly do_not_contact?: boolean;
  /** An in-call opt-out claim the final analysis has not settled yet (`expired`: past the recovery window). */
  readonly do_not_contact_unresolved?: 'pending' | 'expired' | null;
}

export interface PostCallFollowupStore {
  loadNarrativeContext(call: TerminalCallForFollowup): Promise<PostCallNarrativeContext>;

  /** Prefer the committed outbound, then a previously authored draft. Never regenerate on send/marker crashes. */
  readFollowupNarrative(call: TerminalCallForFollowup): Promise<string | null>;

  /** First valid draft wins under the call lock; concurrent composers reuse that exact text. */
  commitFollowupNarrative(call: TerminalCallForFollowup, text: string, selectedCourse?: PostCallNarrativeContext['selected_course'], paymentVerified?: boolean): Promise<string>;

  /** Receipt-only reconciliation under the call lock; never composes, sends or restores consent. */
  reconcileAcceptedFollowup?(call: TerminalCallForFollowup, traceId: string): Promise<'accepted' | 'revoked' | 'not_accepted'>;

  /** Provider acceptance permits marker recovery without another physical send. */
  hasAcceptedFollowup?(call: TerminalCallForFollowup): Promise<boolean>;

  /** Appointment receipt fingerprint persisted with the winning draft. */
  readFollowupNarrativeSchedule?(call: TerminalCallForFollowup): Promise<string | null>;

  /** Financial snapshot of the committed draft; null for legacy drafts. */
  readFollowupNarrativePayment?(call: TerminalCallForFollowup): Promise<boolean | null>;

  /** Availability evidence committed with the first authored draft, retained for recovery. */
  readFollowupNarrativeCourse?(call: TerminalCallForFollowup): Promise<PostCallNarrativeContext['selected_course']>;

  /**
   * Converge provider-accepted calls that never emitted a start/lifecycle
   * event. Optional so narrow test doubles written before this recovery keep
   * their existing surface; the production PostgreSQL adapter implements it.
   */
  expireStaleAcceptedCalls?(input: {
    readonly timeout_seconds: number;
    /** Restricts the convergence to one contact (the private pilot shares its database with other lines). */
    readonly contact_id?: string;
  }): Promise<number>;

  /** Diagnostic for a scoped empty candidate query; never returns customer data. */
  explainFollowupExclusion?(callId: string, graceSeconds: number): Promise<string>;

  /**
   * Terminal call_sessions rows with no matching system_call_result
   * channel_event yet. `grace_seconds` gives a pending `analyzed` event room
   * to arrive before the sweep resolves the call as analysis-unavailable.
   */
  listPendingFollowups(input: {
    readonly limit: number;
    readonly grace_seconds: number;
    readonly call_id?: string;
  }): Promise<TerminalCallForFollowup[]>;

  /**
   * Re-read the durable call/consent state after listing and before any
   * provider send.  A DNC found here is revoked and completed atomically by
   * the adapter, so a late analysis cannot race a stale list snapshot into an
   * outbound branch. A visible later reply makes an unsent follow-up stale;
   * already accepted post-call delivery remains recoverable by idempotency key.
   */
  revalidateFollowup?(input: {
    readonly call_id: string;
    readonly trace_id: string;
    readonly expected_channel?: 'telegram' | 'whatsapp';
    readonly expected_workspace_id?: string;
    readonly expected_followup_schedule_version?: string;
  }): Promise<{ readonly do_not_contact: boolean; readonly conversation_resumed?: boolean; readonly route_changed?: boolean; readonly schedule_changed?: boolean; readonly inbound_order_ambiguous?: boolean }>;

  /** Durable review disposition, never a send/completion receipt. Accepted delivery or DNC remains recoverable. */
  recordFollowupReview?(call: TerminalCallForFollowup, input: {
    readonly reason: 'PAYMENT_STATE_CHANGED' | 'NARRATIVE_PAYMENT_STATE_UNKNOWN' | 'FOLLOWUP_SCHEDULE_CHANGED' | 'NARRATIVE_SCHEDULE_STATE_UNKNOWN';
    readonly trace_id: string;
  }): Promise<boolean>;

  /** True if the contact has a payment with status 'paid' in this workspace. */
  hasVerifiedPayment(contactId: string, workspaceId: string, callId: string, provider: 'telegram_sandbox' | 'retell'): Promise<boolean>;

  /** True if the contact is currently blocked/opted-out on the target channel. */
  isContactBlocked(contactId: string, channel: 'telegram' | 'whatsapp'): Promise<boolean>;

  revokeContact(input: {
    readonly contact_id: string;
    readonly call_id: string;
    readonly trace_id: string;
  }): Promise<void>;

  /**
   * Hands the already-authored, boundary-checked follow-up to the WhatsApp system job lane and parks the ledger
   * row. Claims the row with a guarded UPDATE and enqueues in the same transaction. 'not_lane' (route not Meta-owned) means the caller sends itself; 'skipped' means the row is not claimable.
   */
  enqueueLaneFollowup?(input: {
    readonly call: TerminalCallForFollowup;
    readonly content: string;
    readonly authorizedEgress: unknown;
    readonly brief: PostCallFollowupBriefV1;
    readonly narrative_schedule: string | null;
    readonly narrative_payment: boolean | null;
    readonly trace_id: string;
    /** When composing began (defaults to now): a contact message after it makes the follow-up stale. */
    readonly composed_after?: Date;
  }): Promise<'queued' | 'not_lane' | 'skipped'>;

  /** Durable completion marker written only after a provider accepts the message. */
  markFollowupCompleted(input: {
    readonly call_id: string;
    readonly contact_id: string;
    readonly conversation_id: string;
    readonly trace_id: string;
    readonly followup?: PostCallFollowupBriefV1;
  }): Promise<void>;

  /**
   * Record a failed follow-up attempt and schedule the short retry: attempt 1
   * retries after 3 minutes, attempt 2 after 10, the third is terminal.
   * Optional so narrow test doubles keep their surface.
   */
  recordFollowupFailure?(input: {
    readonly call_id: string;
    readonly error_code: string;
  }): Promise<{ readonly attempts: number }>;

  /**
   * Defer a follow-up held for an operational reason: retry in ~2 minutes
   * without spending an attempt. Optional so narrow test doubles keep their surface.
   */
  recordFollowupDeferral?(input: {
    readonly call_id: string;
    readonly reason: string;
  }): Promise<void>;
}
