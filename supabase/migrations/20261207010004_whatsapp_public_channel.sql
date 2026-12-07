BEGIN;
-- Capture provenance is immutable for the worker. Never release pre-cutover or pilot traffic.
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN public_capture boolean NOT NULL DEFAULT false;
GRANT INSERT(public_capture), SELECT(public_capture) ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_quarantine(w uuid,a text,p text,participant text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_PARTICIPANT_DENIED'
 WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.pilot_quarantined_at IS NULL AND (e.public_capture OR e.pilot_eligible_at IS NULL OR participant IS NULL OR participant !~ '^[1-9][0-9]{7,14}$' OR e.payload#>>'{message,from}' IS DISTINCT FROM participant);
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='held',lease_until=NULL,token=NULL
 FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=j.capture_id AND e.workspace_id=w AND e.business_account_id=a
 AND e.phone_number_id=p AND e.pilot_quarantined_at IS NOT NULL AND j.state IN ('pending','leased');
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_quarantine(w uuid,a text,p text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PUBLIC_CAPTURE_DENIED'
 WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.pilot_quarantined_at IS NULL AND (NOT e.public_capture OR e.pilot_eligible_at IS NULL OR NOT coalesce(e.payload#>>'{message,from}' ~ '^[1-9][0-9]{7,14}$',false));
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='held',lease_until=NULL,token=NULL
 FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=j.capture_id AND e.workspace_id=w AND e.business_account_id=a
 AND e.phone_number_id=p AND e.pilot_quarantined_at IS NOT NULL AND j.state IN ('pending','leased');
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_inbox_claim(worker text,lease_ms integer,w uuid,a text,p text)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_public_quarantine(w,a,p);
 RETURN QUERY SELECT * FROM studyx_private.whatsapp_inbox_claim(worker,lease_ms,w,a,p);
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_inbox_next_due_ms(w uuid,a text,p text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_public_quarantine(w,a,p);
 RETURN studyx_private.whatsapp_inbox_next_due_ms(w,a,p);
END $$;

REVOKE ALL ON FUNCTION studyx_private.whatsapp_public_quarantine(uuid,text,text) FROM PUBLIC,anon,authenticated,orchestrator_role;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text),
 studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text),
 studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text) TO orchestrator_role;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_conversation_allowed(w uuid,contact uuid,conversation uuid,policy jsonb,effect text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT coalesce(policy->'allowedEffects' ? effect,false) AND (SELECT count(*)=1 FROM public.conversations c
 JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
 JOIN public.contacts co ON co.id=c.contact_id AND co.deleted_at IS NULL AND regexp_replace(co.phone,'^\+','')=si.sender_id
 JOIN public.workspace_contacts wc ON wc.contact_id=co.id AND wc.workspace_id=si.workspace_id AND wc.lifecycle_status='active'
 WHERE c.id=conversation AND c.contact_id=contact AND si.workspace_id=w
 AND si.workspace_id::text=policy->>'workspaceId' AND si.waba_id=policy->>'wabaId' AND si.phone_number_id=policy->>'phoneNumberId'
 AND ((policy->>'mode'='public' AND NOT (policy ? 'participantPhoneE164')
       AND si.sender_id ~ '^[1-9][0-9]{7,14}$'
       AND EXISTS (SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=si.workspace_id
          AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id AND r.owner='meta'))
   OR (NOT (policy ? 'mode') AND policy->>'participantPhoneE164' ~ '^\+[1-9][0-9]{7,14}$' AND '+'||si.sender_id=policy->>'participantPhoneE164')))
$$;
COMMIT;
