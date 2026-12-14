-- whatsapp_line_owns looks identities up by (workspace, contact) from every worker query.
CREATE INDEX IF NOT EXISTS whatsapp_scoped_identities_workspace_contact_idx
  ON studyx_private.whatsapp_scoped_identities (workspace_id, contact_id);
