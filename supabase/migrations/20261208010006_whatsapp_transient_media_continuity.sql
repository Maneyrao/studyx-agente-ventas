-- New scoped recovery only. Raw media and the queue job remain recoverable until canonical ingestion succeeds.
ALTER TABLE studyx_private.whatsapp_inbox_jobs ADD COLUMN media_deferred_proof jsonb;
ALTER TABLE studyx_private.whatsapp_inbox_jobs ADD CONSTRAINT whatsapp_media_deferred_proof_object
 CHECK(media_deferred_proof IS NULL OR (jsonb_typeof(media_deferred_proof)='object' AND media_deferred_proof->>'version'='1'));

CREATE FUNCTION studyx_private.whatsapp_supported_text_payload(payload jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 WITH selected AS (SELECT CASE payload#>>'{message,type}'
   WHEN 'text' THEN payload#>'{message,text,body}'
   WHEN 'button' THEN payload#>'{message,button,text}'
   WHEN 'interactive' THEN CASE payload#>>'{message,interactive,type}'
     WHEN 'button_reply' THEN payload#>'{message,interactive,button_reply,title}'
     WHEN 'list_reply' THEN payload#>'{message,interactive,list_reply,title}' END END AS value)
 SELECT coalesce(jsonb_typeof(value)='string'
   AND length(regexp_replace(value#>>'{}',U&'[\+010000-\+10FFFF]','xx','g')) BETWEEN 1 AND 4096
   AND length(btrim(value#>>'{}',U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'))>0,false)
 FROM selected
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_supported_text_payload(jsonb) FROM PUBLIC,anon,authenticated,orchestrator_role;

CREATE FUNCTION studyx_private.whatsapp_defer_transient_media(w uuid,a text,p text,v bigint,policy jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE opening timestamptz; participant text; item record; changed integer:=0;
BEGIN
 BEGIN opening:=(policy->>'enabledAt')::timestamptz; EXCEPTION WHEN OTHERS THEN RETURN 0; END;
 participant:=policy->>'participantPhoneE164';
 IF policy->>'workspaceId' IS DISTINCT FROM w::text OR policy->>'wabaId' IS DISTINCT FROM a
   OR policy->>'phoneNumberId' IS DISTINCT FROM p OR participant !~ '^\+[1-9][0-9]{7,14}$'
   OR participant LIKE '+999%' OR opening IS NULL OR opening>clock_timestamp()
   OR NOT coalesce(policy->'blocks' ? 'media_recovery',false) THEN RETURN 0; END IF;
 PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
   AND owner='meta' AND revision=v FOR UPDATE;
 IF NOT FOUND THEN RETURN 0; END IF;
 FOR item IN
   SELECT j.capture_id,successor.id AS successor_id FROM studyx_private.whatsapp_inbox_jobs j
   JOIN studyx_private.whatsapp_webhook_inbox old ON old.id=j.capture_id
   CROSS JOIN LATERAL (
     SELECT n.id FROM studyx_private.whatsapp_webhook_inbox n
     WHERE n.workspace_id=old.workspace_id AND n.business_account_id=old.business_account_id AND n.phone_number_id=old.phone_number_id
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
     AND old.payload#>>'{message,id}'=old.message_id AND '+'||(old.payload#>>'{message,from}')=participant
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

CREATE FUNCTION studyx_private.whatsapp_deferred_media_current(capture uuid,w uuid,a text,p text,v bigint,policy jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE opening timestamptz; participant text;
BEGIN
 BEGIN opening:=(policy->>'enabledAt')::timestamptz; EXCEPTION WHEN OTHERS THEN RETURN false; END;
 participant:=policy->>'participantPhoneE164';
 IF policy->>'workspaceId' IS DISTINCT FROM w::text OR policy->>'wabaId' IS DISTINCT FROM a
   OR policy->>'phoneNumberId' IS DISTINCT FROM p OR participant !~ '^\+[1-9][0-9]{7,14}$'
   OR participant LIKE '+999%' OR opening IS NULL OR opening>clock_timestamp()
   OR NOT coalesce(policy->'blocks' ? 'media_recovery',false) THEN RETURN false; END IF;
 RETURN EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j
   JOIN studyx_private.whatsapp_webhook_inbox old ON old.id=j.capture_id
   JOIN studyx_private.whatsapp_webhook_inbox n ON n.id::text=j.media_deferred_proof->>'successorCaptureId'
   JOIN studyx_private.whatsapp_routes r ON r.workspace_id=old.workspace_id AND r.waba_id=old.business_account_id AND r.phone_number_id=old.phone_number_id
   WHERE old.id=capture AND old.workspace_id=w AND old.business_account_id=a AND old.phone_number_id=p
     AND r.owner='meta' AND r.revision=v AND j.media_deferred_proof->>'version'='1'
     AND j.media_deferred_proof->>'captureId'=capture::text AND j.media_deferred_proof->>'revision'=v::text
     AND old.kind='message' AND old.payload#>>'{message,type}' IN ('audio','image')
     AND old.payload#>>'{message,id}'=old.message_id AND '+'||(old.payload#>>'{message,from}')=participant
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
