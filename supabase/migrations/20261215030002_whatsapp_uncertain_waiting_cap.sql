-- C-08: a turn that finds its own contact's send unconfirmed waits (bounded) instead of being held for good, and a timed-out
-- send leaves a queryable mark on its job. C-09: waits caused by our own deadline or a database outage are not failures,
-- bounded by capture age. Nothing here resends: the original delivery stays dead_letter.
-- Both functions are redefined from their current definitions (20261208010001 and 20261213010003).
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_settle_result(capture uuid,claim_token uuid,success boolean,
  retry_ms integer,held boolean,decision uuid,reason text,classification text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE eff_held boolean:=held; eff_retry integer:=retry_ms; eff_class text:=classification; capture_age interval;
BEGIN
 IF reason IS NOT NULL AND (length(reason)>120 OR reason !~ '^[A-Z][A-Z0-9_:]*$') THEN
  RAISE EXCEPTION 'INVALID_REASON_CODE';
 END IF;
 IF classification IS NOT NULL AND classification NOT IN
  ('completed','waiting','superseded','quarantined','held','failed_transient','failed_final') THEN
  RAISE EXCEPTION 'INVALID_SETTLEMENT_KIND';
 END IF;
 IF decision IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
   JOIN public.agent_decisions d ON d.id=decision JOIN public.messages m ON m.id=d.turn_id
   JOIN public.conversations c ON c.id=m.conversation_id AND c.contact_id=m.contact_id
   JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
     AND si.workspace_id=e.workspace_id AND si.waba_id=e.business_account_id AND si.phone_number_id=e.phone_number_id
   WHERE e.id=capture AND (m.batch_id=e.direct_batch_id OR (e.kind='status' AND EXISTS (
     SELECT 1 FROM studyx_private.whatsapp_direct_attempts a JOIN public.agent_decision_outbound_parts p ON p.message_id=a.outbound_id
     WHERE p.decision_id=d.id AND a.provider_message_id=e.message_id AND a.workspace_id=e.workspace_id
       AND a.waba_id=e.business_account_id AND a.phone_number_id=e.phone_number_id
       AND regexp_replace(a.destination,'^\+','')=e.payload->>'recipient_id')))
 ) THEN RAISE EXCEPTION 'DECISION_SCOPE_MISMATCH'; END IF;
 -- A wait is not a failure, but it must not last forever. A turn waiting on its own contact's unconfirmed send gives up
 -- (held, queryable by last_reason_code) 15 minutes after capture, past the 10-minute send timeout. A wait caused by our own
 -- deadline or a database outage is not counted as a failure either, until the capture is 30 minutes old: from then on it
 -- counts like any failure and the job reaches `dead` instead of looping.
 IF NOT success AND NOT held AND retry_ms>0 AND reason IN ('WHATSAPP_CONTACT_SEND_UNCERTAIN','WHATSAPP_JOB_DEADLINE','ORCHESTRATOR_DATABASE_UNAVAILABLE') THEN
  SELECT clock_timestamp()-e.received_at INTO capture_age FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=capture;
  IF reason='WHATSAPP_CONTACT_SEND_UNCERTAIN' AND capture_age>interval '15 minutes' THEN eff_held:=true; eff_class:='held';
  ELSIF reason<>'WHATSAPP_CONTACT_SEND_UNCERTAIN' AND capture_age>interval '30 minutes' THEN eff_retry:=0; eff_class:=NULL; END IF;
 END IF;
 UPDATE studyx_private.whatsapp_inbox_jobs j SET
  state=CASE WHEN success THEN 'completed' WHEN eff_held THEN 'held' WHEN eff_retry>0 THEN 'pending'
    WHEN j.failure_count+1>=8 THEN 'dead' ELSE 'pending' END,
  failure_count=j.failure_count+CASE WHEN NOT success AND NOT eff_held AND eff_retry<=0 THEN 1 ELSE 0 END,
  decision_id=coalesce(decision,j.decision_id),last_reason_code=reason,
  settlement_kind=coalesce(eff_class,CASE WHEN success THEN 'completed' WHEN eff_held THEN 'held' WHEN eff_retry>0 THEN 'waiting'
    WHEN j.failure_count+1>=8 THEN 'failed_final' ELSE 'failed_transient' END),
  settled_at=clock_timestamp(),
  next_attempt_at=clock_timestamp()+make_interval(secs=>CASE WHEN eff_retry>0 THEN greatest(1,least(eff_retry,300000))/1000.0
    ELSE least(300,power(2,least(j.failure_count+1,8))::integer) END),lease_until=NULL,token=NULL
 WHERE j.capture_id=capture AND j.token=claim_token AND j.state='leased' AND j.lease_until>clock_timestamp();
 RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_abandon_stale_uncertain(w uuid,a text,p text,c uuid DEFAULT NULL)
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r record;ids uuid[]:='{}';d uuid;
BEGIN
  FOR r IN
    UPDATE studyx_private.whatsapp_send_intents i SET phase='abandoned'
     WHERE i.workspace_id=w AND i.waba_id=a AND i.phone_number_id=p AND i.phase='uncertain'
       AND i.lease_until<=clock_timestamp()-interval '10 minutes' AND (c IS NULL OR i.contact_id=c)
    RETURNING i.contact_id,i.outbound_id,i.logical_key,i.route_token
  LOOP
    FOR d IN
      UPDATE public.outbound_deliveries od SET state='dead_letter',lease_until=NULL,leased_by=NULL,
             last_error_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT',
             physical_send_completed_at=coalesce(od.physical_send_completed_at,clock_timestamp())
       WHERE od.contact_id=r.contact_id AND od.provider_message_id IS NULL AND od.state IN ('leased','failed_retryable')
         AND (od.message_id=r.outbound_id OR (r.outbound_id IS NULL AND EXISTS(
              SELECT 1 FROM studyx_private.whatsapp_async_dispatches ad WHERE ad.route_token=r.route_token
                AND ad.idempotency_key=od.idempotency_key AND r.logical_key='async:'||ad.idempotency_key)))
      RETURNING od.id
    LOOP
      UPDATE public.outbox_events SET state='dead_letter',lease_until=NULL,leased_by=NULL,last_error_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'
       WHERE delivery_id=d AND state IN ('pending','leased','failed_retryable');
      -- Queryable mark on the turn job that produced the send; settlement_kind keeps its CHECK-constrained value.
      UPDATE studyx_private.whatsapp_inbox_jobs j SET last_reason_code='WHATSAPP_SEND_UNCONFIRMED_TIMEOUT'
       WHERE j.decision_id IN (SELECT part.decision_id FROM public.agent_decision_outbound_parts part
         JOIN public.outbound_deliveries od2 ON od2.message_id=part.message_id WHERE od2.id=d);
      ids:=ids||d;
    END LOOP;
  END LOOP;
  RETURN ids;
END $$;
