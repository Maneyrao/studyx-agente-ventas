-- Bounded short-interval retry for a failed post-call follow-up. The
-- retell-recovery cron picks rows with 1..2 failed attempts once next_at has
-- passed; the third failure is terminal for that cron.
ALTER TABLE call_sessions
  ADD COLUMN post_call_followup_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN post_call_followup_last_error text,
  ADD COLUMN post_call_followup_next_at timestamptz;
