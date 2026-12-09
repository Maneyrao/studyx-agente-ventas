-- The poller claims a bounded batch before doing any network I/O.
ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS retell_recheck_at timestamptz,
  ADD COLUMN IF NOT EXISTS retell_recovered_at timestamptz;
