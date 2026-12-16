-- Operador de StudyX. Solo después de las cuatro migraciones y de aislar Stripe.
-- psql -X -v participant_e164="$TESTER_E164" -f 02-identidad-privada.sql
-- Ejecutar con el 7602 apagado. No enlaza ni actualiza fichas previas.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout='8s';
SET LOCAL lock_timeout='750ms';
SELECT set_config('pilot.tester', :'participant_e164', true) AS hidden \gset
DO $pilot$
DECLARE
 w constant uuid := 'b0000000-0000-4000-8000-000000000001';
 a constant text := '1587924856341647';
 p constant text := '1313661885166209';
 c constant uuid := 'a43d0251-56d9-4251-8ea1-969a0efd9454';
 th constant uuid := '62f34a98-6439-459d-a803-aaf0b932e67b';
 internal_key constant text := '+999760200000001';
 participant text := current_setting('pilot.tester');
 sender text := substring(participant from 2);
 other text;
BEGIN
 IF encode(sha256(convert_to(participant,'UTF8')),'hex') IS DISTINCT FROM 'face2198d9d973bdcdc15294ba29d303a3cd4475ef5a63823c60664f0668b8ea'
 THEN RAISE EXCEPTION 'TESTER_INVALID'; END IF;
 IF NOT EXISTS (SELECT FROM public.workspaces WHERE id=w AND slug='studyx' AND status='active')
 OR to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NULL
 OR to_regprocedure('studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)') IS NULL
 OR to_regclass('studyx_private.turn_attempt_diagnostics') IS NULL
 THEN RAISE EXCEPTION 'CHECK_WORKSPACE_AND_MIGRATIONS'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(w::text||':'||a||':'||p||':'||sender,0));
 IF EXISTS(SELECT FROM studyx_private.whatsapp_routes r WHERE r.phone_number_id=p AND
      (r.waba_id<>a OR r.workspace_id<>w OR r.owner<>'meta' OR r.reservation_token IS NOT NULL OR r.reservation_uncertain))
 OR EXISTS(SELECT FROM studyx_private.whatsapp_route_history h WHERE h.phone_number_id=p AND (h.waba_id<>a OR h.workspace_id<>w))
 THEN RAISE EXCEPTION 'PILOT_ROUTE_CONFLICT'; END IF;
 IF NOT EXISTS(SELECT FROM studyx_private.whatsapp_routes WHERE phone_number_id=p) THEN
   PERFORM studyx_private.whatsapp_route_create(w,a,p,'meta');
 END IF;
 PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
   AND owner='meta' AND reservation_token IS NULL AND NOT reservation_uncertain FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'PILOT_ROUTE_UNAVAILABLE'; END IF;
 IF EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i WHERE i.phone_number_id=p AND
   (i.workspace_id<>w OR i.waba_id<>a OR i.sender_id<>sender OR i.canonical_thread_id<>th OR i.contact_id<>c))
 THEN RAISE EXCEPTION 'INCOMPATIBLE_PILOT_IDENTITY'; END IF;
 IF NOT EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities WHERE phone_number_id=p) THEN
   -- Deliberately no upsert. Any UUID, thread or key collision aborts the whole transaction.
   INSERT INTO public.contacts(id,phone,channel_origin) VALUES(c,internal_key,'whatsapp');
   INSERT INTO public.workspace_contacts(workspace_id,contact_id,source_channel) VALUES(w,c,'whatsapp');
   INSERT INTO public.channel_threads(id,contact_id,provider,integration_id,channel,external_conversation_id,metadata)
   VALUES(th,c,'whatsapp_cloud',a||':'||p,'whatsapp',sender,jsonb_build_object('workspace_id',w,
     'business_account_id',a,'bot_phone_number_id',p,'external_user_id',sender,'pilot','7602'));
   INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
   VALUES(w,a,p,sender,c,th);
 END IF;
 IF NOT EXISTS(SELECT FROM public.contacts x JOIN public.workspace_contacts wc ON wc.contact_id=x.id
    JOIN public.channel_threads t ON t.contact_id=x.id WHERE x.id=c AND x.phone=internal_key
    AND x.deleted_at IS NULL AND x.status<>'inactivo' AND x.lifecycle_status='active'
    AND wc.workspace_id=w AND wc.lifecycle_status='active' AND t.id=th AND t.unusable_at IS NULL
    AND t.provider='whatsapp_cloud' AND t.integration_id=a||':'||p AND t.external_conversation_id=sender
    AND t.metadata->>'pilot'='7602')
 OR EXISTS(SELECT FROM public.workspace_contacts WHERE contact_id=c AND workspace_id<>w)
 OR EXISTS(SELECT FROM public.channel_threads WHERE contact_id=c AND id<>th)
 OR EXISTS(SELECT FROM public.conversations WHERE contact_id=c AND channel_thread_id IS DISTINCT FROM th)
 OR EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities WHERE contact_id=c AND phone_number_id<>p)
 OR NOT studyx_private.whatsapp_line_owns(w,c,NULL,p,false)
 THEN RAISE EXCEPTION 'PILOT_IDENTITY_NOT_EXCLUSIVE'; END IF;
 FOR other IN SELECT phone_number_id FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND phone_number_id<>p LOOP
   IF studyx_private.whatsapp_line_owns(w,c,NULL,other,true)
     OR EXISTS (SELECT FROM public.conversations v WHERE v.contact_id=c AND
       (studyx_private.whatsapp_line_owns(w,c,v.id,other,true) OR NOT studyx_private.whatsapp_line_owns(w,c,v.id,p,false)))
   THEN RAISE EXCEPTION 'PILOT_OWNERSHIP_CONFLICT'; END IF;
 END LOOP;
END $pilot$;
SELECT workspace_id, revision, owner FROM studyx_private.whatsapp_routes WHERE phone_number_id='1313661885166209';
COMMIT;
