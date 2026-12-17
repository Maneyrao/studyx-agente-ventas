-- Propuesta de reparación (NO ejecutada). Piloto 7602, participante terminado en 4497.
-- Revierte únicamente la baja de WhatsApp que grabó la llamada del 2026-12-17 10:29:35 ART
-- (`call:<call_id>:no_contactar`, origen `call_analysis_no_contactar`) cuando el agente B
-- etiquetó un buzón como `no_contactar` sin `pidio_no_contactar`.
--
-- No borra eventos ni reprocesa la llamada: agrega UN evento de consentimiento nuevo que
-- restaura el estado previo a la baja errónea y deja la evidencia enlazada.
-- Se aborta si algo no coincide con el caso.
--
-- Uso (sólo contra el Supabase del piloto `studyx-emma-piloto-7602`, verificado antes):
--   psql "$PILOTO_7602_URL" -v call_id=<uuid> -v contact_id=<uuid> -f 04-reparacion-baja-buzon-4497.sql
-- Termina con ROLLBACK: revisar la salida y, si es correcta, volver a correrlo cambiando
-- la última línea por COMMIT.

\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('repair.call_id', :'call_id', true), set_config('repair.contact_id', :'contact_id', true);

DO $$
DECLARE
  v_call uuid := current_setting('repair.call_id')::uuid;
  v_contact uuid := current_setting('repair.contact_id')::uuid;
  v_bad public.consent_events%ROWTYPE;
  v_prior text;
BEGIN
  -- 1. Identidad: el contacto es el participante del piloto y la llamada es suya.
  IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = v_contact AND c.phone LIKE '%4497') THEN
    RAISE EXCEPTION 'REPAIR_ABORT: el contacto no es el participante 4497';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM call_sessions cs WHERE cs.id = v_call AND cs.contact_id = v_contact) THEN
    RAISE EXCEPTION 'REPAIR_ABORT: la llamada no pertenece al contacto';
  END IF;

  -- 2. La baja vigente es exactamente la de esa llamada.
  SELECT * INTO v_bad FROM consent_events
   WHERE event_key = 'call:' || v_call::text || ':no_contactar'
     AND contact_id = v_contact AND channel = 'whatsapp'
     AND consent_status = 'revoked' AND source = 'call_analysis_no_contactar';
  IF v_bad.id IS NULL THEN
    RAISE EXCEPTION 'REPAIR_ABORT: no existe la baja de esa llamada';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM contact_channel_permissions p WHERE p.contact_id = v_contact
                  AND p.channel = 'whatsapp' AND p.consent_status = 'revoked' AND p.evidence_event_id = v_bad.id) THEN
    RAISE EXCEPTION 'REPAIR_ABORT: el permiso vigente no proviene de esa baja (puede haber sido reparado o reemplazado)';
  END IF;

  -- 3. Ninguna baja real anterior o posterior en ningún canal.
  IF EXISTS (SELECT 1 FROM consent_events e WHERE e.contact_id = v_contact
              AND e.consent_status = 'revoked' AND e.id <> v_bad.id) THEN
    RAISE EXCEPTION 'REPAIR_ABORT: hay otra baja registrada para el contacto';
  END IF;

  -- 4. La llamada no contiene una petición explícita y el análisis final la resolvió como no pedida.
  IF EXISTS (SELECT 1 FROM call_events e WHERE e.call_id = v_call AND e.event_type = 'analyzed'
              AND e.payload->'analysis'->>'pidio_no_contactar' = 'true') THEN
    RAISE EXCEPTION 'REPAIR_ABORT: la llamada tiene una petición explícita de no contactar';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM call_events e WHERE e.call_id = v_call AND e.event_type = 'analyzed'
                  AND e.event_id NOT LIKE 'retell:tool:%' AND e.event_id NOT LIKE 'retell:partial:%'
                  AND e.payload->'analysis'->>'pidio_no_contactar' = 'false'
                  AND 'no_contactar' NOT IN (COALESCE(e.payload->'analysis'->>'result', ''),
                                             COALESCE(e.payload->'analysis'->>'resultado', ''))) THEN
    RAISE EXCEPTION 'REPAIR_ABORT: falta un análisis final que descarte la petición';
  END IF;

  -- 5. Restaurar el estado previo a la baja (unknown si no había otro).
  SELECT e.consent_status INTO v_prior FROM consent_events e
   WHERE e.contact_id = v_contact AND e.channel = 'whatsapp' AND e.occurred_at < v_bad.occurred_at
   ORDER BY e.occurred_at DESC, e.recorded_at DESC LIMIT 1;

  PERFORM * FROM record_contact_permission_event(
    'repair:call:' || v_call::text || ':no_contactar:misclassified_voicemail',
    v_contact, 'whatsapp', COALESCE(v_prior, 'unknown'),
    'repair_misclassified_call_analysis', NULL::uuid,
    jsonb_build_object('call_id', v_call, 'repaired_consent_event_id', v_bad.id,
      'reason', 'agent_b_voicemail_labelled_no_contactar_without_request',
      'report', 'StudyX-7602-buzon-y-baja-2026-12-17'),
    now());
END $$;

SELECT channel, consent_status, consent_source, changed_at
  FROM contact_channel_permissions WHERE contact_id = :'contact_id';

ROLLBACK;
