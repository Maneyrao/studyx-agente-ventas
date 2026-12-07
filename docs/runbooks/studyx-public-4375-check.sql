-- Ejecutar con psql y -v waba_id=... -v phone_number_id=... como operador con lectura.
-- La consulta nunca modifica registros ni muestra el contenido de los mensajes.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT id AS workspace_uuid FROM public.workspaces WHERE slug='studyx' AND status='active';
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='studyx_private'
  AND table_name='whatsapp_webhook_inbox' AND column_name='public_capture') AS columna_10004,
  has_function_privilege('orchestrator_role','studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text)','EXECUTE') AS puede_tomar,
  has_function_privilege('orchestrator_role','studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text)','EXECUTE') AS puede_esperar;
SELECT r.owner,r.revision, r.reservation_token IS NOT NULL AS ocupado, r.reservation_uncertain
FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
WHERE w.slug='studyx' AND w.status='active' AND r.waba_id=:'waba_id' AND r.phone_number_id=:'phone_number_id';
SELECT i.public_capture, coalesce(j.state::text,'sin tomar') AS estado, count(*) AS cantidad
FROM studyx_private.whatsapp_webhook_inbox i JOIN public.workspaces w ON w.id=i.workspace_id
LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=i.id
WHERE w.slug='studyx' AND i.business_account_id=:'waba_id' AND i.phone_number_id=:'phone_number_id'
 AND i.kind='message' AND i.pilot_quarantined_at IS NULL AND i.pilot_eligible_at IS NOT NULL
 AND (j.state IS NULL OR j.state::text <> 'completed') GROUP BY 1,2;
COMMIT;
