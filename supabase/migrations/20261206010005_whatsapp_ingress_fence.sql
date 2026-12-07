-- Ownership revision describes routing; ingress revision invalidates an older
-- SERIALIZABLE effect snapshot without changing that routing decision.
ALTER TABLE studyx_private.whatsapp_routes
  ADD COLUMN ingress_revision bigint NOT NULL DEFAULT 0 CHECK (ingress_revision >= 0);

CREATE FUNCTION studyx_private.whatsapp_capture_fence(w uuid, a text, p text, inbound boolean)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v bigint;
BEGIN
  IF inbound THEN
    UPDATE studyx_private.whatsapp_routes SET ingress_revision=ingress_revision+1
      WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
      RETURNING ingress_revision INTO v;
  ELSE
    SELECT ingress_revision INTO v FROM studyx_private.whatsapp_routes
      WHERE workspace_id=w AND waba_id=a AND phone_number_id=p FOR UPDATE;
  END IF;
  RETURN coalesce(v,0);
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_capture_fence(uuid,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_capture_fence(uuid,text,text,boolean) TO orchestrator_role;
