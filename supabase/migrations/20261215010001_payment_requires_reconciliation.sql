-- Shared "requires reconciliation" predicate, mirroring recordPaymentEvent: the payment's own
-- superseded-intent case, or an open NEGOTIATION_REOPENED case on an ancestor of the same sale family.
-- Additive: new function only; used by the payment projection sweep and upsertVerifiedPaymentProjection.
CREATE OR REPLACE FUNCTION public.payment_requires_reconciliation_v1(p_payment uuid)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.payment_intent_supersessions s
    JOIN public.payment_reconciliation_cases c ON c.payment_id = s.payment_id
    WHERE s.payment_id = p_payment
  ) OR EXISTS (
    SELECT 1
    FROM public.payments me
    JOIN public.payments ancestor
      ON ancestor.workspace_id = me.workspace_id AND ancestor.contact_id = me.contact_id
     AND ancestor.offering_id = me.offering_id
    JOIN public.payment_reconciliation_cases c ON c.payment_id = ancestor.id AND c.status = 'open'
    JOIN public.payment_intent_supersessions s ON s.payment_id = ancestor.id AND s.reason = 'NEGOTIATION_REOPENED'
    WHERE me.id = p_payment
      AND public.sale_family_root_v1(ancestor.workspace_id, ancestor.contact_id, ancestor.source_conversation_id)
          IS NOT DISTINCT FROM public.sale_family_root_v1(me.workspace_id, me.contact_id, me.source_conversation_id)
  );
$$;
GRANT EXECUTE ON FUNCTION public.payment_requires_reconciliation_v1(uuid) TO orchestrator_role, service_role;
