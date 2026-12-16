-- Stabilization: a new job may take over a WhatsApp batch claim whose owning job no longer holds a live lease, and
-- undecided waits (TURN_NOT_COMMITTED, BATCH_ABSORBED) are bounded by capture age without counting as failures.
-- Strictly additive (the database is shared with the running production code): only NEW functions are created.
-- claim_inbound_batch_v2 and whatsapp_inbox_settle_result_v2 are copies of the v1 functions (20261014190001 and
-- 20261215030002) plus the new behaviour; the v1 functions are untouched and keep serving the old code.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_direct_claim_owner_alive(p_claimed_by text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM studyx_private.whatsapp_inbox_jobs j
    WHERE j.token IS NOT NULL AND 'whatsapp-direct:' || j.token::text = p_claimed_by
      AND j.state = 'leased' AND j.lease_until > clock_timestamp());
$$;
REVOKE EXECUTE ON FUNCTION studyx_private.whatsapp_direct_claim_owner_alive(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_direct_claim_owner_alive(text) TO orchestrator_role, service_role;

CREATE OR REPLACE FUNCTION public.claim_inbound_batch_v2(
  p_batch_id   uuid,
  p_claimed_by text,
  p_lease_ms   integer DEFAULT 120000
)
RETURNS TABLE (
  outcome          text,
  batch_id         uuid,
  claim_token      uuid,
  conversation_id  uuid,
  contact_id       uuid,
  due_at           timestamptz,
  hard_deadline_at timestamptz,
  lease_until      timestamptz,
  retry_after_ms   integer,
  message_count    integer,
  stolen           boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_batch  inbound_batches%ROWTYPE;
  v_stolen boolean := false;
BEGIN
  IF btrim(COALESCE(p_claimed_by, '')) = '' THEN
    RAISE EXCEPTION 'CLAIMER_REQUIRED' USING ERRCODE = '22023';
  END IF;
  IF p_lease_ms <= 0 THEN
    RAISE EXCEPTION 'INVALID_LEASE' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_batch
  FROM inbound_batches AS b
  WHERE b.id = p_batch_id
  FOR UPDATE;

  -- An HTTP response can disappear after the claim committed. Only that same
  -- durable workflow may recover its live token, without renewing the lease,
  -- incrementing attempts or taking ownership from another workflow.
  IF FOUND AND v_batch.state = 'claimed'
    AND v_batch.claimed_by = p_claimed_by AND v_batch.lease_until > now() THEN
    RETURN QUERY SELECT
      'claimed'::text, v_batch.id, v_batch.claim_token, v_batch.conversation_id,
      v_batch.contact_id, v_batch.due_at, v_batch.hard_deadline_at, v_batch.lease_until,
      0, v_batch.message_count, false;
    RETURN;
  END IF;

  v_stolen := FOUND AND v_batch.state = 'claimed';

  -- Un único UPDATE con predicado. Cinco reclamantes simultáneos se serializan
  -- en el lock de fila; los perdedores reevalúan el WHERE contra la fila ya
  -- actualizada, no coinciden, y caen al SELECT de abajo como `absorbed`.
  UPDATE inbound_batches AS b
  SET state               = 'claimed',
      claim_token         = gen_random_uuid(),
      claimed_by          = p_claimed_by,
      claimed_at          = now(),
      lease_until         = now() + make_interval(secs => p_lease_ms::numeric / 1000),
      claim_attempt_count = b.claim_attempt_count + 1,
      version             = b.version + 1,
      updated_at          = now()
  WHERE b.id = p_batch_id
    AND (
      (b.state = 'waiting' AND now() >= b.due_at)
      -- Robo de lease vencido: el dueño anterior murió sin completar.
      OR (b.state = 'claimed' AND b.lease_until <= now())
      -- Takeover seguro: el job dueño del claim ya no tiene lease vivo (terminó, murió o fue reasignado) y el lote
      -- no tiene decisión. El claim_token se rota (arriba), así que el worker viejo falla en commit y en recovery.
      OR (b.state = 'claimed' AND b.lease_until > now()
          AND b.claimed_by LIKE 'whatsapp-direct:%' AND b.claimed_by <> p_claimed_by
          AND NOT studyx_private.whatsapp_direct_claim_owner_alive(b.claimed_by)
          AND NOT EXISTS (SELECT 1 FROM agent_decisions d JOIN messages m ON m.id = d.turn_id WHERE m.batch_id = b.id))
    )
  RETURNING b.* INTO v_batch;

  IF FOUND THEN
    RETURN QUERY SELECT
      'claimed'::text, v_batch.id, v_batch.claim_token, v_batch.conversation_id,
      v_batch.contact_id, v_batch.due_at, v_batch.hard_deadline_at, v_batch.lease_until,
      0, v_batch.message_count, v_stolen;
    RETURN;
  END IF;

  SELECT * INTO v_batch FROM inbound_batches WHERE id = p_batch_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'not_found'::text, p_batch_id, NULL::uuid, NULL::uuid, NULL::uuid,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, 0, 0, false;
    RETURN;
  END IF;

  RETURN QUERY SELECT
    CASE v_batch.state
      WHEN 'waiting'   THEN 'waiting'
      WHEN 'claimed'   THEN 'absorbed'
      WHEN 'completed' THEN 'completed'
      ELSE                  'abandoned'
    END,
    v_batch.id,
    NULL::uuid,
    v_batch.conversation_id,
    v_batch.contact_id,
    v_batch.due_at,
    v_batch.hard_deadline_at,
    v_batch.lease_until,
    CASE
      WHEN v_batch.state = 'waiting'
      THEN GREATEST(0, ceil(extract(epoch FROM (v_batch.due_at - now())) * 1000))::integer
      ELSE 0
    END,
    v_batch.message_count,
    false;
END;
$$;

CREATE OR REPLACE FUNCTION studyx_private.whatsapp_inbox_settle_result_v2(capture uuid,claim_token uuid,success boolean,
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
 -- deadline, a database outage, a turn that ended without a committed decision (TURN_NOT_COMMITTED) or a batch still held
 -- by another live worker (BATCH_ABSORBED) is not counted as a failure either, until the capture is 30 minutes old: from then on it
 -- counts like any failure and the job reaches `dead` instead of looping.
 IF NOT success AND NOT held AND retry_ms>0 AND reason IN ('WHATSAPP_CONTACT_SEND_UNCERTAIN','WHATSAPP_JOB_DEADLINE','ORCHESTRATOR_DATABASE_UNAVAILABLE','TURN_NOT_COMMITTED','BATCH_ABSORBED') THEN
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

REVOKE EXECUTE ON FUNCTION public.claim_inbound_batch_v2(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_inbound_batch_v2(uuid, text, integer) TO orchestrator_role, service_role;
REVOKE EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text) TO orchestrator_role;
