-- SEPARATE PRODUCTION-REVIEW MIGRATION (changes an existing object; apply only after Lucas's review).
-- Hardens public.payment_requires_reconciliation_v1(uuid) from 20261215010001 without touching its logic:
--  * fixes search_path (was unset) to pg_catalog, public;
--  * removes the default PUBLIC execute and anon/authenticated access (PostgREST RPC exposure);
--  * keeps EXECUTE for orchestrator_role and service_role, the only callers.
-- The function is SECURITY INVOKER (not DEFINER) and its body is fully schema-qualified; both stay as they are.
BEGIN;
ALTER FUNCTION public.payment_requires_reconciliation_v1(uuid) SET search_path = pg_catalog, public;
REVOKE ALL ON FUNCTION public.payment_requires_reconciliation_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.payment_requires_reconciliation_v1(uuid) TO orchestrator_role, service_role;
-- Hosted Supabase can grant these two API roles EXECUTE directly. A revoke
-- from PUBLIC alone in 20261217030001 does not remove those direct grants.
REVOKE EXECUTE ON FUNCTION public.agent_intervention_inbound_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_intervention_inbound_v1(uuid) TO orchestrator_role, service_role;
COMMIT;
