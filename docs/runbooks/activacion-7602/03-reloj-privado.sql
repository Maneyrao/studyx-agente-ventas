-- Supabase independiente del piloto. Requiere pg_net, pg_cron y Vault.
-- Instalar esto no activa el reloj. El operador lo programa tras verificar el dominio.
BEGIN;
DO $guard$
BEGIN
  IF (SELECT count(*) FROM studyx_private.whatsapp_routes) <> 1
     OR NOT EXISTS (SELECT FROM studyx_private.whatsapp_routes r
       JOIN studyx_private.whatsapp_scoped_identities i USING(workspace_id,waba_id,phone_number_id)
       JOIN public.contacts c ON c.id=i.contact_id AND c.phone='+'||i.sender_id
       WHERE r.phone_number_id='1313661885166209' AND r.waba_id='1587924856341647'
         AND r.owner='meta' AND r.revision=1 AND c.id='a43d0251-56d9-4251-8ea1-969a0efd9454'
         AND encode(sha256(convert_to(c.phone,'UTF8')),'hex')='face2198d9d973bdcdc15294ba29d303a3cd4475ef5a63823c60664f0668b8ea')
     THEN RAISE EXCEPTION 'NOT_PRIVATE_7602'; END IF;
END $guard$;
CREATE SCHEMA IF NOT EXISTS studyx_pilot_ops;
REVOKE ALL ON SCHEMA studyx_pilot_ops FROM PUBLIC,anon,authenticated,service_role,orchestrator_role;
CREATE TABLE IF NOT EXISTS studyx_pilot_ops.ticks(
  path text PRIMARY KEY CHECK(path IN ('/api/cron/whatsapp-recovery','/api/cron/call-appointments')),
  id uuid NOT NULL, issued_at timestamptz NOT NULL, claimed_at timestamptz, request_id bigint NOT NULL
);
REVOKE ALL ON studyx_pilot_ops.ticks FROM PUBLIC,anon,authenticated,service_role,orchestrator_role;
CREATE OR REPLACE FUNCTION studyx_pilot_ops.consume_tick(p_path text, p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $claim$
BEGIN
  UPDATE studyx_pilot_ops.ticks SET claimed_at=clock_timestamp()
   WHERE path=p_path AND id=p_id AND claimed_at IS NULL
     AND issued_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()+interval '1 second';
  RETURN FOUND;
END $claim$;
REVOKE ALL ON FUNCTION studyx_pilot_ops.consume_tick(text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT USAGE ON SCHEMA studyx_pilot_ops TO orchestrator_role;
GRANT EXECUTE ON FUNCTION studyx_pilot_ops.consume_tick(text,uuid) TO orchestrator_role;

CREATE OR REPLACE FUNCTION studyx_pilot_ops.dispatch()
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $dispatch$
DECLARE
  path_name text; tick_id uuid; ts text; mac text; signing_key text; rid bigint; launched integer:=0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('studyx-pilot-7602-tick',0)) THEN RETURN 0; END IF;
  SELECT decrypted_secret INTO STRICT signing_key FROM vault.decrypted_secrets WHERE name='studyx_7602_tick_key_v1';
  IF signing_key IS NULL OR length(signing_key)<>64 THEN RAISE EXCEPTION 'CLOCK_NOT_CONFIGURED'; END IF;
  FOREACH path_name IN ARRAY ARRAY['/api/cron/whatsapp-recovery','/api/cron/call-appointments'] LOOP
    -- Once a minute. Keep an incomplete request leased beyond Vercel's 60 s limit.
    IF EXISTS(SELECT FROM studyx_pilot_ops.ticks t WHERE t.path=path_name AND
      (date_trunc('minute',t.issued_at)>=date_trunc('minute',clock_timestamp()) OR
       (t.issued_at>clock_timestamp()-interval '95 seconds' AND NOT EXISTS (
          SELECT FROM net._http_response r WHERE r.id=t.request_id AND r.status_code=200)))
      FOR UPDATE OF t) THEN CONTINUE; END IF;
    tick_id:=gen_random_uuid(); ts:=floor(extract(epoch FROM clock_timestamp()))::bigint::text;
    mac:=encode(extensions.hmac(concat_ws(chr(10),'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD','GET',path_name,ts,tick_id::text),signing_key,'sha256'),'hex');
    rid:=net.http_get(url:='https://studyx-emma-piloto-7602.vercel.app'||path_name,
      headers:=jsonb_build_object('x-studyx-tick',tick_id::text,'x-studyx-time',ts,'x-studyx-proof',mac),
      timeout_milliseconds:=62000);
    INSERT INTO studyx_pilot_ops.ticks(path,id,issued_at,claimed_at,request_id)
      VALUES(path_name,tick_id,clock_timestamp(),NULL,rid)
      ON CONFLICT(path) DO UPDATE SET id=excluded.id,issued_at=excluded.issued_at,claimed_at=NULL,request_id=excluded.request_id;
    launched:=launched+1;
  END LOOP;
  RETURN launched;
END $dispatch$;
REVOKE ALL ON FUNCTION studyx_pilot_ops.dispatch() FROM PUBLIC,anon,authenticated,service_role,orchestrator_role;
COMMIT;
-- Activar solo en el proyecto propio verificado, con la clave derivada ya en Vault.
-- SELECT cron.schedule('studyx-pilot-7602-v1','* * * * *','select studyx_pilot_ops.dispatch()');
-- Para pausar antes de volver al despliegue previo
-- SELECT cron.unschedule('studyx-pilot-7602-v1');
