ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN direct_batch_id uuid REFERENCES public.inbound_batches(id);
GRANT UPDATE(direct_batch_id) ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;
CREATE TABLE studyx_private.whatsapp_inbox_jobs (
 capture_id uuid PRIMARY KEY REFERENCES studyx_private.whatsapp_webhook_inbox(id),
 chat_key text NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','leased','completed','dead','held')),
 token uuid, worker_id text, lease_until timestamptz, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0, decision_id uuid
);
CREATE INDEX whatsapp_inbox_jobs_due ON studyx_private.whatsapp_inbox_jobs(next_attempt_at) WHERE state IN ('pending','leased');
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_claim(worker text, lease_ms integer,scope_workspace uuid,scope_waba text,scope_phone text)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE candidate record; claimed studyx_private.whatsapp_inbox_jobs; route studyx_private.whatsapp_routes;
BEGIN
 INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key)
 SELECT e.id, e.workspace_id::text||':'||e.business_account_id||':'||e.phone_number_id||':'||
   coalesce(e.payload #>> '{message,from}',e.payload ->> 'recipient_id',e.message_id)
 FROM studyx_private.whatsapp_webhook_inbox e JOIN studyx_private.whatsapp_routes r
 ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba AND e.phone_number_id=scope_phone AND e.preview_batch_id IS NULL ON CONFLICT DO NOTHING;
 FOR candidate IN SELECT j.capture_id,j.chat_key,e.kind AS lane FROM studyx_private.whatsapp_inbox_jobs j
 JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba AND e.phone_number_id=scope_phone AND j.state IN ('pending','leased') AND j.next_attempt_at<=now()
 AND (j.lease_until IS NULL OR j.lease_until<=now())
 ORDER BY e.occurred_at,e.received_at,e.id FOR UPDATE OF j SKIP LOCKED LIMIT 100 LOOP
  IF NOT pg_try_advisory_xact_lock(hashtextextended(candidate.chat_key||':'||candidate.lane,1)) THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox leased ON leased.id=j.capture_id
    WHERE j.chat_key=candidate.chat_key AND leased.kind=candidate.lane AND j.state='leased' AND j.lease_until>now()) THEN CONTINUE; END IF;
  -- Earlier retries fence only their own lane: status reconciliation never waits for a message/uncertain send.
  IF EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
    JOIN studyx_private.whatsapp_webhook_inbox current ON current.id=candidate.capture_id
    WHERE j.chat_key=candidate.chat_key AND e.kind=current.kind AND j.state IN ('pending','leased')
    AND (e.occurred_at,e.received_at,e.id)<(current.occurred_at,current.received_at,current.id)) THEN CONTINUE; END IF;
  SELECT r.* INTO route FROM studyx_private.whatsapp_routes r JOIN studyx_private.whatsapp_webhook_inbox e
    ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
    WHERE e.id=candidate.capture_id AND (r.owner='meta' OR e.kind='status') FOR SHARE OF r;
  IF NOT FOUND THEN CONTINUE; END IF;
  UPDATE studyx_private.whatsapp_inbox_jobs j SET state='leased', token=gen_random_uuid(),worker_id=worker,
    attempts=j.attempts+1,lease_until=now()+make_interval(secs=>greatest(1,least(lease_ms,120000))/1000.0)
    WHERE j.capture_id=candidate.capture_id RETURNING j.* INTO claimed;
  RETURN QUERY SELECT e.id,e.workspace_id,e.business_account_id,e.phone_number_id,route.revision,e.kind,
    claimed.token,claimed.attempts,coalesce(claimed.decision_id,(SELECT d.id FROM public.agent_decisions d
      JOIN public.messages m ON m.id=d.turn_id WHERE m.batch_id=e.direct_batch_id LIMIT 1))
    FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=candidate.capture_id;
  RETURN;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_settle(capture uuid,claim_token uuid,success boolean,retry_ms integer,held boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state=CASE WHEN success THEN 'completed' WHEN held THEN 'held' WHEN retry_ms>0 THEN 'pending' WHEN j.attempts>=8 THEN 'dead' ELSE 'pending' END,
 next_attempt_at=now()+make_interval(secs=>CASE WHEN retry_ms>0 THEN greatest(1,least(retry_ms,300000))/1000.0 ELSE least(300,power(2,least(j.attempts,8))::integer) END),lease_until=NULL,token=NULL
 WHERE j.capture_id=capture AND j.token=claim_token AND j.state='leased' AND j.lease_until>now();
 RETURN FOUND;
END $$;
ALTER TABLE studyx_private.whatsapp_inbox_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_inbox_jobs FROM PUBLIC,anon,authenticated,orchestrator_role;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text),studyx_private.whatsapp_inbox_settle(uuid,uuid,boolean,integer,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text),studyx_private.whatsapp_inbox_settle(uuid,uuid,boolean,integer,boolean) TO orchestrator_role;
GRANT SELECT ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;
CREATE POLICY whatsapp_inbox_direct_read ON studyx_private.whatsapp_webhook_inbox FOR SELECT TO orchestrator_role
USING (EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
 WHERE r.workspace_id=whatsapp_webhook_inbox.workspace_id AND r.waba_id=whatsapp_webhook_inbox.business_account_id
 AND r.phone_number_id=whatsapp_webhook_inbox.phone_number_id AND (r.owner='meta' OR whatsapp_webhook_inbox.kind='status') AND w.status='active'));
CREATE POLICY whatsapp_inbox_direct_link ON studyx_private.whatsapp_webhook_inbox FOR UPDATE TO orchestrator_role
USING (EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
 WHERE r.workspace_id=whatsapp_webhook_inbox.workspace_id AND r.waba_id=whatsapp_webhook_inbox.business_account_id
 AND r.phone_number_id=whatsapp_webhook_inbox.phone_number_id AND r.owner='meta' AND w.status='active'))
WITH CHECK (EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r JOIN public.workspaces w ON w.id=r.workspace_id
 WHERE r.workspace_id=whatsapp_webhook_inbox.workspace_id AND r.waba_id=whatsapp_webhook_inbox.business_account_id
 AND r.phone_number_id=whatsapp_webhook_inbox.phone_number_id AND r.owner='meta' AND w.status='active'));
-- Lock-only permission: runtime cannot rewrite ownership, but ingress must fence a migration until commit.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_route_ingress_lock(w uuid,p text)
RETURNS TABLE(owner text,revision bigint,waba_id text) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT r.owner,r.revision,r.waba_id FROM studyx_private.whatsapp_routes r
 WHERE r.workspace_id=w AND r.phone_number_id=p ORDER BY r.waba_id FOR UPDATE OF r
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_route_ingress_lock(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_route_ingress_lock(uuid,text) TO orchestrator_role;
