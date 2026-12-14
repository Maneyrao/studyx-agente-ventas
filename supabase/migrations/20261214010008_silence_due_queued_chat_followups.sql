-- A chat follow-up handed to the per-chat WhatsApp system lane (STUDYX_LANE_CHAT_FOLLOWUP) is 'queued' and still pending
-- delivery: the silence offers must keep treating it like a scheduled one, so the two never go out on top of each other.
BEGIN;
DO $$
DECLARE def text := pg_get_viewdef('public.agent_a_silence_due'::regclass); patched text;
BEGIN
 patched := replace(def, 'f.state = ''scheduled''::text', 'f.state = ANY (ARRAY[''scheduled''::text, ''queued''::text])');
 IF patched = def THEN RAISE EXCEPTION 'SILENCE_DUE_VIEW_FOLLOWUP_PATTERN_MISSING'; END IF;
 EXECUTE 'CREATE OR REPLACE VIEW public.agent_a_silence_due WITH (security_invoker=true) AS ' || rtrim(patched, ';');
END $$;
COMMIT;
