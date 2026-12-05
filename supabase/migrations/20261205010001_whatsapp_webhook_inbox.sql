-- Durable capture only. No trigger can generate a reply or a business action.
CREATE TABLE studyx_private.whatsapp_webhook_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  business_account_id text NOT NULL CHECK (business_account_id ~ '^[0-9]{1,32}$'),
  phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{1,32}$'),
  kind text NOT NULL CHECK (kind IN ('message', 'status')),
  message_id text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 512),
  status text NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  CHECK ((kind = 'message' AND status = '') OR (kind = 'status' AND status ~ '^[a-z_]{1,64}$'))
);

CREATE UNIQUE INDEX whatsapp_webhook_inbox_message_key
  ON studyx_private.whatsapp_webhook_inbox (workspace_id, business_account_id, phone_number_id, message_id)
  WHERE kind = 'message';

CREATE UNIQUE INDEX whatsapp_webhook_inbox_status_key
  ON studyx_private.whatsapp_webhook_inbox (workspace_id, business_account_id, phone_number_id, message_id, status, occurred_at)
  WHERE kind = 'status';

ALTER TABLE studyx_private.whatsapp_webhook_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_webhook_inbox FROM PUBLIC, anon, authenticated;
GRANT INSERT ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;
CREATE POLICY whatsapp_webhook_inbox_capture ON studyx_private.whatsapp_webhook_inbox
  FOR INSERT TO orchestrator_role WITH CHECK (true);
