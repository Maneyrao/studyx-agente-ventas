-- Ejecutar solo consultas de lectura. Pasar participant_e164 como variable de psql.
-- psql -X -v participant_e164=+... -f 00-diagnostico.sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='750ms';
WITH wa AS (
  SELECT id FROM public.workspaces WHERE slug='studyx' AND status='active'
), person AS (
  SELECT id FROM public.contacts WHERE phone=:'participant_e164'
), pilot AS (
  SELECT * FROM studyx_private.whatsapp_routes
  WHERE waba_id='1587924856341647' AND phone_number_id='1313661885166209'
), flags AS (
  SELECT
    :'participant_e164' ~ '^\+[1-9][0-9]{7,14}$' AS phone_format,
    (SELECT count(*) FROM wa)=1 AS workspace_ready,
    EXISTS(SELECT FROM person) AS existing_contact,
    EXISTS(SELECT FROM public.conversations c JOIN person p ON p.id=c.contact_id
      WHERE c.status='open' AND c.channel='whatsapp' AND NOT EXISTS (
        SELECT FROM studyx_private.whatsapp_scoped_identities i JOIN pilot r USING (workspace_id,waba_id,phone_number_id)
        WHERE i.canonical_thread_id=c.channel_thread_id AND i.contact_id=p.id
    )) AS other_open_thread,
    EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i JOIN person p ON i.contact_id=p.id
      WHERE (i.waba_id,i.phone_number_id) <> ('1587924856341647','1313661885166209')) AS other_identity,
    EXISTS(SELECT FROM pilot WHERE owner='meta' AND workspace_id IN (SELECT id FROM wa)) AS pilot_route,
    EXISTS(SELECT FROM studyx_private.whatsapp_routes WHERE (waba_id,phone_number_id) <>
      ('1587924856341647','1313661885166209')) AS other_routes,
    to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NOT NULL AS claim_v2,
    to_regprocedure('studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)') IS NOT NULL AS settle_v2,
    to_regclass('studyx_private.turn_attempt_diagnostics') IS NOT NULL AS diagnostics
)
SELECT *, CASE
 WHEN NOT phone_format THEN 'REVISAR_PARAMETRO'
 WHEN other_open_thread THEN 'DETENER_DIRECT_THREAD_CONFLICT'
 WHEN other_identity OR other_routes THEN 'DETENER_BASE_COMPARTIDA'
 WHEN NOT workspace_ready OR NOT (claim_v2 AND settle_v2 AND diagnostics) THEN 'FALTA_PREPARAR_BASE'
 WHEN NOT pilot_route THEN 'FALTA_RUTA'
 ELSE 'VERIFICAR_IDENTIDAD_Y_PERMISOS' END AS resultado
FROM flags;
ROLLBACK;
