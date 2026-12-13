BEGIN;
-- Second job kind in the per-chat WhatsApp lane: system-initiated sends (follow-ups, offers, reminders, ...)
-- queue here instead of sending on their own. Step 0: infrastructure only, no writer enqueues yet.
CREATE TABLE studyx_private.whatsapp_system_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
 waba_id text NOT NULL, phone_number_id text NOT NULL,
 chat_key text NOT NULL,
 contact_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('chat_followup','course_bonus','silence_offer','post_call','appointment_reminder','post_sale')),
 ledger_id uuid NOT NULL,
 idempotency_key text NOT NULL,
 payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
 expected_route jsonb NOT NULL CHECK (jsonb_typeof(expected_route) = 'object' AND expected_route ? 'owner'),
 composed_after timestamptz NOT NULL,
 quiet_policy text NOT NULL CHECK (quiet_policy IN ('contact_hours','none')),
 window_expires_at timestamptz,
 not_after timestamptz,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','completed','dead','held')),
 token uuid, worker_id text, lease_until timestamptz,
 next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 attempts integer NOT NULL DEFAULT 0,
 failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
 last_reason_code text,
 settlement_kind text CHECK (settlement_kind IN ('completed','waiting','superseded','expired','held','failed_transient','failed_final')),
 settled_at timestamptz,
 -- True when the job reached a terminal state but its writer's settler exhausted its retries: the drain sweep re-runs it.
 settler_pending boolean NOT NULL DEFAULT false,
 enqueued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (workspace_id, contact_id, idempotency_key),
 FOREIGN KEY (workspace_id, contact_id) REFERENCES public.workspace_contacts(workspace_id, contact_id)
);
CREATE INDEX whatsapp_system_jobs_chat_open ON studyx_private.whatsapp_system_jobs (chat_key, enqueued_at, id)
  WHERE state IN ('pending','leased');
CREATE INDEX whatsapp_system_jobs_due ON studyx_private.whatsapp_system_jobs
  (workspace_id, waba_id, phone_number_id, enqueued_at, id) WHERE state IN ('pending','leased');
CREATE INDEX whatsapp_system_jobs_contact_held ON studyx_private.whatsapp_system_jobs (workspace_id, contact_id, settled_at)
  WHERE state = 'held';
CREATE INDEX whatsapp_system_jobs_settler_pending ON studyx_private.whatsapp_system_jobs (workspace_id, waba_id, phone_number_id, settled_at)
  WHERE settler_pending;
ALTER TABLE studyx_private.whatsapp_system_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_system_jobs FROM PUBLIC,anon,authenticated,orchestrator_role,service_role;

-- chat_key matches whatsapp_inbox_jobs: workspace:waba:phone:<sender id of the contact's scoped identity>.
CREATE FUNCTION studyx_private.whatsapp_system_enqueue(
  w uuid, a text, p text, contact uuid, job_kind text, ledger uuid, idem text, job_payload jsonb, route jsonb,
  composed timestamptz, quiet text, window_expires timestamptz DEFAULT NULL, expires_at timestamptz DEFAULT NULL)
RETURNS studyx_private.whatsapp_system_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE sender text; job studyx_private.whatsapp_system_jobs;
BEGIN
 -- The chat is the identity the contact last wrote from (their turns queue under it); the oldest identity is the fallback.
 SELECT si.sender_id INTO sender FROM studyx_private.whatsapp_scoped_identities si
  WHERE si.workspace_id=w AND si.waba_id=a AND si.phone_number_id=p AND si.contact_id=contact
  ORDER BY (SELECT max(e.received_at) FROM studyx_private.whatsapp_webhook_inbox e
    WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
      AND e.payload #>> '{message,from}'=si.sender_id) DESC NULLS LAST, si.created_at, si.sender_id LIMIT 1;
 IF sender IS NULL THEN RAISE EXCEPTION 'WHATSAPP_SYSTEM_JOB_IDENTITY_MISSING'; END IF;
 INSERT INTO studyx_private.whatsapp_system_jobs(workspace_id,waba_id,phone_number_id,chat_key,contact_id,kind,ledger_id,
   idempotency_key,payload,expected_route,composed_after,quiet_policy,window_expires_at,not_after)
 VALUES (w,a,p,w::text||':'||a||':'||p||':'||sender,contact,job_kind,ledger,idem,job_payload,route,composed,quiet,window_expires,expires_at)
 ON CONFLICT (workspace_id,contact_id,idempotency_key) DO NOTHING RETURNING * INTO job;
 IF job.id IS NULL THEN
  SELECT s.* INTO job FROM studyx_private.whatsapp_system_jobs s
   WHERE s.workspace_id=w AND s.contact_id=contact AND s.idempotency_key=idem;
 END IF;
 RETURN job;
END $$;

-- The claim result gains job_type/system_job; the old five-column-compatible prefix is unchanged.
-- Return types cannot change in place, so the claim and its wrappers are recreated.
DROP FUNCTION studyx_private.whatsapp_pilot_inbox_next_due_ms(uuid,text,text,text);
DROP FUNCTION studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text);
DROP FUNCTION studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text);
DROP FUNCTION studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text);
DROP FUNCTION studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text);
-- A system job cannot run while a turn of its chat is open, the contact has an inbound pending, or an earlier system job of the chat is open.
CREATE FUNCTION studyx_private.whatsapp_system_job_blocked(job uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_system_jobs s WHERE s.id=job AND (
  EXISTS(SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
    WHERE j.chat_key=s.chat_key AND e.kind='message' AND j.state IN ('pending','leased'))
  OR studyx_private.whatsapp_contact_inbound_pending(s.workspace_id,s.contact_id)
  OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_system_jobs o WHERE o.chat_key=s.chat_key AND o.state IN ('pending','leased')
    AND (o.enqueued_at,o.id)<(s.enqueued_at,s.id))
  -- An uncertain send freezes only that contact: nothing more from the system goes out to it while the provider may
  -- still deliver. The held job itself is never resent; after 15 minutes (past the 10-minute unconfirmed-send timeout)
  -- the contact's later jobs may proceed.
  OR EXISTS(SELECT 1 FROM studyx_private.whatsapp_system_jobs h WHERE h.workspace_id=s.workspace_id AND h.contact_id=s.contact_id
    AND h.id<>s.id AND h.state='held' AND h.settled_at > clock_timestamp() - interval '15 minutes')))
$$;
-- scope_system: NULL/'' = no system jobs (turn-only callers); '*' = every chat; otherwise only the chat of that sender id.
-- system_lease_ms: system leases are short (a dead worker fences the chat's turns), clamped to 60 s.
CREATE FUNCTION studyx_private.whatsapp_inbox_claim(worker text, lease_ms integer,scope_workspace uuid,scope_waba text,scope_phone text,
  scope_system text DEFAULT '', system_lease_ms integer DEFAULT 45000)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid,
  job_type text,system_job jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE candidate record; claimed studyx_private.whatsapp_inbox_jobs; route studyx_private.whatsapp_routes;
 sys_claimed studyx_private.whatsapp_system_jobs;
BEGIN
 INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key)
 SELECT e.id, e.workspace_id::text||':'||e.business_account_id||':'||e.phone_number_id||':'||
   coalesce(e.payload #>> '{message,from}',e.payload ->> 'recipient_id',e.message_id)
 FROM studyx_private.whatsapp_webhook_inbox e JOIN studyx_private.whatsapp_routes r
 ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba AND e.phone_number_id=scope_phone AND e.pilot_quarantined_at IS NULL AND e.preview_batch_id IS NULL ON CONFLICT DO NOTHING;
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
CREATE FUNCTION studyx_private.whatsapp_pilot_inbox_claim(worker text,lease_ms integer,w uuid,a text,p text,participant text DEFAULT NULL,
  include_system boolean DEFAULT false, system_lease_ms integer DEFAULT 45000)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid,
  job_type text,system_job jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_pilot_quarantine(w,a,p,participant);
 RETURN QUERY SELECT * FROM studyx_private.whatsapp_inbox_claim(worker,lease_ms,w,a,p,CASE WHEN include_system THEN coalesce(participant,'') ELSE '' END,system_lease_ms);
END $$;
CREATE FUNCTION studyx_private.whatsapp_public_inbox_claim(worker text,lease_ms integer,w uuid,a text,p text,include_system boolean DEFAULT false,
  system_lease_ms integer DEFAULT 45000)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid,
  job_type text,system_job jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_public_quarantine(w,a,p);
 RETURN QUERY SELECT * FROM studyx_private.whatsapp_inbox_claim(worker,lease_ms,w,a,p,CASE WHEN include_system THEN '*' ELSE '' END,system_lease_ms);
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text,text,integer),
  studyx_private.whatsapp_system_job_blocked(uuid) FROM PUBLIC,anon,authenticated,orchestrator_role,service_role;

-- Next due counts the head system job of each chat only when that job could actually be claimed now (same blocking predicates and
-- scope as the claim), so a blocked system job never masks a turn's wake-up. scope_system as in the claim.
CREATE FUNCTION studyx_private.whatsapp_inbox_next_due_ms(scope_workspace uuid, scope_waba text, scope_phone text, scope_system text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 -- GREATEST/LEAST skip NULLs, so the empty case must stay NULL explicitly.
 SELECT CASE WHEN due.at IS NULL THEN NULL
   ELSE greatest(0, least(2147483647, ceil(extract(epoch FROM due.at - clock_timestamp()) * 1000)))::integer END
 FROM (SELECT least(
 (SELECT min(greatest(j.next_attempt_at, coalesce(j.lease_until, j.next_attempt_at)))
 FROM studyx_private.whatsapp_inbox_jobs j
 JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba
   AND e.phone_number_id=scope_phone AND e.pilot_quarantined_at IS NULL AND j.state IN ('pending','leased')
   AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs earlier
     JOIN studyx_private.whatsapp_webhook_inbox ee ON ee.id=earlier.capture_id
     WHERE earlier.chat_key=j.chat_key AND ee.kind=e.kind AND ee.pilot_quarantined_at IS NULL AND earlier.state IN ('pending','leased')
       AND (ee.occurred_at,ee.received_at,ee.id)<(e.occurred_at,e.received_at,e.id))),
 (SELECT min(greatest(s.next_attempt_at, coalesce(s.lease_until, s.next_attempt_at)))
 FROM studyx_private.whatsapp_system_jobs s
 WHERE coalesce(scope_system,'')<>'' AND s.workspace_id=scope_workspace AND s.waba_id=scope_waba AND s.phone_number_id=scope_phone
   AND s.state IN ('pending','leased')
   AND (scope_system='*' OR s.chat_key=scope_workspace::text||':'||scope_waba||':'||scope_phone||':'||scope_system)
   AND NOT studyx_private.whatsapp_system_job_blocked(s.id))) AS at) due
$$;
-- The three-argument form stays turn/status-only: callers that predate system jobs keep their behaviour.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_next_due_ms(scope_workspace uuid, scope_waba text, scope_phone text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT studyx_private.whatsapp_inbox_next_due_ms(scope_workspace,scope_waba,scope_phone,'')
$$;
CREATE FUNCTION studyx_private.whatsapp_pilot_inbox_next_due_ms(w uuid,a text,p text,participant text DEFAULT NULL,include_system boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_pilot_quarantine(w,a,p,participant);
 RETURN studyx_private.whatsapp_inbox_next_due_ms(w,a,p,CASE WHEN include_system THEN coalesce(participant,'') ELSE '' END);
END $$;
CREATE FUNCTION studyx_private.whatsapp_public_inbox_next_due_ms(w uuid,a text,p text,include_system boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_public_quarantine(w,a,p);
 RETURN studyx_private.whatsapp_inbox_next_due_ms(w,a,p,CASE WHEN include_system THEN '*' ELSE '' END);
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_next_due_ms(uuid,text,text,text) FROM PUBLIC,anon,authenticated,orchestrator_role,service_role;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text,boolean,integer),
  studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text,boolean,integer),
  studyx_private.whatsapp_pilot_inbox_next_due_ms(uuid,text,text,text,boolean),
  studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text,boolean,integer),
  studyx_private.whatsapp_public_inbox_claim(text,integer,uuid,text,text,boolean,integer),
  studyx_private.whatsapp_pilot_inbox_next_due_ms(uuid,text,text,text,boolean),
  studyx_private.whatsapp_public_inbox_next_due_ms(uuid,text,text,boolean) TO orchestrator_role;

-- Settle a leased system job. Only the lease holder may; pending reschedules, the rest are terminal.
CREATE FUNCTION studyx_private.whatsapp_system_settle(job uuid, claim_token uuid, new_state text, reason text,
  classification text, retry_at timestamptz DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF new_state NOT IN ('pending','completed','dead','held') THEN RAISE EXCEPTION 'INVALID_SYSTEM_JOB_STATE'; END IF;
 IF reason IS NOT NULL AND (length(reason)>120 OR reason !~ '^[A-Z][A-Z0-9_:]*$') THEN RAISE EXCEPTION 'INVALID_REASON_CODE'; END IF;
 UPDATE studyx_private.whatsapp_system_jobs s SET
  state=CASE WHEN new_state='pending' AND classification='failed_transient' AND s.failure_count+1>=8 THEN 'dead' ELSE new_state END,
  failure_count=s.failure_count+CASE WHEN new_state='pending' AND classification='failed_transient' THEN 1 ELSE 0 END,
  last_reason_code=reason,
  settlement_kind=CASE WHEN new_state='pending' AND classification='failed_transient' AND s.failure_count+1>=8 THEN 'failed_final' ELSE classification END,
  settled_at=clock_timestamp(),
  next_attempt_at=CASE WHEN new_state='pending' THEN coalesce(retry_at,clock_timestamp()+interval '1 second') ELSE s.next_attempt_at END,
  lease_until=NULL,token=NULL
 WHERE s.id=job AND s.token=claim_token AND s.state='leased' AND s.lease_until>clock_timestamp();
 RETURN FOUND;
END $$;
CREATE FUNCTION studyx_private.whatsapp_system_lease_owned(job uuid, claim_token uuid, w uuid, a text, p text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_system_jobs s WHERE s.id=job AND s.token=claim_token AND s.state='leased'
   AND s.lease_until>clock_timestamp() AND s.workspace_id=w AND s.waba_id=a AND s.phone_number_id=p)
$$;
-- A settler that exhausted its retries leaves the terminal job flagged; a later drain re-runs it and clears the flag.
CREATE FUNCTION studyx_private.whatsapp_system_settler_pending(job uuid, pending boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_system_jobs s SET settler_pending=pending WHERE s.id=job AND s.state IN ('completed','dead');
 RETURN FOUND;
END $$;
-- Claims the flagged jobs: the flag is cleared here (SKIP LOCKED, so concurrent drains never share a row) and a caller whose
-- settler fails again re-flags the job.
CREATE FUNCTION studyx_private.whatsapp_system_settler_sweep(w uuid, a text, p text, max_rows integer DEFAULT 20)
RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 UPDATE studyx_private.whatsapp_system_jobs s SET settler_pending=false
 WHERE s.id IN (SELECT c.id FROM studyx_private.whatsapp_system_jobs c
   WHERE c.workspace_id=w AND c.waba_id=a AND c.phone_number_id=p AND c.settler_pending AND c.state IN ('completed','dead')
   ORDER BY c.settled_at, c.id LIMIT greatest(1, least(max_rows, 50)) FOR UPDATE SKIP LOCKED)
 RETURNING to_jsonb(s)-'token'-'worker_id'
$$;
CREATE FUNCTION studyx_private.whatsapp_system_job_stats(w uuid, a text, p text)
-- oldest_pending_age_seconds ignores jobs deferred to the future (quiet hours): they are waiting by design, not stale.
RETURNS TABLE(pending integer, held integer, dead integer, oldest_pending_age_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT count(*) FILTER (WHERE s.state IN ('pending','leased'))::integer, count(*) FILTER (WHERE s.state='held' AND s.settled_at > clock_timestamp() - interval '15 minutes')::integer,
  count(*) FILTER (WHERE s.state='dead')::integer,
  ceil(extract(epoch FROM clock_timestamp()-min(s.enqueued_at) FILTER (WHERE s.state IN ('pending','leased') AND s.next_attempt_at<=clock_timestamp())))::integer
 FROM studyx_private.whatsapp_system_jobs s WHERE s.workspace_id=w AND s.waba_id=a AND s.phone_number_id=p
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_system_enqueue(uuid,text,text,uuid,text,uuid,text,jsonb,jsonb,timestamptz,text,timestamptz,timestamptz),
  studyx_private.whatsapp_system_settle(uuid,uuid,text,text,text,timestamptz),
  studyx_private.whatsapp_system_lease_owned(uuid,uuid,uuid,text,text),
  studyx_private.whatsapp_system_settler_pending(uuid,boolean),
  studyx_private.whatsapp_system_settler_sweep(uuid,text,text,integer),
  studyx_private.whatsapp_system_job_stats(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_system_enqueue(uuid,text,text,uuid,text,uuid,text,jsonb,jsonb,timestamptz,text,timestamptz,timestamptz),
  studyx_private.whatsapp_system_settle(uuid,uuid,text,text,text,timestamptz),
  studyx_private.whatsapp_system_lease_owned(uuid,uuid,uuid,text,text),
  studyx_private.whatsapp_system_settler_pending(uuid,boolean),
  studyx_private.whatsapp_system_settler_sweep(uuid,text,text,integer),
  studyx_private.whatsapp_system_job_stats(uuid,text,text) TO orchestrator_role,service_role;
COMMIT;
