-- Restricted Meta pilot: additive columns and scoped durable quarantine.
-- Historical captures are quarantined lazily only inside the explicitly selected account.
-- No participant phone values or global data backfill in source.
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN IF NOT EXISTS pilot_eligible_at timestamptz;
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE studyx_private.whatsapp_webhook_inbox ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
-- Preserve financial state while durably preventing denied checkouts from
-- becoming eligible after an operator changes the pilot configuration.
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.fulfillment_jobs ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.fulfillment_jobs ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.sheet_projection_rows ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.sheet_projection_rows ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.post_sale_notifications ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.post_sale_notifications ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.agent_a_chat_followups ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.agent_a_chat_followups ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.retell_followup_requests ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.retell_followup_requests ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.course_bonus_followups ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.course_bonus_followups ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
ALTER TABLE public.call_sessions ADD COLUMN IF NOT EXISTS pilot_quarantined_at timestamptz;
ALTER TABLE public.call_sessions ADD COLUMN IF NOT EXISTS pilot_quarantine_reason text;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_quarantine(w uuid,a text,p text,participant text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 UPDATE studyx_private.whatsapp_webhook_inbox e SET pilot_quarantined_at=clock_timestamp(),pilot_quarantine_reason='PILOT_PARTICIPANT_DENIED'
 WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
 AND e.pilot_quarantined_at IS NULL AND (e.pilot_eligible_at IS NULL OR participant IS NULL OR participant !~ '^[1-9][0-9]{7,14}$' OR e.payload#>>'{message,from}' IS DISTINCT FROM participant);
 UPDATE studyx_private.whatsapp_inbox_jobs j SET state='held',lease_until=NULL,token=NULL
 FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=j.capture_id AND e.workspace_id=w AND e.business_account_id=a
 AND e.phone_number_id=p AND e.pilot_quarantined_at IS NOT NULL AND j.state IN ('pending','leased');
END $$;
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
      JOIN public.messages m ON m.id=d.turn_id WHERE m.batch_id=e.direct_batch_id LIMIT 1))
    FROM studyx_private.whatsapp_webhook_inbox e WHERE e.id=candidate.capture_id;
  RETURN;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_next_due_ms(scope_workspace uuid, scope_waba text, scope_phone text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 -- GREATEST/LEAST skip NULLs, so the empty case must stay NULL explicitly.
 SELECT CASE WHEN due.at IS NULL THEN NULL
   ELSE greatest(0, least(2147483647, ceil(extract(epoch FROM due.at - clock_timestamp()) * 1000)))::integer END
 FROM (SELECT min(greatest(j.next_attempt_at, coalesce(j.lease_until, j.next_attempt_at))) AS at
 FROM studyx_private.whatsapp_inbox_jobs j
 JOIN studyx_private.whatsapp_webhook_inbox e ON e.id=j.capture_id
 JOIN studyx_private.whatsapp_routes r ON r.workspace_id=e.workspace_id AND r.waba_id=e.business_account_id AND r.phone_number_id=e.phone_number_id
 WHERE (r.owner='meta' OR e.kind='status') AND e.workspace_id=scope_workspace AND e.business_account_id=scope_waba
   AND e.phone_number_id=scope_phone AND e.pilot_quarantined_at IS NULL AND j.state IN ('pending','leased')
   AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs earlier
     JOIN studyx_private.whatsapp_webhook_inbox ee ON ee.id=earlier.capture_id
     WHERE earlier.chat_key=j.chat_key AND ee.kind=e.kind AND ee.pilot_quarantined_at IS NULL AND earlier.state IN ('pending','leased')
       AND (ee.occurred_at,ee.received_at,ee.id)<(e.occurred_at,e.received_at,e.id))) due
$$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_inbox_claim(worker text,lease_ms integer,w uuid,a text,p text,participant text DEFAULT NULL)
RETURNS TABLE(capture_id uuid,workspace_id uuid,waba_id text,phone_number_id text,revision bigint,kind text,token uuid,attempts integer,decision_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_pilot_quarantine(w,a,p,participant);
 RETURN QUERY SELECT * FROM studyx_private.whatsapp_inbox_claim(worker,lease_ms,w,a,p);
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_inbox_next_due_ms(w uuid,a text,p text,participant text DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM studyx_private.whatsapp_pilot_quarantine(w,a,p,participant);
 RETURN studyx_private.whatsapp_inbox_next_due_ms(w,a,p);
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_pilot_quarantine(uuid,text,text,text) FROM PUBLIC,anon,authenticated,orchestrator_role;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_claim(text,integer,uuid,text,text),studyx_private.whatsapp_inbox_next_due_ms(uuid,text,text) FROM orchestrator_role;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text),studyx_private.whatsapp_pilot_inbox_next_due_ms(uuid,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_pilot_inbox_claim(text,integer,uuid,text,text,text),studyx_private.whatsapp_pilot_inbox_next_due_ms(uuid,text,text,text) TO orchestrator_role;

GRANT INSERT(pilot_eligible_at,pilot_quarantined_at,pilot_quarantine_reason) ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_pilot_conversation_allowed(w uuid,contact uuid,conversation uuid,policy jsonb,effect text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT coalesce(policy->'allowedEffects' ? effect,false) AND (SELECT count(*)=1 FROM public.conversations c
 JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=c.contact_id
 JOIN public.contacts co ON co.id=c.contact_id AND co.deleted_at IS NULL AND regexp_replace(co.phone,'^\+','')=si.sender_id
 JOIN public.workspace_contacts wc ON wc.contact_id=co.id AND wc.workspace_id=si.workspace_id AND wc.lifecycle_status='active'
 WHERE c.id=conversation AND c.contact_id=contact AND si.workspace_id=w
 AND si.workspace_id::text=policy->>'workspaceId' AND si.waba_id=policy->>'wabaId' AND si.phone_number_id=policy->>'phoneNumberId'
 AND policy->>'participantPhoneE164' ~ '^\+[1-9][0-9]{7,14}$' AND '+'||si.sender_id=policy->>'participantPhoneE164')
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_pilot_conversation_allowed(uuid,uuid,uuid,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_pilot_conversation_allowed(uuid,uuid,uuid,jsonb,text) TO orchestrator_role;

-- Existing queue contracts, with durable holds excluded before attempts/exhaustion.
CREATE OR REPLACE FUNCTION public.claim_central_enrollment_jobs(p_worker text, p_environment text, p_paid_after timestamp with time zone, p_payment_id uuid DEFAULT NULL::uuid, p_lease_seconds integer DEFAULT 120)
 RETURNS SETOF fulfillment_jobs
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH exhausted AS (
    UPDATE public.fulfillment_jobs j SET status = 'dead_letter', lease_until = NULL, leased_by = NULL,
      last_error_code = 'max_attempts_exhausted'
    FROM public.payments p WHERE p.id = j.payment_id AND p.environment = p_environment AND p.provider = 'stripe' AND p.plan_code IS NOT NULL
      AND p.paid_at >= p_paid_after AND (p_payment_id IS NULL OR p.id = p_payment_id)
      AND j.pilot_quarantined_at IS NULL AND j.status IN ('pending', 'failed_retryable', 'leased') AND j.attempt_count >= LEAST(j.max_attempts, 3)
      AND (j.status <> 'leased' OR j.lease_until IS NULL OR j.lease_until <= now())
  ), candidates AS (
    SELECT j.id FROM public.fulfillment_jobs j JOIN public.payments p ON p.id = j.payment_id
    WHERE p.environment = p_environment AND p.provider = 'stripe' AND p.plan_code IS NOT NULL AND p.paid_at >= p_paid_after
      AND (p_payment_id IS NULL OR p.id = p_payment_id)
      AND j.pilot_quarantined_at IS NULL AND j.status IN ('pending', 'failed_retryable', 'leased') AND j.available_at <= now()
      AND (j.status <> 'leased' OR j.lease_until IS NULL OR j.lease_until <= now())
      AND j.attempt_count < LEAST(j.max_attempts, 3)
    ORDER BY j.available_at, j.created_at, j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1
  ) UPDATE public.fulfillment_jobs j SET status = 'leased', leased_by = p_worker,
      lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 60), 900)),
      attempt_count = j.attempt_count + 1
    FROM candidates c WHERE j.id = c.id RETURNING j.*;
$function$;

CREATE OR REPLACE FUNCTION public.claim_fulfillment_jobs(p_worker_id text, p_limit integer DEFAULT 10, p_lease_seconds integer DEFAULT 120)
 RETURNS SETOF fulfillment_jobs
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH exhausted AS (
    UPDATE public.fulfillment_jobs AS stale
    SET
      status = 'dead_letter',
      lease_until = NULL,
      leased_by = NULL,
      last_error_code = COALESCE(stale.last_error_code, 'MAX_ATTEMPTS_EXHAUSTED')
    WHERE stale.pilot_quarantined_at IS NULL AND stale.status = 'leased'
      AND (stale.lease_until IS NULL OR stale.lease_until <= now())
      AND stale.attempt_count >= stale.max_attempts
    RETURNING stale.id
  ), candidates AS (
    SELECT fj.id
    FROM public.fulfillment_jobs AS fj
    WHERE fj.pilot_quarantined_at IS NULL AND fj.status IN ('pending', 'leased', 'failed_retryable')
      AND fj.available_at <= now()
      AND (
        fj.status <> 'leased'
        OR fj.lease_until IS NULL
        OR fj.lease_until <= now()
      )
      AND fj.attempt_count < fj.max_attempts
    ORDER BY fj.available_at, fj.created_at, fj.id
    FOR UPDATE SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
  )
  UPDATE public.fulfillment_jobs AS fj
  SET
    status = 'leased',
    leased_by = p_worker_id,
    lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 5), 900)),
    attempt_count = fj.attempt_count + 1
  FROM candidates AS c
  WHERE fj.id = c.id
  RETURNING fj.*;
$function$;

CREATE OR REPLACE FUNCTION public.claim_sheet_projection_rows(p_worker_id text, p_limit integer DEFAULT 20, p_lease_seconds integer DEFAULT 120)
 RETURNS SETOF sheet_projection_rows
 LANGUAGE sql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  WITH exhausted AS (
    UPDATE public.sheet_projection_rows AS stale
    SET
      state = 'dead_letter',
      lease_until = NULL,
      leased_by = NULL,
      error_code = COALESCE(stale.error_code, 'MAX_ATTEMPTS_EXHAUSTED')
    WHERE stale.pilot_quarantined_at IS NULL AND stale.state = 'leased'
      AND (stale.lease_until IS NULL OR stale.lease_until <= now())
      AND stale.attempt_count >= stale.max_attempts
    RETURNING stale.id
  ), candidates AS (
    SELECT spr.id
    FROM public.sheet_projection_rows AS spr
    WHERE spr.pilot_quarantined_at IS NULL AND spr.state IN ('pending', 'leased', 'failed_retryable')
      AND spr.available_at <= now()
      AND (
        spr.state <> 'leased'
        OR spr.lease_until IS NULL
        OR spr.lease_until <= now()
      )
      AND spr.attempt_count < spr.max_attempts
    ORDER BY spr.available_at, spr.created_at, spr.id
    FOR UPDATE SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
  )
  UPDATE public.sheet_projection_rows AS spr
  SET
    state = 'leased',
    leased_by = p_worker_id,
    lease_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 5), 900)),
    attempt_count = spr.attempt_count + 1
  FROM candidates AS c
  WHERE spr.id = c.id
  RETURNING spr.*;
$function$;

