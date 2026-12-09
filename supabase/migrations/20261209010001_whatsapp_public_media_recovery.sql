-- Preserve the exact participant pilot. Public recovery requires two public captures from the same sender.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_public_media_policy(policy jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(jsonb_typeof(policy)='object' AND policy->'mode'='"public"'::jsonb
   AND NOT (policy ? 'participantPhoneE164') AND jsonb_typeof(policy->'blocks')='array'
   AND policy->'blocks' ? 'media_recovery', false)
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_public_media_policy(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_public_media_policy(jsonb) TO orchestrator_role;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_defer_transient_media(w uuid,a text,p text,v bigint,policy jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE public_line boolean := studyx_private.whatsapp_public_media_policy(policy);
 opening timestamptz; participant text; item record; changed integer:=0;
BEGIN
 BEGIN opening:=(policy->>'enabledAt')::timestamptz; EXCEPTION WHEN OTHERS THEN RETURN 0; END;
 participant:=policy->>'participantPhoneE164';
 IF policy->>'workspaceId' IS DISTINCT FROM w::text OR policy->>'wabaId' IS DISTINCT FROM a
   OR policy->>'phoneNumberId' IS DISTINCT FROM p OR (NOT public_line AND
      (policy ? 'mode' OR participant IS NULL OR jsonb_typeof(policy->'participantPhoneE164') <> 'string'
       OR participant !~ '^[+][1-9][0-9]{7,14}$' OR participant LIKE '+999%')) OR opening IS NULL OR opening>clock_timestamp()
   OR NOT coalesce(policy->'blocks' ? 'media_recovery',false) THEN RETURN 0; END IF;
 PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
   AND owner='meta' AND revision=v FOR UPDATE;
 IF NOT FOUND THEN RETURN 0; END IF;
 FOR item IN
   SELECT j.capture_id,successor.id AS successor_id FROM studyx_private.whatsapp_inbox_jobs j
   JOIN studyx_private.whatsapp_webhook_inbox old ON old.id=j.capture_id
   CROSS JOIN LATERAL (
     SELECT n.id,n.public_capture FROM studyx_private.whatsapp_webhook_inbox n
     WHERE (NOT public_line OR n.public_capture IS TRUE) AND n.workspace_id=old.workspace_id AND n.business_account_id=old.business_account_id AND n.phone_number_id=old.phone_number_id
       AND n.kind='message' AND n.payload#>>'{message,from}'=old.payload#>>'{message,from}'
       AND n.payload#>>'{message,id}'=n.message_id AND n.pilot_eligible_at IS NOT NULL AND n.pilot_quarantined_at IS NULL
       AND n.direct_batch_id IS NULL AND n.preview_batch_id IS NULL
       AND (n.received_at,n.id)>(old.received_at,old.id)
       AND studyx_private.whatsapp_supported_text_payload(n.payload)
       AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs nj WHERE nj.capture_id=n.id AND nj.state IN ('held','dead'))
     ORDER BY n.received_at,n.id LIMIT 1
   ) successor
   WHERE old.workspace_id=w AND old.business_account_id=a AND old.phone_number_id=p
     AND old.kind='message' AND old.payload#>>'{message,type}' IN ('audio','image')
     AND old.payload#>>'{message,id}'=old.message_id AND (old.payload#>>'{message,from}') ~ '^[1-9][0-9]{7,14}$'
     AND (old.payload#>>'{message,from}') NOT LIKE '999%'
     AND ((public_line AND old.public_capture IS TRUE AND successor.public_capture IS TRUE)
       OR (NOT public_line AND '+'||(old.payload#>>'{message,from}')=participant))
     AND old.received_at>=opening AND old.pilot_eligible_at IS NOT NULL AND old.pilot_quarantined_at IS NULL
     AND old.direct_batch_id IS NULL AND old.preview_batch_id IS NULL
     AND j.state='pending' AND j.token IS NULL AND j.lease_until IS NULL AND j.failure_count>0
     AND j.media_deferred_proof IS NULL
   ORDER BY old.received_at,old.id FOR UPDATE OF j SKIP LOCKED LIMIT 8
 LOOP
   UPDATE studyx_private.whatsapp_inbox_jobs SET media_deferred_proof=jsonb_build_object('version',1,
     'captureId',item.capture_id,'successorCaptureId',item.successor_id,'revision',v,'deferredAt',clock_timestamp()),
     next_attempt_at=now(),last_reason_code='MEDIA_DEFERRED_FOR_NEW_TEXT',settlement_kind='waiting'
   WHERE capture_id=item.capture_id AND state='pending' AND token IS NULL AND lease_until IS NULL AND media_deferred_proof IS NULL;
   IF FOUND THEN changed:=changed+1; END IF;
 END LOOP;
 RETURN changed;
END $$;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_deferred_media_current(capture uuid,w uuid,a text,p text,v bigint,policy jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE public_line boolean := studyx_private.whatsapp_public_media_policy(policy);
 opening timestamptz; participant text;
BEGIN
 BEGIN opening:=(policy->>'enabledAt')::timestamptz; EXCEPTION WHEN OTHERS THEN RETURN false; END;
 participant:=policy->>'participantPhoneE164';
 IF policy->>'workspaceId' IS DISTINCT FROM w::text OR policy->>'wabaId' IS DISTINCT FROM a
   OR policy->>'phoneNumberId' IS DISTINCT FROM p OR (NOT public_line AND
      (policy ? 'mode' OR participant IS NULL OR jsonb_typeof(policy->'participantPhoneE164') <> 'string'
       OR participant !~ '^[+][1-9][0-9]{7,14}$' OR participant LIKE '+999%')) OR opening IS NULL OR opening>clock_timestamp()
   OR NOT coalesce(policy->'blocks' ? 'media_recovery',false) THEN RETURN false; END IF;
 RETURN EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j
   JOIN studyx_private.whatsapp_webhook_inbox old ON old.id=j.capture_id
   JOIN studyx_private.whatsapp_webhook_inbox n ON n.id::text=j.media_deferred_proof->>'successorCaptureId'
   JOIN studyx_private.whatsapp_routes r ON r.workspace_id=old.workspace_id AND r.waba_id=old.business_account_id AND r.phone_number_id=old.phone_number_id
   WHERE old.id=capture AND old.workspace_id=w AND old.business_account_id=a AND old.phone_number_id=p
     AND r.owner='meta' AND r.revision=v AND j.media_deferred_proof->>'version'='1'
     AND j.media_deferred_proof->>'captureId'=capture::text AND j.media_deferred_proof->>'revision'=v::text
     AND old.kind='message' AND old.payload#>>'{message,type}' IN ('audio','image')
     AND old.payload#>>'{message,id}'=old.message_id AND (old.payload#>>'{message,from}') ~ '^[1-9][0-9]{7,14}$'
     AND (old.payload#>>'{message,from}') NOT LIKE '999%'
     AND ((public_line AND old.public_capture IS TRUE AND n.public_capture IS TRUE)
       OR (NOT public_line AND '+'||(old.payload#>>'{message,from}')=participant))
     AND old.received_at>=opening AND old.pilot_eligible_at IS NOT NULL AND old.pilot_quarantined_at IS NULL
     AND old.direct_batch_id IS NULL AND old.preview_batch_id IS NULL AND j.state IN ('pending','leased')
     AND n.workspace_id=old.workspace_id AND n.business_account_id=old.business_account_id AND n.phone_number_id=old.phone_number_id
     AND n.kind='message' AND n.payload#>>'{message,from}'=old.payload#>>'{message,from}' AND n.payload#>>'{message,id}'=n.message_id
     AND (n.received_at,n.id)>(old.received_at,old.id) AND n.pilot_eligible_at IS NOT NULL AND n.pilot_quarantined_at IS NULL
     AND n.direct_batch_id IS NULL AND n.preview_batch_id IS NULL
     AND studyx_private.whatsapp_supported_text_payload(n.payload)
     AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs nj WHERE nj.capture_id=n.id AND nj.state IN ('held','dead')));
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_defer_transient_media(uuid,text,text,bigint,jsonb),
 studyx_private.whatsapp_deferred_media_current(uuid,uuid,text,text,bigint,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_defer_transient_media(uuid,text,text,bigint,jsonb),
 studyx_private.whatsapp_deferred_media_current(uuid,uuid,text,text,bigint,jsonb) TO orchestrator_role;
