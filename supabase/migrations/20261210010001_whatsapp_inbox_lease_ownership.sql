-- Let the inbound worker revalidate its lease without granting access to the
-- private queue. This is a read-only fence; it never claims or releases work.
CREATE FUNCTION studyx_private.whatsapp_inbox_lease_owned(
  capture uuid, claim_token uuid, w uuid, a text, p text
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM studyx_private.whatsapp_inbox_jobs j
    JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
    WHERE j.capture_id=capture AND j.token=claim_token
      AND j.state='leased' AND j.lease_until>clock_timestamp()
      AND e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p
  )
$$;

REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_lease_owned(uuid,uuid,uuid,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_lease_owned(uuid,uuid,uuid,text,text)
  TO orchestrator_role;
