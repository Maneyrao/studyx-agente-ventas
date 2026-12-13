-- Freshness guard for system-initiated WhatsApp sends: true while the contact has an inbound that Emma's
-- turn pipeline has not finished (a captured message with no terminal inbox job, or an open inbound batch).
-- Uses the same ingestible predicate as the turn freshness proof, so dead/held/quarantined captures never block.
-- Only the last 30 minutes count: a stale capture (e.g. taken under a previous route owner) or a stuck batch
-- must not hold the contact, and the post-sale/commercial senders looping on it, forever.
CREATE INDEX whatsapp_inbox_contact_pending_idx ON studyx_private.whatsapp_webhook_inbox
  (workspace_id, business_account_id, phone_number_id, (payload#>>'{message,from}'), received_at DESC)
  WHERE kind='message';
CREATE INDEX inbound_batches_open_contact_idx ON public.inbound_batches (contact_id, updated_at DESC)
  WHERE state IN ('waiting','claimed');
CREATE FUNCTION studyx_private.whatsapp_contact_inbound_pending(w uuid,contact uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.inbound_batches b WHERE b.contact_id=contact AND b.state IN ('waiting','claimed')
     AND b.updated_at>now()-interval '30 minutes')
  OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si
   JOIN studyx_private.whatsapp_webhook_inbox e ON e.workspace_id=si.workspace_id AND e.business_account_id=si.waba_id
     AND e.phone_number_id=si.phone_number_id AND e.kind='message' AND e.payload#>>'{message,from}'=si.sender_id
   WHERE si.workspace_id=w AND si.contact_id=contact AND e.preview_batch_id IS NULL
     AND e.received_at>now()-interval '30 minutes'
     AND studyx_private.whatsapp_capture_ingestible(e.id,si.workspace_id,si.waba_id,si.phone_number_id)
     AND (EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=e.id AND j.state IN ('pending','leased'))
       OR (e.direct_batch_id IS NULL AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=e.id))))
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_contact_inbound_pending(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_contact_inbound_pending(uuid,uuid) TO orchestrator_role,service_role;
