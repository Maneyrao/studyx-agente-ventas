-- Preserve claim/send evidence; valid waits have a separate failure budget.
ALTER TABLE studyx_private.whatsapp_inbox_jobs
  ADD COLUMN failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  ADD COLUMN last_reason_code text,
  ADD COLUMN settlement_kind text CHECK (settlement_kind IN
    ('completed','waiting','superseded','quarantined','held','failed_transient','failed_final')),
  ADD COLUMN settled_at timestamptz;

-- physical_send_state is a positive safety fence, not a delivery result. Never erase it.
ALTER TABLE public.outbound_deliveries ADD COLUMN physical_send_completed_at timestamptz;
COMMENT ON COLUMN public.outbound_deliveries.physical_send_completed_at IS
  'Exact provider acceptance or confirmed refusal recorded; does not authorize resend. physical_send_state remains historical evidence.';

CREATE FUNCTION studyx_private.whatsapp_inbox_settle_result(capture uuid,claim_token uuid,success boolean,
  retry_ms integer,held boolean,decision uuid,reason text,classification text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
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
 UPDATE studyx_private.whatsapp_inbox_jobs j SET
  state=CASE WHEN success THEN 'completed' WHEN held THEN 'held' WHEN retry_ms>0 THEN 'pending'
    WHEN j.failure_count+1>=8 THEN 'dead' ELSE 'pending' END,
  failure_count=j.failure_count+CASE WHEN NOT success AND NOT held AND retry_ms<=0 THEN 1 ELSE 0 END,
  decision_id=coalesce(decision,j.decision_id),last_reason_code=reason,
  settlement_kind=coalesce(classification,CASE WHEN success THEN 'completed' WHEN held THEN 'held' WHEN retry_ms>0 THEN 'waiting'
    WHEN j.failure_count+1>=8 THEN 'failed_final' ELSE 'failed_transient' END),
  settled_at=clock_timestamp(),
  next_attempt_at=clock_timestamp()+make_interval(secs=>CASE WHEN retry_ms>0 THEN greatest(1,least(retry_ms,300000))/1000.0
    ELSE least(300,power(2,least(j.failure_count+1,8))::integer) END),lease_until=NULL,token=NULL
 WHERE j.capture_id=capture AND j.token=claim_token AND j.state='leased' AND j.lease_until>clock_timestamp();
 RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_settle(capture uuid,claim_token uuid,success boolean,retry_ms integer,held boolean)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT studyx_private.whatsapp_inbox_settle_result(capture,claim_token,success,retry_ms,held,NULL,NULL,NULL)
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_settle_result(uuid,uuid,boolean,integer,boolean,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_settle_result(uuid,uuid,boolean,integer,boolean,uuid,text,text) TO orchestrator_role;

CREATE FUNCTION studyx_private.whatsapp_capture_ingestible(capture uuid,w uuid,a text,p text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox e
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE e.id=capture AND e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND r.owner='meta'
   AND e.kind='message' AND e.pilot_eligible_at IS NOT NULL AND e.pilot_quarantined_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=e.id AND j.state IN ('dead','held')))
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_capture_ingestible(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_capture_ingestible(uuid,uuid,text,text) TO orchestrator_role;

-- Called only after the existing operator repair validates exact batch, contact, freshness and financial-safe ownership.
CREATE FUNCTION studyx_private.whatsapp_reopen_batch_jobs(batch uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed integer;
BEGIN
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='pending',failure_count=0,token=NULL,lease_until=NULL,
   next_attempt_at=clock_timestamp(),last_reason_code='MANUAL_BATCH_REOPENED',settlement_kind='waiting',settled_at=clock_timestamp()
 FROM studyx_private.whatsapp_webhook_inbox e JOIN studyx_private.whatsapp_routes r
   ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 JOIN public.inbound_batches b ON b.id=e.direct_batch_id
 WHERE e.id=j.capture_id AND e.direct_batch_id=batch AND e.kind='message' AND r.owner='meta'
   AND e.pilot_quarantined_at IS NULL AND e.pilot_eligible_at IS NOT NULL AND j.state IN ('dead','held')
   AND b.state='waiting' AND b.last_error_code='AGENT_A_MANUAL_REPLAY_PENDING'
   AND NOT EXISTS(SELECT 1 FROM public.agent_decisions d JOIN public.messages m ON m.id=d.turn_id WHERE m.batch_id=b.id)
   AND NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_webhook_inbox newer WHERE newer.kind='message'
     AND newer.workspace_id=e.workspace_id AND newer.business_account_id=e.business_account_id AND newer.phone_number_id=e.phone_number_id
     AND newer.payload#>>'{message,from}'=e.payload#>>'{message,from}' AND newer.direct_batch_id IS DISTINCT FROM b.id
     AND (newer.occurred_at,newer.received_at)>(e.occurred_at,e.received_at));
 GET DIAGNOSTICS changed=ROW_COUNT;
 RETURN changed;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_reopen_batch_jobs(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_reopen_batch_jobs(uuid) TO orchestrator_role;
