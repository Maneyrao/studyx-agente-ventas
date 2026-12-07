-- 20261206000007: schedule ownership. Existing registered jobs require an audited not-sent reassignment.
ALTER TABLE retell_followup_requests ADD COLUMN IF NOT EXISTS whatsapp_route jsonb;
ALTER TABLE agent_a_chat_followups ADD COLUMN IF NOT EXISTS whatsapp_route jsonb;
ALTER TABLE course_bonus_followups ADD COLUMN IF NOT EXISTS whatsapp_route jsonb;
CREATE OR REPLACE FUNCTION studyx_private.followup_route_snapshot(conversation uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,studyx_private AS $$
 SELECT COALESCE((SELECT jsonb_build_object('owner',r.owner,'revision',r.revision)
 FROM conversations c JOIN whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
 JOIN whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id
 WHERE c.id=conversation),
 (SELECT '{"owner":"unassigned"}'::jsonb FROM conversations c JOIN channel_threads t ON t.id=c.channel_thread_id
 WHERE c.id=conversation AND (EXISTS (SELECT 1 FROM channel_account_thread_bindings b JOIN whatsapp_route_history h
 ON h.workspace_id=b.workspace_id AND h.phone_number_id=b.bot_phone_number_id WHERE b.canonical_thread_id=t.id AND b.contact_id=c.contact_id)
 OR EXISTS (SELECT 1 FROM whatsapp_route_history h WHERE h.phone_number_id=t.metadata->>'bot_phone_number_id' AND h.workspace_id::text=t.metadata->>'workspace_id'))),
 '{"owner":"legacy"}'::jsonb)
$$;
CREATE OR REPLACE FUNCTION studyx_private.followup_route_current(conversation uuid, snapshot jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=public,studyx_private AS $$ SELECT COALESCE(snapshot,'{"owner":"legacy"}'::jsonb)=studyx_private.followup_route_snapshot(conversation) $$;
CREATE OR REPLACE FUNCTION studyx_private.capture_followup_route() RETURNS trigger LANGUAGE plpgsql
SET search_path=public,studyx_private AS $$
DECLARE conversation uuid;
BEGIN
 IF TG_TABLE_NAME='retell_followup_requests' THEN
  SELECT conversation_id INTO conversation FROM call_sessions WHERE id=NEW.call_id;
 ELSIF TG_TABLE_NAME='course_bonus_followups' THEN
  SELECT conversation_id INTO conversation FROM promotion_offers WHERE id=NEW.offer_id;
 ELSE conversation:=NEW.conversation_id;
 END IF;
 NEW.whatsapp_route:=followup_route_snapshot(conversation);
 RETURN NEW;
END $$;
CREATE TRIGGER capture_call_followup_route BEFORE INSERT ON retell_followup_requests FOR EACH ROW EXECUTE FUNCTION studyx_private.capture_followup_route();
CREATE TRIGGER capture_chat_followup_route BEFORE INSERT ON agent_a_chat_followups FOR EACH ROW EXECUTE FUNCTION studyx_private.capture_followup_route();
CREATE TRIGGER capture_commercial_followup_route BEFORE INSERT ON course_bonus_followups FOR EACH ROW EXECUTE FUNCTION studyx_private.capture_followup_route();
CREATE OR REPLACE FUNCTION studyx_private.scheduled_whatsapp_route(effect_key text) RETURNS jsonb LANGUAGE sql STABLE SET search_path=public,studyx_private AS $$
 SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM retell_followup_requests
 WHERE effect_key='call-appointment:'||id||':'||appointment_revision
 UNION ALL SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM agent_a_chat_followups WHERE effect_key='agent-a-chat-followup:'||id
 UNION ALL SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM course_bonus_followups WHERE effect_key='course-bonus-followup:'||id
$$;
-- Reassignment is an explicit operator transaction, never a send-time fallback:
-- Lock job + route; require no provider_event_id/claim lease, no delivery with leased,
-- submitted/delivered/physical_send_state=started and no uncertain route intent/async dispatch.
-- Only after proving no request started, set whatsapp_route=followup_route_snapshot(conversation).
-- Preserve logical key, history and prior deliveries. Any uncertain evidence prohibits reassignment.
ALTER TABLE call_sessions ADD COLUMN IF NOT EXISTS whatsapp_route jsonb;
CREATE TRIGGER capture_postcall_route BEFORE INSERT ON call_sessions FOR EACH ROW EXECUTE FUNCTION studyx_private.capture_followup_route();
CREATE OR REPLACE FUNCTION studyx_private.scheduled_whatsapp_route(effect_key text) RETURNS jsonb LANGUAGE sql STABLE SET search_path=public,studyx_private AS $$
 SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM retell_followup_requests
 WHERE effect_key='call-appointment:'||id||':'||appointment_revision
 UNION ALL SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM agent_a_chat_followups WHERE effect_key='agent-a-chat-followup:'||id
 UNION ALL SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM course_bonus_followups WHERE effect_key='course-bonus-followup:'||id
 UNION ALL SELECT COALESCE(whatsapp_route,'{"owner":"legacy"}'::jsonb) FROM call_sessions WHERE effect_key='post-call:'||id
$$;

REVOKE ALL ON FUNCTION studyx_private.followup_route_snapshot(uuid),studyx_private.followup_route_current(uuid,jsonb),studyx_private.capture_followup_route(),studyx_private.scheduled_whatsapp_route(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.followup_route_snapshot(uuid),studyx_private.followup_route_current(uuid,jsonb),studyx_private.capture_followup_route(),studyx_private.scheduled_whatsapp_route(text) TO orchestrator_role;

ALTER TABLE course_bonus_followups ADD COLUMN IF NOT EXISTS whatsapp_narrative jsonb;
-- whatsapp_narrative contains only the bounded authored commercial narrative, no credentials.
