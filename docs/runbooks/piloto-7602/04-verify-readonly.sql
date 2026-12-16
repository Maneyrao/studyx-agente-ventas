-- Piloto 7602 -- consultas de SOLO LECTURA para verificar la prueba. No devuelve telefonos ni cuerpos.
-- psql "$READONLY_DATABASE_URL" -v pilot_waba_id=<...> -v pilot_phone_number_id=<...> \
--      -v prod_phone_number_id=<phone_number_id de produccion> -f docs/runbooks/piloto-7602/04-verify-readonly.sql
\set ON_ERROR_STOP on
BEGIN READ ONLY;
\echo '--- 1. Ruta del piloto y de produccion (revision de produccion no debe cambiar entre antes/despues) ---'
SELECT phone_number_id, owner, revision, ingress_revision AS capturas_entrantes, reservation_token IS NOT NULL AS ocupada, reservation_uncertain
FROM studyx_private.whatsapp_routes WHERE phone_number_id IN (:'pilot_phone_number_id', :'prod_phone_number_id');
\echo '--- 2. Capturas del piloto: la del 4497 debe ser elegible=t, cuarentena vacia, job completed; la de otro numero elegible=f con PILOT_CAPTURE_SCOPE y sin job ---'
SELECT e.kind, e.received_at, (e.pilot_eligible_at IS NOT NULL) AS elegible, e.pilot_quarantine_reason AS cuarentena,
       coalesce(j.state, 'sin job') AS job, j.attempts, j.settlement_kind
FROM studyx_private.whatsapp_webhook_inbox e LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id = e.id
WHERE e.business_account_id = :'pilot_waba_id' AND e.phone_number_id = :'pilot_phone_number_id'
ORDER BY e.received_at DESC LIMIT 20;
\echo '--- 3. Respuestas salientes de la conversacion del piloto (esperado tras "hola": una fila con provider_message_id=t) ---'
SELECT od.created_at, od.state, od.physical_send_state, od.attempt_count, (od.provider_message_id IS NOT NULL) AS tiene_id_meta
FROM public.outbound_deliveries od
JOIN public.conversations c ON c.id = od.conversation_id
JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id = c.channel_thread_id AND si.contact_id = c.contact_id
WHERE si.waba_id = :'pilot_waba_id' AND si.phone_number_id = :'pilot_phone_number_id'
ORDER BY od.created_at DESC LIMIT 10;
\echo '--- 4. Intentos de envio de la ruta (phase confirmed = enviado; uncertain/abandoned = investigar) ---'
SELECT created_at, phase, owner, revision FROM studyx_private.whatsapp_send_intents
WHERE waba_id = :'pilot_waba_id' AND phone_number_id = :'pilot_phone_number_id' ORDER BY created_at DESC LIMIT 10;
\echo '--- 5. Aislamiento: capturas de la linea de PRODUCCION en la ultima hora. Anotar antes y despues de la prueba: el piloto no debe sumar filas aqui (solo cuentan las que Meta mande a produccion) ---'
SELECT kind, (pilot_eligible_at IS NOT NULL) AS elegible, count(*) FROM studyx_private.whatsapp_webhook_inbox
WHERE phone_number_id = :'prod_phone_number_id' AND received_at > now() - interval '1 hour' GROUP BY 1,2;
ROLLBACK;
