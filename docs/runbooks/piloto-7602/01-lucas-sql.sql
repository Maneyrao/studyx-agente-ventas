-- REEMPLAZADO en la copia del piloto. No ejecutar ni vincular un contacto de Sigma. Ver ../activacion-7602/README.md.
\echo 'Procedimiento reemplazado. Usar activacion-7602/00-diagnostico.sql.'
\quit

-- =============================================================================
-- Piloto 7602 -- registro de la linea del piloto en la base compartida con produccion.
-- Responsable: Lucas (rol administrador/postgres; NO el rol orquestador).
-- Cuando: DESPUES de aplicar 20261217010001, 20261217010002, 20261217010003
--         (y 20261217030001 si se integra claude/hotfix-message-order).
--
-- Uso (valores reales solo en la terminal de Lucas, nunca en el repo):
--   psql "$ADMIN_DATABASE_URL" \
--     -v pilot_waba_id=<WABA del piloto, solo digitos> \
--     -v pilot_phone_number_id=<phone_number_id del piloto, empieza con 1313> \
--     [-v participant_e164=+<numero completo E.164 del 4497>] \
--     [-v workspace_slug=studyx] \
--     -f docs/runbooks/piloto-7602/01-lucas-sql.sql
--
-- Es idempotente (se puede correr dos veces). NO modifica ninguna ruta existente:
-- al final compara las rutas ajenas al piloto contra una foto tomada al inicio y
-- aborta (rollback) si algo cambio. Todo en una transaccion.
--
-- Que exige realmente el codigo (verificado):
--  1. Una fila en studyx_private.whatsapp_routes (workspace, waba, phone) con owner='meta'.
--     - Captura: eligibility.allowed exige EXISTS(route ... owner='meta')
--       src/features/messaging/adapters/postgres-whatsapp-webhook-inbox.ts:50-52. Sin ruta la
--       captura queda en cuarentena (pilot_quarantined_at) y nunca se responde.
--     - Claim: whatsapp_inbox_claim solo toma capturas con (r.owner='meta' OR kind='status')
--       supabase/migrations/20261214010001_whatsapp_system_jobs.sql:104-110,124-127.
--     - Disponibilidad: /api/ready/whatsapp exige owner='meta' y revision == EXPECTED_ROUTE_REVISION
--       src/features/observability/adapters/whatsapp-direct-readiness.ts (check direct_route).
--     - whatsapp_capture_fence hace UPDATE ingress_revision; si no hay ruta devuelve 0 sin error
--       supabase/migrations/20261206010005_whatsapp_ingress_fence.sql:10-17.
--  2. La fila debe crearse con studyx_private.whatsapp_route_create (crea tambien la fila de
--     whatsapp_route_history, "removal fails closed") supabase/migrations/20261206010001_whatsapp_route_ownership.sql:16-27.
--     No hay triggers sobre whatsapp_routes (verificado con grep CREATE TRIGGER).
--     whatsapp_route_create esta REVOKE-ado a PUBLIC/anon/authenticated y NO se concede al
--     orquestador (ibid. :122-123): por eso lo corre Lucas.
--  3. ingress_revision arranca en 0 (default, 20261206010005:3-4) y lo incrementa la captura. No se toca.
--  4. El participante NO vive en la base: es config (STUDYX_WHATSAPP_PILOT_SCOPE_JSON) y el codigo
--     lo pasa al claim como digitos (postgres-whatsapp-webhook-inbox.ts:23, postgres-whatsapp-inbox-jobs.ts:68).
--     Si participant es NULL, whatsapp_pilot_quarantine pone en cuarentena todo
--     (20261216080005_fence_denied_pilot_backlog.sql:15-18). Nada que sembrar para eso.
--  5. Identidad del participante: whatsapp_identity_resolve_incoming crea contacto+hilo+identidad
--     la primera vez, PERO si contacts.phone ya existe (p.ej. el 4497 hablo antes con produccion)
--     hace "INSERT ... ON CONFLICT DO NOTHING; IF cid IS NULL THEN RETURN" y el turno queda
--     retenido con DIRECT_IDENTITY_UNRESOLVED (20261206010001:77-100; postgres-whatsapp-direct-ingress.ts:40).
--     El bloque opcional 4 (participant_e164) enlaza ese contacto existente a la linea del piloto.
--     OJO: reutiliza el contacto de produccion (resumen, memoria, pagos). Decision del dueno.
--  6. Aislamiento por linea: whatsapp_line_owns(...) mira whatsapp_scoped_identities JOIN routes
--     con owner='meta' (20261214020002:8-27). Con la ruta del piloto creada, las filas de los
--     contactos del piloto pertenecen al piloto; el resto va al "dueno legacy" (STUDYX_LEGACY_ROUTES_OWNER).
-- =============================================================================
\set ON_ERROR_STOP on

\if :{?pilot_waba_id}
\else
  \echo 'FALTA -v pilot_waba_id=<digitos>'
  \quit
\endif
\if :{?pilot_phone_number_id}
\else
  \echo 'FALTA -v pilot_phone_number_id=<digitos>'
  \quit
\endif
\if :{?workspace_slug}
\else
  \set workspace_slug studyx
\endif
\if :{?participant_e164}
\else
  \set participant_e164 ''
\endif

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Parametros disponibles para los bloques DO (psql no interpola dentro de $$...$$).
SELECT set_config('pilot.waba', :'pilot_waba_id', true) AS c1,
       set_config('pilot.phone', :'pilot_phone_number_id', true) AS c2,
       set_config('pilot.slug', :'workspace_slug', true) AS c3,
       set_config('pilot.participant', :'participant_e164', true) AS c4 \gset ignore_

-- ---------------------------------------------------------------------------
-- 1. Guardas: formato, migraciones aplicadas, workspace activo, sin choque con otra linea.
-- ---------------------------------------------------------------------------
DO $$
DECLARE w uuid; a text := current_setting('pilot.waba'); p text := current_setting('pilot.phone');
        part text := current_setting('pilot.participant');
BEGIN
  -- Mismos CHECK que la tabla (20261206010001:3-5).
  IF a !~ '^[0-9]{1,32}$' OR p !~ '^[0-9]{1,32}$' THEN RAISE EXCEPTION 'PILOT_IDS_INVALID: solo digitos'; END IF;
  IF part <> '' AND part !~ '^\+[1-9][0-9]{7,14}$' THEN RAISE EXCEPTION 'PARTICIPANT_INVALID: usar E.164 completo con +'; END IF;
  -- Schema-gate del codigo: sin estas migraciones el piloto no arranca (required-schema.ts / readiness).
  IF to_regprocedure('studyx_private.whatsapp_route_create(uuid,text,text,text)') IS NULL
     OR to_regprocedure('studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text,boolean,integer)') IS NULL
     OR to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NULL
     OR to_regprocedure('studyx_private.whatsapp_direct_claim_owner_alive(text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRATIONS_MISSING: aplicar 20261217010001..010003 antes de este SQL';
  END IF;
  SELECT id INTO w FROM public.workspaces WHERE slug = current_setting('pilot.slug') AND status = 'active';
  IF w IS NULL THEN RAISE EXCEPTION 'WORKSPACE_NOT_FOUND_OR_INACTIVE'; END IF;
  -- Un phone_number_id pertenece a una sola WABA/workspace: si ya esta registrado con otra, es un error de tipeo
  -- (p.ej. el de produccion). Reintentar con el mismo par es el caso idempotente y pasa.
  IF EXISTS (SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.phone_number_id = p
             AND (r.waba_id <> a OR r.workspace_id <> w)) THEN
    RAISE EXCEPTION 'PHONE_NUMBER_ID_ALREADY_ROUTED_ELSEWHERE';
  END IF;
  IF EXISTS (SELECT 1 FROM studyx_private.whatsapp_route_history h WHERE h.phone_number_id = p
             AND (h.waba_id <> a OR h.workspace_id <> w)) THEN
    RAISE EXCEPTION 'PHONE_NUMBER_ID_HISTORY_ELSEWHERE';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Foto de las rutas que NO son del piloto (para probar al final que no se tocaron).
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE pilot_other_routes ON COMMIT DROP AS
SELECT workspace_id, waba_id, phone_number_id, owner, revision, ingress_revision,
       reservation_token, reservation_uncertain
FROM studyx_private.whatsapp_routes
WHERE NOT (waba_id = current_setting('pilot.waba') AND phone_number_id = current_setting('pilot.phone'));

-- ---------------------------------------------------------------------------
-- 3. Ruta del piloto: owner 'meta' (revision 1 si es nueva). Crea tambien route_history.
--    Idempotente: ON CONFLICT DO NOTHING / history-guard dentro de la funcion (20261206010001:16-27);
--    la segunda corrida no devuelve filas y no cambia nada.
-- ---------------------------------------------------------------------------
SELECT 'ruta creada' AS accion, c.workspace_id, c.waba_id, c.phone_number_id, c.owner, c.revision
FROM public.workspaces w
CROSS JOIN LATERAL studyx_private.whatsapp_route_create(w.id, :'pilot_waba_id', :'pilot_phone_number_id', 'meta') c
WHERE w.slug = :'workspace_slug' AND w.status = 'active';

-- ---------------------------------------------------------------------------
-- 4. OPCIONAL (solo si se paso -v participant_e164): enlazar un contacto YA existente con ese
--    telefono a la linea del piloto. Replica lo que hace whatsapp_identity_resolve_incoming para un
--    contacto nuevo (hilo whatsapp_cloud + identidad con ruta), 20261206010001:88-97.
--    Si el contacto no existe NO se crea nada: la primera captura lo crea el propio codigo.
--    Si el contacto esta bloqueado/inactivo/borrado el codigo lo seguira rechazando (:98-101); no se fuerza.
-- ---------------------------------------------------------------------------
INSERT INTO public.workspace_contacts (workspace_id, contact_id, source_channel)
SELECT w.id, c.id, 'whatsapp'
FROM public.workspaces w JOIN public.contacts c ON c.phone = :'participant_e164'
WHERE :'participant_e164' <> '' AND w.slug = :'workspace_slug' AND w.status = 'active'
ON CONFLICT (workspace_id, contact_id) DO NOTHING;

INSERT INTO public.channel_threads (contact_id, provider, integration_id, channel, external_conversation_id, metadata)
SELECT c.id, 'whatsapp_cloud', :'pilot_waba_id' || ':' || :'pilot_phone_number_id', 'whatsapp',
       ltrim(c.phone, '+'),
       jsonb_build_object('workspace_id', w.id, 'business_account_id', :'pilot_waba_id',
                          'bot_phone_number_id', :'pilot_phone_number_id', 'external_user_id', ltrim(c.phone, '+'))
FROM public.workspaces w JOIN public.contacts c ON c.phone = :'participant_e164'
WHERE :'participant_e164' <> '' AND w.slug = :'workspace_slug' AND w.status = 'active'
ON CONFLICT (provider, integration_id, external_conversation_id) DO NOTHING;

INSERT INTO studyx_private.whatsapp_scoped_identities
  (workspace_id, waba_id, phone_number_id, sender_id, contact_id, canonical_thread_id)
SELECT w.id, :'pilot_waba_id', :'pilot_phone_number_id', ltrim(c.phone, '+'), c.id, t.id
FROM public.workspaces w
JOIN public.contacts c ON c.phone = :'participant_e164'
JOIN public.channel_threads t ON t.contact_id = c.id AND t.provider = 'whatsapp_cloud'
  AND t.integration_id = :'pilot_waba_id' || ':' || :'pilot_phone_number_id'
  AND t.external_conversation_id = ltrim(c.phone, '+')
WHERE :'participant_e164' <> '' AND w.slug = :'workspace_slug' AND w.status = 'active'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. Aserciones finales (cualquier fallo aborta y revierte todo).
-- ---------------------------------------------------------------------------
DO $$
DECLARE r studyx_private.whatsapp_routes;
BEGIN
  SELECT * INTO r FROM studyx_private.whatsapp_routes
   WHERE waba_id = current_setting('pilot.waba') AND phone_number_id = current_setting('pilot.phone');
  IF r.workspace_id IS NULL THEN RAISE EXCEPTION 'ASSERT: la ruta del piloto no existe (historial previo sin ruta?)'; END IF;
  IF r.owner <> 'meta' THEN RAISE EXCEPTION 'ASSERT: la ruta del piloto existe pero owner=% (no se cambia aqui)', r.owner; END IF;
  IF r.reservation_token IS NOT NULL THEN RAISE EXCEPTION 'ASSERT: la ruta del piloto tiene una reserva abierta'; END IF;
  IF NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_route_history h WHERE h.workspace_id = r.workspace_id
       AND h.waba_id = r.waba_id AND h.phone_number_id = r.phone_number_id AND h.revision = r.revision AND h.owner = r.owner) THEN
    RAISE EXCEPTION 'ASSERT: falta la fila de route_history para la revision vigente';
  END IF;
  -- Ninguna ruta ajena cambio (produccion intacta).
  IF EXISTS (
    (SELECT * FROM pilot_other_routes
     EXCEPT SELECT workspace_id, waba_id, phone_number_id, owner, revision, ingress_revision, reservation_token, reservation_uncertain
            FROM studyx_private.whatsapp_routes)
    UNION ALL
    (SELECT workspace_id, waba_id, phone_number_id, owner, revision, ingress_revision, reservation_token, reservation_uncertain
       FROM studyx_private.whatsapp_routes
       WHERE NOT (waba_id = current_setting('pilot.waba') AND phone_number_id = current_setting('pilot.phone'))
     EXCEPT SELECT * FROM pilot_other_routes)
  ) THEN
    RAISE EXCEPTION 'ASSERT: una ruta ajena al piloto cambio; revertido';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Verificacion (solo lectura). Copiar a 02-vercel-env.md: workspaceId y revision.
-- ---------------------------------------------------------------------------
\echo '--- A. Rutas (la del piloto debe ser meta; la de produccion no cambia) ---'
SELECT (r.phone_number_id = :'pilot_phone_number_id') AS es_piloto, r.workspace_id AS workspace_uuid_para_scope_json,
       r.waba_id, r.phone_number_id, r.owner, r.revision AS revision_para_EXPECTED_ROUTE_REVISION,
       r.ingress_revision, r.reservation_token IS NOT NULL AS ocupada
FROM studyx_private.whatsapp_routes r ORDER BY es_piloto DESC, r.phone_number_id;
\echo '--- B. Historial de la ruta del piloto ---'
SELECT revision, owner, created_at FROM studyx_private.whatsapp_route_history
WHERE waba_id = :'pilot_waba_id' AND phone_number_id = :'pilot_phone_number_id' ORDER BY revision;
\echo '--- C. Identidad del participante en la linea del piloto (0 filas = la creara la primera captura, salvo que el contacto ya exista y no se paso participant_e164) ---'
SELECT si.sender_id IS NOT NULL AS enlazado, wc.lifecycle_status AS workspace_contact, c.status AS contacto, c.lifecycle_status, (c.deleted_at IS NOT NULL) AS borrado
FROM studyx_private.whatsapp_scoped_identities si
JOIN public.contacts c ON c.id = si.contact_id
JOIN public.workspace_contacts wc ON wc.workspace_id = si.workspace_id AND wc.contact_id = si.contact_id
WHERE si.waba_id = :'pilot_waba_id' AND si.phone_number_id = :'pilot_phone_number_id';
\echo '--- D. Capturas del piloto hasta ahora (esperado antes de probar: ninguna) ---'
SELECT kind, (pilot_eligible_at IS NOT NULL) AS elegible, (pilot_quarantined_at IS NOT NULL) AS cuarentena, count(*)
FROM studyx_private.whatsapp_webhook_inbox
WHERE business_account_id = :'pilot_waba_id' AND phone_number_id = :'pilot_phone_number_id'
GROUP BY 1,2,3;

COMMIT;
