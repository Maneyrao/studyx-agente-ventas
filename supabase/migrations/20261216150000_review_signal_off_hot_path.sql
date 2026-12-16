BEGIN;
SET LOCAL lock_timeout = '900ms';

-- Take the panel signal off the bot's hot path. One broadcast per insert
-- statement, with no content and no table or view lookups inside the bot's
-- transaction. The panel re-checks visibility server-side when it re-reads.
-- The signal carries no data. It may fire for chats of other workspaces: that
-- timing leak is an accepted risk, because the only receivers are the internal
-- panel members. The transition table only restores the origin filter.
DROP TRIGGER studyx_panel_signal_message ON public.messages;

CREATE OR REPLACE FUNCTION studyx_review_events.signal_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM new_rows
    WHERE coalesce(metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call')
  ) THEN
    PERFORM realtime.send('{}'::jsonb, 'message_saved', 'studyx-panel-activity-v1', true);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- This signal is advisory. Never fail ingestion.
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION studyx_review_events.signal_message() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER studyx_panel_signal_message
  AFTER INSERT ON public.messages
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION studyx_review_events.signal_message();

COMMIT;
