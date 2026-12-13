-- Course-bonus follow-ups queued on the per-chat lane live in the ledger as status='ambiguous' with
-- terminal_reason='COURSE_BONUS_LANE_QUEUED'. Any path that cancels or quarantines such a row must also close its
-- system job, or the lane would keep a job for a ledger row that no longer wants a send.
BEGIN;
CREATE FUNCTION studyx_private.course_bonus_lane_settle(ledgers uuid[], reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE n integer;
BEGIN
 IF reason IS NULL OR length(reason)>120 OR reason !~ '^[A-Z][A-Z0-9_:]*$' THEN RAISE EXCEPTION 'INVALID_REASON_CODE'; END IF;
 UPDATE studyx_private.whatsapp_system_jobs s SET state='completed',settlement_kind='superseded',last_reason_code=reason,
  settled_at=clock_timestamp(),lease_until=NULL,token=NULL
 WHERE s.kind='course_bonus' AND s.ledger_id=ANY(ledgers) AND s.state IN ('pending','held');
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION studyx_private.course_bonus_lane_settle(uuid[],text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.course_bonus_lane_settle(uuid[],text) TO orchestrator_role,service_role;
COMMIT;
