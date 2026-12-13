-- Bounded short-interval retry for a post-call follow-up. The retell-recovery
-- cron picks rows with 0..2 attempts once next_at has passed, for calls that
-- ended under 24 h ago. An operational hold sets next_at (+2 min) without
-- spending an attempt; the third failed attempt is terminal for that cron.
ALTER TABLE call_sessions
  ADD COLUMN post_call_followup_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN post_call_followup_last_error text,
  ADD COLUMN post_call_followup_next_at timestamptz;
