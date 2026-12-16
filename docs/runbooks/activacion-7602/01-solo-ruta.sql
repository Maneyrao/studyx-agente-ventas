-- Lucas · opcional, tras integrar las migraciones en main y resolver la identidad del tester.
-- Sólo registra la ruta del 7602. No crea, enlaza, borra ni cierra contactos o conversaciones.
-- Ejecutar con psql -X -v participant_e164=+... -f 01-solo-ruta.sql
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout='6s';
SET LOCAL lock_timeout='750ms';
SELECT set_config('pilot.tester', :'participant_e164', true) AS hidden \gset
DO $pilot$
DECLARE
 w uuid;
 a CONSTANT text := '1587924856341647';
 p CONSTANT text := '1313661885166209';
 t text := current_setting('pilot.tester');
 c uuid;
 th uuid;
BEGIN
 IF encode(sha256(convert_to(t,'UTF8')),'hex') IS DISTINCT FROM 'face2198d9d973bdcdc15294ba29d303a3cd4475ef5a63823c60664f0668b8ea' THEN
   RAISE EXCEPTION 'TESTER_INVALID';
 END IF;
 SELECT id INTO STRICT w FROM public.workspaces WHERE slug='studyx' AND status='active';
 IF to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NULL
  OR to_regprocedure('studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)') IS NULL
  OR to_regclass('studyx_private.turn_attempt_diagnostics') IS NULL THEN RAISE EXCEPTION 'V2_REQUIRED'; END IF;
 IF EXISTS(SELECT FROM studyx_private.whatsapp_routes r WHERE r.phone_number_id=p
    AND (r.waba_id<>a OR r.workspace_id<>w OR r.owner<>'meta' OR r.reservation_token IS NOT NULL))
  OR EXISTS(SELECT FROM studyx_private.whatsapp_route_history h WHERE h.phone_number_id=p
    AND (h.waba_id<>a OR h.workspace_id<>w)) THEN RAISE EXCEPTION 'PILOT_ROUTE_CONFLICT'; END IF;
 SELECT id INTO c FROM public.contacts WHERE phone=t;
 IF c IS NOT NULL THEN
   SELECT i.canonical_thread_id INTO th FROM studyx_private.whatsapp_scoped_identities i
   WHERE i.contact_id=c AND i.workspace_id=w AND i.waba_id=a AND i.phone_number_id=p AND i.sender_id=substring(t from 2);
   IF th IS NULL OR NOT EXISTS(SELECT FROM public.workspace_contacts wc JOIN public.channel_threads ct ON ct.contact_id=wc.contact_id
       WHERE wc.workspace_id=w AND wc.contact_id=c AND wc.lifecycle_status='active' AND ct.id=th AND ct.unusable_at IS NULL)
     OR EXISTS(SELECT FROM public.contacts x WHERE x.id=c AND
       (x.deleted_at IS NOT NULL OR x.status='inactivo' OR x.lifecycle_status IS DISTINCT FROM 'active'))
     OR EXISTS(SELECT FROM public.conversations v WHERE v.contact_id=c AND v.channel_thread_id IS DISTINCT FROM th)
     OR EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i WHERE i.contact_id=c AND i.canonical_thread_id<>th)
     THEN RAISE EXCEPTION 'PILOT_CONTACT_NOT_EXCLUSIVE'; END IF;
 ELSIF EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i WHERE i.workspace_id=w AND i.waba_id=a
              AND i.phone_number_id=p AND i.sender_id=substring(t from 2)) THEN RAISE EXCEPTION 'PILOT_BINDING_MISMATCH';
 END IF;
 PERFORM studyx_private.whatsapp_route_create(w,a,p,'meta');
 IF NOT EXISTS(SELECT FROM studyx_private.whatsapp_routes r JOIN studyx_private.whatsapp_route_history h
   USING(workspace_id,waba_id,phone_number_id,revision,owner)
   WHERE r.workspace_id=w AND r.waba_id=a AND r.phone_number_id=p AND r.owner='meta')
   THEN RAISE EXCEPTION 'PILOT_ROUTE_NOT_READY'; END IF;
END $pilot$;
SELECT workspace_id,owner,revision FROM studyx_private.whatsapp_routes
WHERE waba_id='1587924856341647' AND phone_number_id='1313661885166209';
COMMIT;
