-- Apply alongside 20261217010001 and 20261217010002 in a single transaction.
-- Supabase can grant EXECUTE directly to API roles at function creation.
-- Removing PUBLIC alone leaves those grants in place. Preserve the existing
-- application grants and security modes, including INVOKER on the public RPC.
REVOKE EXECUTE ON FUNCTION
  public.claim_inbound_batch_v2(uuid, text, integer),
  studyx_private.whatsapp_direct_claim_owner_alive(text),
  studyx_private.whatsapp_inbox_settle_result_v2(uuid, uuid, boolean, integer, boolean, uuid, text, text),
  studyx_private.turn_attempt_diagnostics_purge(integer, integer)
FROM PUBLIC, anon, authenticated;
