-- C-07 / C-06: post-sale notifications that cannot be resolved by the sender get a reconciler and consultable terminal states.
-- Additive: new statuses and a nullable column. Code N-1 keeps working against this schema.
BEGIN;
ALTER TABLE public.post_sale_notifications DROP CONSTRAINT post_sale_notifications_status_check;
ALTER TABLE public.post_sale_notifications ADD CONSTRAINT post_sale_notifications_status_check
  CHECK (status IN ('pending', 'dispatched', 'processing', 'queued', 'sent', 'ambiguous', 'dead_letter', 'cancelled',
    'needs_review', 'needs_template'));

-- When the row entered `ambiguous`. Stamped by trigger so every writer (including N-1 code) is covered.
ALTER TABLE public.post_sale_notifications ADD COLUMN IF NOT EXISTS ambiguous_at timestamptz;
UPDATE public.post_sale_notifications SET ambiguous_at = coalesce(lease_until, created_at)
  WHERE status = 'ambiguous' AND ambiguous_at IS NULL;

CREATE FUNCTION studyx_private.post_sale_stamp_ambiguous() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 NEW.ambiguous_at := now();
 RETURN NEW;
END $$;
CREATE TRIGGER post_sale_stamp_ambiguous BEFORE UPDATE OF status ON public.post_sale_notifications
 FOR EACH ROW WHEN (NEW.status = 'ambiguous' AND OLD.status IS DISTINCT FROM 'ambiguous')
 EXECUTE FUNCTION studyx_private.post_sale_stamp_ambiguous();

-- Resolves `ambiguous` rows older than p_min_age. Credentials must never go out twice, so a row is touched only when
-- (a) no sender can still hold it (lease expired) and (b) the evidence is decisive:
--   evidence of a send            -> sent
--   proof the send never started  -> queued (a live lane job still owns it) or pending; the dispatch ledger
--                                    (request_count=0, no result, no outbound_delivery) fences a second send
--   anything else                 -> needs_review (terminal, consultable)
-- Row locks (FOR UPDATE SKIP LOCKED) plus the status re-check make the transition a compare-and-set.
CREATE FUNCTION studyx_private.post_sale_reconcile_ambiguous(p_min_age interval DEFAULT interval '10 minutes')
RETURNS TABLE(notification_id uuid, payment_id uuid, kind text, outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r record; d record; od record; v_key text; v_msg text; v_live boolean;
BEGIN
 FOR r IN
  SELECT n.id, n.payment_id AS pid, n.kind AS nkind, n.claim_token, p.workspace_id, p.contact_id
  FROM public.post_sale_notifications n JOIN public.payments p ON p.id = n.payment_id
  WHERE n.status = 'ambiguous' AND n.pilot_quarantined_at IS NULL
    AND coalesce(n.ambiguous_at, n.created_at) < now() - p_min_age
    AND (n.lease_until IS NULL OR n.lease_until < now())
  ORDER BY n.created_at LIMIT 50
  FOR UPDATE OF n SKIP LOCKED
 LOOP
  v_key := 'post-sale:' || r.pid || ':' || r.nkind;
  SELECT a.result, a.request_count INTO d FROM studyx_private.whatsapp_async_dispatches a
    WHERE a.workspace_id = r.workspace_id AND a.contact_id = r.contact_id AND a.idempotency_key = v_key;
  SELECT o.provider_message_id, o.state INTO od FROM public.outbound_deliveries o
    WHERE o.contact_id = r.contact_id AND o.idempotency_key = v_key AND o.channel = 'whatsapp'
    ORDER BY (o.provider_message_id IS NOT NULL) DESC LIMIT 1;
  v_msg := NULL;
  IF d.result IS NOT NULL AND d.result->>'outcome' = 'sent' THEN
    v_msg := coalesce(d.result->>'providerMessageId', od.provider_message_id);
    UPDATE public.post_sale_notifications n SET status = 'sent', provider_message_id = coalesce(v_msg, n.provider_message_id),
      sent_at = coalesce(n.sent_at, now()), last_error_code = NULL, lease_until = NULL
      WHERE n.id = r.id AND n.status = 'ambiguous';
    outcome := 'sent';
  ELSIF od.provider_message_id IS NOT NULL AND od.state IN ('submitted', 'delivered') THEN
    UPDATE public.post_sale_notifications n SET status = 'sent', provider_message_id = od.provider_message_id,
      sent_at = coalesce(n.sent_at, now()), last_error_code = NULL, lease_until = NULL
      WHERE n.id = r.id AND n.status = 'ambiguous';
    outcome := 'sent';
  ELSIF (d IS NULL OR (d.request_count = 0 AND d.result IS NULL)) AND od IS NULL THEN
    SELECT EXISTS (SELECT 1 FROM studyx_private.whatsapp_system_jobs s
      WHERE s.kind = 'post_sale' AND s.ledger_id = r.id AND s.state IN ('pending', 'leased', 'held')
        AND s.payload->>'claim_token' = r.claim_token::text) INTO v_live;
    IF v_live THEN
      UPDATE public.post_sale_notifications n SET status = 'queued', lease_until = NULL, last_error_code = 'RECONCILED_NEVER_SENT'
        WHERE n.id = r.id AND n.status = 'ambiguous';
      outcome := 'queued';
    ELSE
      UPDATE public.post_sale_notifications n SET status = 'pending', claim_token = NULL, lease_until = NULL, prepared_narrative = NULL,
        available_at = now(), dispatch_attempts = greatest(n.dispatch_attempts - 1, 0), last_error_code = 'RECONCILED_NEVER_SENT'
        WHERE n.id = r.id AND n.status = 'ambiguous';
      outcome := 'pending';
    END IF;
  ELSE
    UPDATE public.post_sale_notifications n SET status = 'needs_review', lease_until = NULL, last_error_code = 'SEND_OUTCOME_UNKNOWN'
      WHERE n.id = r.id AND n.status = 'ambiguous';
    outcome := 'needs_review';
  END IF;
  notification_id := r.id; payment_id := r.pid; kind := r.nkind;
  RETURN NEXT;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION studyx_private.post_sale_reconcile_ambiguous(interval) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.post_sale_reconcile_ambiguous(interval) TO orchestrator_role,service_role;
COMMIT;
