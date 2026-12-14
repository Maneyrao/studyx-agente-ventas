-- Freshness checks need one boolean. Queue contents stay private to the inbox worker.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_capture_can_supersede(capture uuid, w uuid, a text, p text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT studyx_private.whatsapp_capture_ingestible(capture,w,a,p)
    AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j
      WHERE j.capture_id=capture AND j.state NOT IN ('pending','leased'));
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_capture_can_supersede(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_capture_can_supersede(uuid,uuid,text,text) TO orchestrator_role;
