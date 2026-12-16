-- Solo lectura, sin datos de clientes. Usar en el mismo proyecto y rama que Sigma.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '6s';
SET LOCAL lock_timeout = '750ms';
WITH funcs AS (
 SELECT p.oid FROM unnest(ARRAY['public.claim_inbound_batch_v2(uuid,text,integer)','studyx_private.whatsapp_direct_claim_owner_alive(text)','studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)','studyx_private.turn_attempt_diagnostics_purge(integer,integer)']) f(sig) LEFT JOIN pg_proc p ON p.oid=to_regprocedure(f.sig)
), w AS (SELECT id FROM public.workspaces WHERE slug='studyx' AND status='active'),
r AS (SELECT x.* FROM studyx_private.whatsapp_routes x JOIN w ON w.id=x.workspace_id WHERE x.phone_number_id='1313661885166209' AND x.waba_id='1587924856341647'),
dev AS (SELECT oid FROM pg_roles WHERE rolname='thiago_dev')
SELECT (SELECT id FROM w) AS workspace_id,
(SELECT coalesce(string_agg(version,', ' ORDER BY version),'-') FROM supabase_migrations.schema_migrations
 WHERE version IN ('20261217010001','20261217010002','20261217010003','20261217030001')) AS versions_seen,
to_regclass('studyx_private.turn_attempt_diagnostics') IS NOT NULL AS diagnostics,
(SELECT owner FROM r) AS pilot_owner,(SELECT revision FROM r) AS pilot_revision,
(SELECT count(*) FROM studyx_private.whatsapp_scoped_identities WHERE phone_number_id='1313661885166209') AS pilot_identities,
EXISTS(SELECT FROM studyx_private.whatsapp_scoped_identities i JOIN r USING(workspace_id,waba_id,phone_number_id)
 WHERE i.contact_id='a43d0251-56d9-4251-8ea1-969a0efd9454' AND i.canonical_thread_id='62f34a98-6439-459d-a803-aaf0b932e67b') AS private_binding,
(SELECT pg_has_role(dev.oid,'orchestrator_role','USAGE') FROM dev) AS inherits_role,
(SELECT count(*) FROM funcs,dev WHERE funcs.oid IS NOT NULL AND has_function_privilege(dev.oid,funcs.oid,'EXECUTE')) AS permitted_v2_of_4,
(SELECT string_agg(t,', ') FROM dev, unnest(ARRAY['studyx_private.whatsapp_routes','studyx_private.whatsapp_scoped_identities','public.contacts','public.workspace_contacts','public.channel_threads','public.conversations','public.payments','public.call_sessions']) t
 WHERE NOT has_table_privilege(dev.oid,t,'SELECT')) AS missing_select;
ROLLBACK;
