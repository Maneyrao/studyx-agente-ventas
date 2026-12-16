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

-- One value that changes whenever a StudyX chat gets a new turn. It carries no chat data.
-- Scoped to the StudyX workspace without the full studyx_review.conversations view (its
-- lateral proofs are costly). It may include a chat the full view would exclude, which at
-- most triggers one extra refresh: the panel re-reads through the full view and shows only
-- what that view allows. workspace_contacts has an index on (contact_id, workspace_id).
-- Neither public.conversations(last_turn_at) nor public.messages(created_at) has an
-- index, so this scans the conversations of the workspace (one row per chat).
CREATE VIEW studyx_review.activity_mark WITH (security_barrier = true) AS
SELECT max(c.last_turn_at) AS latest
FROM public.conversations c
JOIN public.workspace_contacts wc ON wc.contact_id = c.contact_id
JOIN public.workspaces w ON w.id = wc.workspace_id AND w.slug = 'studyx' AND w.status = 'active'
JOIN public.contacts ct ON ct.id = c.contact_id AND ct.deleted_at IS NULL;
REVOKE ALL ON studyx_review.activity_mark FROM PUBLIC, anon, authenticated;
GRANT SELECT ON studyx_review.activity_mark TO studyx_review_role;

COMMIT;
