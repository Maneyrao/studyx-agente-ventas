ALTER TABLE public.call_sessions
  ADD COLUMN destination_phone_e164 text,
  ADD COLUMN destination_source_message_id uuid REFERENCES public.messages(id);

ALTER TABLE public.call_sessions
  ADD CONSTRAINT call_sessions_destination_phone_e164_check
    CHECK (destination_phone_e164 IS NULL OR destination_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  ADD CONSTRAINT call_sessions_destination_source_shape_check
    CHECK (destination_source_message_id IS NULL OR destination_phone_e164 IS NOT NULL);

CREATE UNIQUE INDEX call_sessions_destination_source_once_uq
  ON public.call_sessions (destination_source_message_id)
  WHERE destination_source_message_id IS NOT NULL;

COMMENT ON COLUMN public.call_sessions.destination_phone_e164 IS
  'Frozen PSTN destination for this call only; never a contact-profile update.';
COMMENT ON COLUMN public.call_sessions.destination_source_message_id IS
  'Inbound customer message authorizing an explicit one-call destination override.';
