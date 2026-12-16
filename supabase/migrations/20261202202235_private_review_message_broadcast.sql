BEGIN;
SET LOCAL lock_timeout = '900ms';

-- The browser can subscribe to a signal, not to any table of the bot.
CREATE SCHEMA studyx_review_events;
REVOKE ALL ON SCHEMA studyx_review_events FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA studyx_review_events TO authenticated;

CREATE TABLE studyx_review_events.members (
  user_id uuid PRIMARY KEY
);
ALTER TABLE studyx_review_events.members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_review_events.members FROM PUBLIC, anon, authenticated;

CREATE FUNCTION studyx_review_events.can_receive()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM studyx_review_events.members
    WHERE user_id = (SELECT auth.uid())
  );
$$;
REVOKE ALL ON FUNCTION studyx_review_events.can_receive() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION studyx_review_events.can_receive() TO authenticated;

CREATE POLICY studyx_panel_receive_message_activity ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    extension = 'broadcast'
    AND (SELECT realtime.topic()) = 'studyx-panel-activity-v1'
    AND (SELECT studyx_review_events.can_receive())
  );

-- Resolve workspace membership after the other writes of the inbound transaction,
-- including the bindings of a newly created conversation. Broadcast only a signal,
-- with no message, contact, or conversation data, and no network calls from the
-- trigger. Notification errors must not reject a message.
CREATE FUNCTION studyx_review_events.signal_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = '' SET lock_timeout = '80ms'
AS $$
BEGIN
  IF COALESCE(NEW.metadata->>'origin', '') IN ('dashboard_manual_call', 'operator_manual_call') THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM studyx_review.conversations AS c
    WHERE c.id = NEW.conversation_id AND c.contact_id = NEW.contact_id
  ) THEN
    PERFORM realtime.send('{}'::jsonb, 'message_saved', 'studyx-panel-activity-v1', true);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- This signal is advisory. Do not fail ingestion or echo row data in errors.
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION studyx_review_events.signal_message() FROM PUBLIC, anon, authenticated;

CREATE CONSTRAINT TRIGGER studyx_panel_signal_message
  AFTER INSERT ON public.messages
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION studyx_review_events.signal_message();

COMMIT;
