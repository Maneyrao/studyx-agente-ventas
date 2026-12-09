-- Positive confirmation of a previously reserved call. Null never preserves a reservation.
ALTER TABLE public.agent_decisions ADD COLUMN IF NOT EXISTS preserved_call_id uuid;
COMMENT ON COLUMN public.agent_decisions.preserved_call_id IS
  'Existing voice reservation that Emma explicitly preserved for this inbound intervention. Cannot grant a new call.';
