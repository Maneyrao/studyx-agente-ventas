-- C-02: the claim re-read every capture of the line (messages and statuses, all history) on every call just to
-- discover that nearly all of them already had a job. A capture is now marked when its job is enqueued, and a partial
-- index holds only the ones still waiting for it, so the claim's cost follows the unprocessed backlog, not history.
-- Additive: code that predates the marker keeps working (its jobs are adopted by the next claim, never duplicated).
-- Production: count the inbox first and apply off-peak. lock_timeout makes the migration fail fast (and retryable)
-- instead of queueing every webhook capture behind a long-held lock; statement_timeout bounds the backfill.
SET lock_timeout = '5s';
SET statement_timeout = '15min';
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN IF NOT EXISTS job_enqueued_at timestamptz;
UPDATE studyx_private.whatsapp_webhook_inbox e SET job_enqueued_at=now()
 WHERE e.job_enqueued_at IS NULL AND EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j WHERE j.capture_id=e.id);
CREATE INDEX IF NOT EXISTS whatsapp_inbox_unjobbed ON studyx_private.whatsapp_webhook_inbox (workspace_id,business_account_id,phone_number_id)
 WHERE job_enqueued_at IS NULL AND pilot_quarantined_at IS NULL AND preview_batch_id IS NULL;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_claim(worker text, lease_ms integer,scope_workspace uuid,scope_waba text,scope_phone text,
  scope_system text DEFAULT '', system_lease_ms integer DEFAULT 45000)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid,
  job_type text,system_job jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE candidate record; claimed studyx_private.whatsapp_inbox_jobs; route studyx_private.whatsapp_routes;
 sys_claimed studyx_private.whatsapp_system_jobs;
BEGIN
 -- Only captures not yet marked are looked at (partial index). SKIP LOCKED: a capture another claim is enqueuing right now
 -- is that claim's job, so concurrent claims no longer queue behind each other on the same new capture.
 WITH fresh AS (
  SELECT e.id, e.workspace_id::text||':'||e.business_account_id||':'||e.phone_number_id||':'||
    coalesce(e.payload #>> '{message,from}',e.payload ->> 'recipient_id',e.message_id) AS chat_key
  FROM studyx_private.whatsapp_webhook_inbox e JOIN studyx_private.whatsapp_routes r
  ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
  WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba AND e.phone_number_id=scope_phone
  AND e.job_enqueued_at IS NULL AND e.pilot_quarantined_at IS NULL AND e.preview_batch_id IS NULL
  FOR UPDATE OF e SKIP LOCKED
 ), enqueued AS (
  INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key) SELECT f.id,f.chat_key FROM fresh f ON CONFLICT DO NOTHING
 )
 UPDATE studyx_private.whatsapp_webhook_inbox e SET job_enqueued_at=clock_timestamp() FROM fresh f WHERE e.id=f.id;
 FOR candidate IN SELECT j.capture_id,j.chat_key,e.kind AS lane FROM studyx_private.whatsapp_inbox_jobs j
 JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba AND e.phone_number_id=scope_phone AND e.pilot_quarantined_at IS NULL AND j.state IN ('pending','leased') AND j.next_attempt_at<=now()
 AND (j.lease_until IS NULL OR j.lease_until<=now())
 ORDER BY e.occurred_at,e.received_at,e.id FOR UPDATE OF j SKIP LOCKED LIMIT 100 LOOP
  IF NOT pg_try_advisory_xact_lock(hashtextextended(candidate.chat_key||':'||candidate.lane,1)) THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox leased ON leased.id=j.capture_id
    WHERE j.chat_key=candidate.chat_key AND leased.kind=candidate.lane AND j.state='leased' AND j.lease_until>now()) THEN CONTINUE; END IF;
  -- A system send in flight owns the chat: the turn waits until its lease is released or expires.
  IF candidate.lane='message' AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_system_jobs sj
    WHERE sj.chat_key=candidate.chat_key AND sj.state='leased' AND sj.lease_until>clock_timestamp()) THEN CONTINUE; END IF;
  -- Earlier retries fence only their own lane: status reconciliation never waits for a message/uncertain send.
  IF EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
    JOIN studyx_private.whatsapp_webhook_inbox current ON current.id=candidate.capture_id
    WHERE j.chat_key=candidate.chat_key AND e.kind=current.kind AND e.pilot_quarantined_at IS NULL AND j.state IN ('pending','leased')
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
      JOIN public.messages m ON m.id=d.turn_id WHERE m.batch_id=e.direct_batch_id LIMIT 1)),
    'turn'::text,NULL::jsonb
    FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=candidate.capture_id;
  RETURN;
 END LOOP;
 -- Nothing for the turn/status lane: hand out the oldest head-of-chat system job whose chat is quiet.
 IF coalesce(scope_system,'')='' THEN RETURN; END IF;
 FOR candidate IN SELECT s.id,s.chat_key,s.workspace_id AS w,s.contact_id FROM studyx_private.whatsapp_system_jobs s
 WHERE s.workspace_id=scope_workspace AND s.waba_id=scope_waba AND s.phone_number_id=scope_phone
 AND s.state IN ('pending','leased') AND s.next_attempt_at<=clock_timestamp()
 AND (s.lease_until IS NULL OR s.lease_until<=clock_timestamp())
 AND (scope_system='*' OR s.chat_key=scope_workspace::text||':'||scope_waba||':'||scope_phone||':'||scope_system)
 AND NOT studyx_private.whatsapp_system_job_blocked(s.id)
 ORDER BY s.enqueued_at,s.id FOR UPDATE OF s SKIP LOCKED LIMIT 100 LOOP
  IF NOT pg_try_advisory_xact_lock(hashtextextended(candidate.chat_key||':message',1)) THEN CONTINUE; END IF;
  -- Re-check under the chat lock: the candidate filter ran before it.
  IF studyx_private.whatsapp_system_job_blocked(candidate.id) THEN CONTINUE; END IF;
  SELECT r.* INTO route FROM studyx_private.whatsapp_routes r
    WHERE r.workspace_id=scope_workspace AND r.waba_id=scope_waba AND r.phone_number_id=scope_phone FOR SHARE OF r;
  IF NOT FOUND THEN CONTINUE; END IF;
  UPDATE studyx_private.whatsapp_system_jobs s SET state='leased',token=gen_random_uuid(),worker_id=worker,attempts=s.attempts+1,
    lease_until=clock_timestamp()+make_interval(secs=>greatest(1,least(system_lease_ms,60000))/1000.0)
    WHERE s.id=candidate.id RETURNING s.* INTO sys_claimed;
  RETURN QUERY SELECT NULL::uuid,sys_claimed.workspace_id,sys_claimed.waba_id,sys_claimed.phone_number_id,route.revision,
    sys_claimed.kind,sys_claimed.token,sys_claimed.attempts,NULL::uuid,'system'::text,
    to_jsonb(sys_claimed)-'token'-'worker_id';
  RETURN;
 END LOOP;
END $$;

RESET lock_timeout;
RESET statement_timeout;
