-- Structured rejection evidence only; permissions are rebuilt from the next claim.
ALTER TABLE public.inbound_batches ADD COLUMN direct_recovery_feedback jsonb;
GRANT SELECT(direct_recovery_feedback),UPDATE(direct_recovery_feedback) ON public.inbound_batches TO orchestrator_role;
