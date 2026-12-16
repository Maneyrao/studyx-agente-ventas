BEGIN;
SET LOCAL lock_timeout = '900ms';

-- The panel installs nothing on the bot's tables: it only reads, and writes to its
-- own schema. Remove the realtime signal of 20261202202235 if it was applied
-- (everything is IF EXISTS, because that is not known for every environment).
-- The panel polls a cheap activity mark instead.
DROP TRIGGER IF EXISTS studyx_panel_signal_message ON public.messages;
DROP POLICY IF EXISTS studyx_panel_receive_message_activity ON realtime.messages;
DROP FUNCTION IF EXISTS studyx_review_events.signal_message();
DROP SCHEMA IF EXISTS studyx_review_events CASCADE;

-- One value that changes whenever a chat gets a new turn. It carries no chat data.
-- Neither public.conversations(last_turn_at) nor public.messages(created_at) has an
-- index, so this is a scan of the conversations table (one row per chat).
CREATE VIEW studyx_review.activity_mark WITH (security_barrier = true) AS
SELECT max(c.last_turn_at) AS latest FROM public.conversations c;
REVOKE ALL ON studyx_review.activity_mark FROM PUBLIC, anon, authenticated;
GRANT SELECT ON studyx_review.activity_mark TO studyx_review_role;

COMMIT;
