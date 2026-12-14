export const CHAT_FOLLOWUP_TOPIC_MAX = 280;
export const CHAT_FOLLOWUP_WINDOW_MARGIN_MS = 3_600_000; // latest slot: 23 h after the last inbound
export const CHAT_FOLLOWUP_GRACE_MINUTES = 15;

export interface ChatFollowupCapability {
  now: string;
  before: string;
  pending_offer: { id: string; scheduled_at: string; topic: string } | null;
  scheduled_at: string | null;
  reply_is_chat_only: boolean;
}

export type ChatFollowupProposal =
  | { type: 'offer'; scheduled_at: string; topic: string; offer_message: string }
  | { type: 'accept'; offer_id: string; source_message_id: string; source_quote: string }
  | { type: 'request'; scheduled_at: string; topic: string; source_message_id: string; source_quote: string }
  | { type: 'cancel'; source_message_id: string; source_quote: string };

export function chatFollowupsEnabled(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return environment.STUDYX_CHAT_FOLLOWUPS_ENABLED === 'true';
}

/** The current WhatsApp window, not the time of the call, limits the agreement. */
export function isChatFollowupTimeAllowed(scheduledAt: string, now: string, before: string): boolean {
  const due = Date.parse(scheduledAt);
  return Number.isFinite(due) && due > Date.parse(now) && due < Date.parse(before);
}
