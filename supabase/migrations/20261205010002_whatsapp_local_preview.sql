-- Local replay only. These rows do not authorize egress or represent delivery.
ALTER TABLE studyx_private.whatsapp_webhook_inbox
  ADD COLUMN preview_batch_id uuid REFERENCES public.inbound_batches(id);

GRANT SELECT, UPDATE (preview_batch_id) ON studyx_private.whatsapp_webhook_inbox TO orchestrator_role;
CREATE POLICY whatsapp_webhook_inbox_local_preview_read ON studyx_private.whatsapp_webhook_inbox
  FOR SELECT TO orchestrator_role USING (current_database() = 'studyx_whatsapp_preview');
CREATE POLICY whatsapp_webhook_inbox_local_preview_link ON studyx_private.whatsapp_webhook_inbox
  FOR UPDATE TO orchestrator_role USING (current_database() = 'studyx_whatsapp_preview')
  WITH CHECK (current_database() = 'studyx_whatsapp_preview');

CREATE TABLE studyx_private.whatsapp_preview_drafts (
  batch_id uuid PRIMARY KEY REFERENCES public.inbound_batches(id),
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE studyx_private.whatsapp_preview_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_preview_drafts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON studyx_private.whatsapp_preview_drafts TO orchestrator_role;
CREATE POLICY whatsapp_preview_drafts_local_only ON studyx_private.whatsapp_preview_drafts
  FOR ALL TO orchestrator_role USING (current_database() = 'studyx_whatsapp_preview')
  WITH CHECK (current_database() = 'studyx_whatsapp_preview');
