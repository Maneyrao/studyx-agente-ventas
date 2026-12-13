-- Keep ownership/revision changes serialized on the route while a scoped
-- ambiguous effect fences only its own contact. Anonymous legacy reservations
-- have no contact to fence and intentionally retain the line-wide safeguard.
CREATE INDEX whatsapp_uncertain_by_contact ON studyx_private.whatsapp_send_intents
  (workspace_id,waba_id,phone_number_id,contact_id) WHERE phase='uncertain';

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_send_reserve(w uuid,a text,p text,o text,v bigint,k text,c uuid,m uuid,n integer,t uuid)
 RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r studyx_private.whatsapp_routes;i studyx_private.whatsapp_send_intents;tok uuid:=gen_random_uuid();
BEGIN
 SELECT * INTO r FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p FOR UPDATE;
 IF r.workspace_id IS NULL OR r.owner<>o OR r.revision<>v OR o NOT IN ('meta','botpress') OR length(k) NOT BETWEEN 1 AND 512 THEN RETURN;END IF;
 IF c IS NULL AND m IS NOT NULL THEN SELECT contact_id INTO c FROM public.outbound_deliveries WHERE message_id=m;END IF;
 IF NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si JOIN public.workspace_contacts wc ON wc.workspace_id=si.workspace_id AND wc.contact_id=si.contact_id
 JOIN public.workspaces ws ON ws.id=wc.workspace_id WHERE si.workspace_id=w AND si.waba_id=a AND si.phone_number_id=p AND si.contact_id=c AND wc.lifecycle_status='active' AND ws.status='active') THEN RETURN;END IF;

 -- All these transitions use the same locked route row. After a process dies,
 -- mark a possibly transmitted request uncertain; the next contact can proceed.
 IF r.reservation_token IS NOT NULL AND r.owner='meta' THEN
   UPDATE studyx_private.whatsapp_send_intents intent
      SET phase=CASE WHEN intent.phase='reserved' THEN 'settled' ELSE 'uncertain' END
    WHERE intent.workspace_id=w AND intent.waba_id=a AND intent.phone_number_id=p
      AND intent.owner=o AND intent.revision=v AND intent.route_token=r.reservation_token
      AND (intent.phase='uncertain' OR
           (intent.phase IN ('reserved','sending') AND intent.lease_until<=clock_timestamp()));
   IF FOUND THEN
     UPDATE studyx_private.whatsapp_routes SET reservation_token=NULL,reservation_uncertain=false
      WHERE workspace_id=w AND waba_id=a AND phone_number_id=p RETURNING * INTO r;
   END IF;
 END IF;
 IF EXISTS (SELECT 1 FROM studyx_private.whatsapp_send_intents pending
             WHERE pending.workspace_id=w AND pending.waba_id=a AND pending.phone_number_id=p
               AND pending.contact_id=c AND pending.phase='uncertain') THEN RETURN; END IF;
 SELECT * INTO i FROM studyx_private.whatsapp_send_intents WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND logical_key=k FOR UPDATE;
 IF i.logical_key IS NOT NULL AND (i.contact_id<>c OR i.outbound_id IS DISTINCT FROM m OR i.attempt IS DISTINCT FROM n OR i.trace_id IS DISTINCT FROM t) THEN RETURN;END IF;
 IF r.reservation_token IS NOT NULL AND NOT coalesce(i.route_token=r.reservation_token AND i.phase='reserved' AND i.lease_until<=clock_timestamp(),false) THEN RETURN;END IF;
 IF i.logical_key IS NOT NULL AND i.phase IN ('sending','uncertain') THEN RETURN;END IF;
 IF m IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.outbound_deliveries od JOIN public.agent_decision_outbound_parts part ON part.message_id=od.message_id
 JOIN public.agent_decisions ad ON ad.id=part.decision_id WHERE od.message_id=m AND od.contact_id=c AND od.attempt_count=n AND ad.trace_id=t
 AND od.physical_send_state='reserved' AND od.provider_message_id IS NULL AND od.state='leased') THEN RETURN;END IF;
 UPDATE studyx_private.whatsapp_routes SET reservation_token=tok,reservation_uncertain=false WHERE workspace_id=w AND waba_id=a AND phone_number_id=p RETURNING * INTO r;
 INSERT INTO studyx_private.whatsapp_send_intents(workspace_id,waba_id,phone_number_id,logical_key,contact_id,outbound_id,attempt,trace_id,owner,revision,route_token,phase,lease_until)
 VALUES(w,a,p,k,c,m,n,t,o,v,tok,'reserved',clock_timestamp()+interval '1 minute') ON CONFLICT(workspace_id,waba_id,phone_number_id,logical_key)
 DO UPDATE SET owner=o,revision=v,route_token=tok,phase='reserved',lease_until=excluded.lease_until;
 RETURN NEXT r;
END $$;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_route_release(w uuid,a text,p text,t uuid,outcome text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  r studyx_private.whatsapp_routes;
  intent studyx_private.whatsapp_send_intents;
BEGIN
  IF outcome IS NULL OR outcome NOT IN ('confirmed','not_sent','uncertain') THEN RAISE EXCEPTION 'Invalid reservation outcome'; END IF;
  SELECT * INTO r FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO intent FROM studyx_private.whatsapp_send_intents
   WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND route_token=t FOR UPDATE;
  IF r.reservation_token IS DISTINCT FROM t OR t IS NULL THEN
    -- A late acknowledgement only settles the original token. A different
    -- contact may already hold a new line reservation at this point.
    IF intent.phase='uncertain' AND outcome='confirmed' THEN
      UPDATE studyx_private.whatsapp_send_intents SET phase='settled' WHERE route_token=t;
      RETURN true;
    END IF;
    RETURN false;
  END IF;
  UPDATE studyx_private.whatsapp_send_intents SET phase=CASE WHEN outcome='uncertain' THEN 'uncertain' ELSE 'settled' END
   WHERE route_token=t;
  IF outcome='uncertain' AND (intent.owner IS DISTINCT FROM 'meta') THEN
    UPDATE studyx_private.whatsapp_routes SET reservation_uncertain=true
     WHERE workspace_id=w AND waba_id=a AND phone_number_id=p;
  ELSE
    UPDATE studyx_private.whatsapp_routes SET reservation_token=NULL,reservation_uncertain=false
     WHERE workspace_id=w AND waba_id=a AND phone_number_id=p;
  END IF;
  RETURN true;
END $$;

-- An unscoped reservation or owner change cannot jump over an unresolved send.
-- Lock first, then read the intents in a fresh statement after any lock wait.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_route_reserve(w uuid,a text,p text,v bigint,o text)
RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
   AND revision=v AND owner=o AND o IN ('meta','botpress') AND reservation_token IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY UPDATE studyx_private.whatsapp_routes SET reservation_token=gen_random_uuid(),reservation_uncertain=false
   WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
     AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_send_intents i WHERE i.workspace_id=w AND i.waba_id=a AND i.phone_number_id=p AND i.phase='uncertain')
   RETURNING *;
END $$;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_route_change(w uuid,a text,p text,v bigint,o text)
RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r studyx_private.whatsapp_routes;
BEGIN
  PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
    AND revision=v AND reservation_token IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE studyx_private.whatsapp_routes SET owner=o,revision=revision+1
   WHERE workspace_id=w AND waba_id=a AND phone_number_id=p
     AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_send_intents i WHERE i.workspace_id=w AND i.waba_id=a AND i.phone_number_id=p AND i.phase='uncertain')
   RETURNING * INTO r;
  IF FOUND THEN
    INSERT INTO studyx_private.whatsapp_route_history(workspace_id,waba_id,phone_number_id,revision,owner) VALUES(w,a,p,r.revision,r.owner);
    RETURN NEXT r;
  END IF;
END $$;

-- Receipts may arrive before the HTTP response, or after the worker died.
CREATE INDEX whatsapp_status_callback_lookup ON studyx_private.whatsapp_webhook_inbox
  (workspace_id,business_account_id,phone_number_id,(payload->>'biz_opaque_callback_data'),(payload->>'recipient_id'))
  WHERE kind='status' AND payload ? 'biz_opaque_callback_data';

-- This function can record evidence even if the contact has since opted out.
-- Its only input is the scope and id of an already captured status; it cannot
-- create a send, consent, appointment, or entitlement.
CREATE FUNCTION studyx_private.whatsapp_recover_receipt_acceptance(w uuid,business text,phone text,capture uuid)
RETURNS TABLE (outbound_id uuid,attempt integer,trace_id uuid,provider_message_id text,managed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
#variable_conflict use_column
DECLARE e record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_send_intents i WHERE i.workspace_id=w
      AND i.waba_id=business AND i.phone_number_id=phone AND i.owner='meta'
      AND (i.phase='uncertain' OR (i.phase='sending' AND i.lease_until<=clock_timestamp()))) THEN RETURN; END IF;
  -- Same lock order as reservation/release, and a fresh snapshot after any wait.
  PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=business AND phone_number_id=phone
    AND owner='meta' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  FOR e IN
WITH candidates AS (
      SELECT i.route_token,i.revision,i.workspace_id,i.waba_id,i.phone_number_id,
        od.id AS delivery_id,od.message_id AS outbound_id,od.attempt_count AS attempt,
        coalesce(a.trace_id,i.route_token) AS trace_id,od.destination,
        coalesce(a.provider_message_id,od.provider_message_id) AS known_wamid,
        coalesce(a.started_at,d.started_at) AS started_at,
        coalesce(a.outbound_id::text,d.idempotency_key) AS callback,d.idempotency_key IS NOT NULL AS managed
      FROM studyx_private.whatsapp_send_intents i
      LEFT JOIN studyx_private.whatsapp_direct_attempts a ON a.route_token=i.route_token
        AND a.outbound_id=i.outbound_id AND a.trace_id=i.trace_id AND a.attempt=i.attempt
        AND a.workspace_id=i.workspace_id AND a.waba_id=i.waba_id AND a.phone_number_id=i.phone_number_id
      LEFT JOIN studyx_private.whatsapp_async_dispatches d ON d.route_token=i.route_token AND d.workspace_id=i.workspace_id
        AND d.contact_id=i.contact_id AND i.logical_key='async:'||d.idempotency_key
      JOIN outbound_deliveries od ON od.contact_id=i.contact_id
        AND (od.message_id=a.outbound_id OR (d.idempotency_key=od.idempotency_key AND i.outbound_id IS NULL))
      WHERE i.workspace_id=w AND i.waba_id=business AND i.phone_number_id=phone
        AND i.owner='meta' AND (i.phase='uncertain' OR (i.phase='sending' AND i.lease_until<=clock_timestamp()))
        AND od.provider='whatsapp_cloud' AND od.integration_id=i.waba_id||':'||i.phone_number_id
        AND (od.state IN ('leased','failed_retryable') OR (a.accepted_at IS NOT NULL AND od.state IN ('submitted','delivered')))
        AND (od.provider_message_id IS NULL OR od.provider_message_id=a.provider_message_id OR d.idempotency_key IS NOT NULL)
        AND ((a.attempt=od.attempt_count AND a.failed_at IS NULL AND (a.request_count=1 OR a.accepted_at IS NOT NULL))
          OR (d.request_count=1 AND NOT d.confirmed_refusal AND d.result IS NULL AND od.attempt_count=1))
    ), evidence AS (
      SELECT c.*,receipt.wamid,receipt.accepted_at
      FROM candidates c CROSS JOIN LATERAL (
        SELECT min(e.message_id) AS wamid,min(e.occurred_at) AS accepted_at
        FROM studyx_private.whatsapp_webhook_inbox e
        WHERE e.workspace_id=c.workspace_id AND e.business_account_id=c.waba_id AND e.phone_number_id=c.phone_number_id
          AND e.kind='status' AND (
            (c.known_wamid IS NULL AND e.payload ? 'biz_opaque_callback_data' AND e.payload->>'biz_opaque_callback_data'=c.callback)
            OR (c.known_wamid=e.message_id AND (NOT e.payload ? 'biz_opaque_callback_data' OR e.payload->>'biz_opaque_callback_data'=c.callback)))
          AND e.payload->>'recipient_id'=ltrim(c.destination,'+') AND e.message_id ~ '^wamid[.][!-~]+$' AND length(e.message_id)<=512
          AND e.occurred_at BETWEEN c.started_at-interval '5 minutes' AND clock_timestamp()+interval '5 minutes'
        HAVING count(DISTINCT e.message_id)=1 AND bool_or(e.status IN ('sent','delivered','read'))
          AND (capture IS NULL OR bool_or(e.id=capture))
      ) receipt
      WHERE NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_direct_attempts other
        WHERE other.workspace_id=c.workspace_id AND other.waba_id=c.waba_id AND other.phone_number_id=c.phone_number_id
          AND other.provider_message_id=receipt.wamid AND other.outbound_id<>c.outbound_id)
        AND NOT EXISTS (SELECT 1 FROM candidates other WHERE other.route_token<>c.route_token
          AND other.callback=c.callback AND ltrim(other.destination,'+')=ltrim(c.destination,'+'))
      ORDER BY c.started_at LIMIT 50
    )
    SELECT * FROM evidence
  LOOP
    IF e.managed THEN
      PERFORM 1 FROM public.outbound_deliveries od WHERE od.id=e.delivery_id AND od.message_id=e.outbound_id
        AND od.state IN ('leased','failed_retryable') AND od.provider_message_id IS NULL AND od.attempt_count=e.attempt FOR UPDATE;
      IF NOT FOUND THEN CONTINUE; END IF;
      INSERT INTO studyx_private.whatsapp_direct_attempts(outbound_id,attempt,trace_id,workspace_id,waba_id,phone_number_id,
        revision,route_token,destination,provider_message_id,accepted_at,started_at)
      VALUES(e.outbound_id,e.attempt,e.trace_id,e.workspace_id,e.waba_id,e.phone_number_id,e.revision,e.route_token,
        e.destination,e.wamid,e.accepted_at,e.started_at) ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN CONTINUE; END IF;
      UPDATE public.outbound_deliveries SET provider_message_id=e.wamid,
        physical_send_completed_at=coalesce(physical_send_completed_at,clock_timestamp()),last_error_code=NULL
        WHERE id=e.delivery_id;
      PERFORM public.apply_delivery_reconciliation(e.delivery_id,'mark_sent','WHATSAPP_SIGNED_CALLBACK');
      UPDATE studyx_private.whatsapp_async_dispatches SET settled_at=clock_timestamp(),
        result=jsonb_build_object('outcome','sent','channel','whatsapp','deliveryId',e.delivery_id,
          'providerMessageId',e.wamid,'reason',NULL)
        WHERE route_token=e.route_token AND workspace_id=w AND result IS NULL;
    ELSE
      UPDATE studyx_private.whatsapp_direct_attempts att SET accepted_at=e.accepted_at,provider_message_id=e.wamid,error_code=NULL
       WHERE att.route_token=e.route_token AND att.outbound_id=e.outbound_id AND att.attempt=e.attempt
         AND (att.provider_message_id IS NULL OR att.provider_message_id=e.wamid) AND att.failed_at IS NULL;
      IF NOT FOUND THEN CONTINUE; END IF;
    END IF;
    PERFORM studyx_private.whatsapp_route_release(w,business,phone,e.route_token,'confirmed');
    RETURN QUERY SELECT e.outbound_id,e.attempt,e.trace_id,e.wamid,e.managed;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_recover_receipt_acceptance(uuid,text,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_recover_receipt_acceptance(uuid,text,text,uuid) TO orchestrator_role,service_role;

CREATE FUNCTION studyx_private.whatsapp_uncertain_send_count(w uuid,a text,p text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT count(*)::integer FROM studyx_private.whatsapp_send_intents i WHERE i.workspace_id=w AND i.waba_id=a
    AND i.phone_number_id=p AND i.owner='meta' AND (i.phase='uncertain' OR (i.phase='sending' AND i.lease_until<now()))
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_uncertain_send_count(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_uncertain_send_count(uuid,text,text) TO orchestrator_role,service_role;
