-- Checkpoint is written only after canonical report and originating effect reconcile.
ALTER TABLE studyx_private.whatsapp_direct_attempts ADD COLUMN receipt_applied_status text
  CHECK (receipt_applied_status IN ('failed','delivered','read'));
CREATE INDEX whatsapp_direct_attempts_receipt_unapplied
  ON studyx_private.whatsapp_direct_attempts(workspace_id,waba_id,phone_number_id,started_at)
  WHERE accepted_at IS NOT NULL AND receipt_applied_status IS NULL;
