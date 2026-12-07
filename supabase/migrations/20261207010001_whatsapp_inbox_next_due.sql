-- Lets a bounded consumer sleep until the next pending direct job becomes claimable
-- (e.g. a batch window that closes 5 s after the last message) instead of exiting
-- and leaving a lone message unanswered until another webhook or sweep arrives.
-- Read-only: returns milliseconds until the earliest pending/leased job in scope is due,
-- 0 when one is already due, NULL when nothing is pending.
-- Only the head of each chat lane counts: whatsapp_inbox_claim never hands out a job while an
-- earlier one of the same chat and kind is pending/leased, so later siblings are not claimable
-- even when their own next_attempt_at has passed.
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
   AND e.phone_number_id=scope_phone AND j.state IN ('pending','leased')
   AND NOT EXISTS (SELECT 1 FROM studyx_private.whatsapp_inbox_jobs earlier
     JOIN studyx_private.whatsapp_webhook_inbox ee ON ee.id=earlier.capture_id
     WHERE earlier.chat_key=j.chat_key AND ee.kind=e.kind AND earlier.state IN ('pending','leased')
       AND (ee.occurred_at,ee.received_at,ee.id)<(e.occurred_at,e.received_at,e.id))) due
$$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_inbox_next_due_ms(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_inbox_next_due_ms(uuid,text,text) TO orchestrator_role;
