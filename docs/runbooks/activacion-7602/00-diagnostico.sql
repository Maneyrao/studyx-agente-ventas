-- Lucas · Supabase de StudyX · sólo lectura. No devuelve teléfono, ID del cliente ni mensajes.
-- psql -X -v participant_e164=+... -f 00-diagnostico.sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='750ms';
WITH wa AS (
  SELECT id FROM public.workspaces WHERE slug='studyx' AND status='active'
), person AS (
  SELECT id, deleted_at, status, lifecycle_status FROM public.contacts WHERE phone=:'participant_e164'
), pilot AS (
  SELECT * FROM studyx_private.whatsapp_routes
  WHERE waba_id='1587924856341647' AND phone_number_id='1313661885166209'
), binding AS (
  SELECT i.contact_id, i.canonical_thread_id FROM studyx_private.whatsapp_scoped_identities i
  JOIN pilot r USING (workspace_id,waba_id,phone_number_id)
  WHERE i.workspace_id IN (SELECT id FROM wa) AND i.sender_id=substring(:'participant_e164' from 2)
), flags AS (
  SELECT
    encode(sha256(convert_to(:'participant_e164','UTF8')),'hex')='face2198d9d973bdcdc15294ba29d303a3cd4475ef5a63823c60664f0668b8ea' AS tester_ok,
    (SELECT count(*) FROM wa)=1 AS workspace_ready,
    EXISTS(SELECT FROM person) AS existing_contact,
    EXISTS(SELECT FROM person WHERE deleted_at IS NOT NULL OR status='inactivo' OR lifecycle_status IS DISTINCT FROM 'active') AS inactive,
    EXISTS(SELECT FROM binding JOIN person ON person.id=binding.contact_id) AS bound_here,
    EXISTS(SELECT FROM binding b WHERE NOT EXISTS(SELECT FROM person p WHERE p.id=b.contact_id)) AS wrong_contact,
    EXISTS(SELECT FROM binding b WHERE NOT EXISTS(
      SELECT FROM public.workspace_contacts wc JOIN public.channel_threads th ON th.contact_id=wc.contact_id
      WHERE wc.workspace_id IN (SELECT id FROM wa) AND wc.contact_id=b.contact_id AND wc.lifecycle_status='active'
        AND th.id=b.canonical_thread_id AND th.unusable_at IS NULL)) AS unusable_binding,
    EXISTS(SELECT FROM public.conversations c JOIN person p ON p.id=c.contact_id
      WHERE c.status='open' AND c.channel='whatsapp' AND NOT EXISTS (
        SELECT FROM binding b WHERE b.canonical_thread_id=c.channel_thread_id AND b.contact_id=p.id
    )) AS other_open_thread,
    EXISTS(SELECT FROM public.conversations c JOIN person p ON p.id=c.contact_id WHERE NOT EXISTS (
      SELECT FROM binding b WHERE b.canonical_thread_id=c.channel_thread_id AND b.contact_id=p.id
    )) AS other_history,
    EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i JOIN person p ON p.id=i.contact_id
      WHERE NOT EXISTS(SELECT FROM binding b WHERE b.canonical_thread_id=i.canonical_thread_id)) AS other_identity,
    EXISTS(SELECT FROM pilot WHERE owner='meta' AND workspace_id IN (SELECT id FROM wa)) AS pilot_route,
    (SELECT revision FROM pilot WHERE workspace_id IN (SELECT id FROM wa)) AS pilot_revision,
    to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NOT NULL AS claim_v2,
    to_regprocedure('studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)') IS NOT NULL AS settle_v2,
    to_regclass('studyx_private.turn_attempt_diagnostics') IS NOT NULL AS diagnostics,
    coalesce(pg_has_role(to_regrole('thiago_dev'),to_regrole('orchestrator_role'),'USAGE'),false) AS dev_inherits_app_role
)
SELECT *, CASE
 WHEN NOT tester_ok THEN 'REVISAR_PARAMETRO'
 WHEN inactive OR wrong_contact OR unusable_binding THEN 'DETENER_CONTACTO'
 WHEN other_open_thread THEN 'DETENER_DIRECT_THREAD_CONFLICT'
 WHEN other_history OR other_identity THEN 'DETENER_IDENTIDAD_COMPARTIDA'
 WHEN existing_contact AND NOT bound_here THEN 'DETENER_VINCULO_PENDIENTE'
 WHEN NOT workspace_ready OR NOT (claim_v2 AND settle_v2 AND diagnostics) THEN 'FALTA_PREPARAR_BASE'
 WHEN NOT pilot_route THEN 'FALTA_RUTA'
 ELSE 'VERIFICAR_PERMISOS_Y_READINESS' END AS resultado
FROM flags;
ROLLBACK;
