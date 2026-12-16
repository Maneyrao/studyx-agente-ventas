BEGIN;

CREATE ROLE studyx_review_role NOLOGIN;
CREATE SCHEMA studyx_review;
REVOKE ALL ON SCHEMA studyx_review FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA studyx_review TO studyx_review_role;
GRANT EXECUTE ON FUNCTION public.message_occurrence_v1(jsonb, timestamptz) TO studyx_review_role;

-- Deliberately owner-backed, security-barrier projections in a private schema.
-- The panel login inherits only this role, never direct access to bot tables.
CREATE VIEW studyx_review.conversations WITH (security_barrier = true) AS
SELECT c.id, c.contact_id, c.channel, c.status, c.last_turn_at,
       w.id AS workspace_id, contact.name AS contact_name,
       right(contact.phone, 4) AS phone_suffix
FROM public.conversations c
JOIN public.contacts contact ON contact.id = c.contact_id AND contact.deleted_at IS NULL
JOIN public.workspaces w ON w.slug = 'studyx' AND w.status = 'active'
JOIN public.workspace_contacts member ON member.workspace_id = w.id AND member.contact_id = c.contact_id
JOIN LATERAL (
  SELECT bool_and(proof.workspace_id = w.id) AS exclusively_studyx
  FROM (
    SELECT (to_jsonb(c)->>'workspace_id')::uuid AS workspace_id
      WHERE to_jsonb(c)->>'workspace_id' IS NOT NULL
    UNION ALL
    SELECT s.workspace_id FROM public.conversation_sales_context_states_v1 s
      WHERE s.conversation_id = c.id AND s.contact_id = c.contact_id
    UNION ALL
    SELECT s.workspace_id FROM public.sales_context_states s
      WHERE s.conversation_id = c.id AND s.contact_id = c.contact_id
    UNION ALL
    SELECT b.workspace_id FROM public.channel_account_thread_bindings b
      WHERE b.canonical_thread_id = c.channel_thread_id AND b.contact_id = c.contact_id
  ) proof
) scope ON scope.exclusively_studyx;

CREATE VIEW studyx_review.messages WITH (security_barrier = true) AS
SELECT m.id, c.id AS conversation_id, m.direction, m.conversation_seq, m.part_index,
       public.message_occurrence_v1(m.metadata, m.created_at) AS occurred_at,
       d.state AS delivery_state,
       CASE
         WHEN d.idempotency_key ~ '^post-sale:.*:(access_ready|access_delayed)$'
           OR (m.metadata->>'origin' = 'direct_outbound'
               AND m.metadata->>'idempotency_key' ~ '^post-sale:.*:(access_ready|access_delayed)$')
           OR m.content ~* '(contrase[nñ]a|password|clave( de acceso)?)[[:blank:]*_]*:'
         THEN '[Mensaje reservado por contener datos de acceso]'
         ELSE m.content
       END AS content
FROM studyx_review.conversations c
JOIN public.messages m ON m.conversation_id = c.id AND m.contact_id = c.contact_id
LEFT JOIN public.outbound_deliveries d ON d.message_id = m.id AND d.conversation_id = c.id
  AND d.contact_id = c.contact_id
WHERE coalesce(m.metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call');

CREATE VIEW studyx_review.diagnostics WITH (security_barrier = true) AS
SELECT c.id AS conversation_id, d.id, 'entrega'::text AS kind, d.state AS status,
       d.last_error_code AS error_code, d.updated_at AS occurred_at
FROM studyx_review.conversations c
JOIN public.outbound_deliveries d ON d.conversation_id = c.id AND d.contact_id = c.contact_id
UNION ALL
SELECT c.id, s.id, 'llamada', s.status, s.error_code, s.updated_at
FROM studyx_review.conversations c
JOIN public.call_sessions s ON s.conversation_id = c.id AND s.contact_id = c.contact_id
  AND s.workspace_id = c.workspace_id;

CREATE TABLE studyx_review.notes (
  id uuid PRIMARY KEY,
  -- The insert policy checks these IDs against the private views. No foreign-key
  -- triggers are installed on the bot's tables. Removed chats are not readable.
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid,
  author_id uuid NOT NULL,
  author_name text NOT NULL CHECK (char_length(btrim(author_name)) BETWEEN 1 AND 80),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE studyx_review.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_notes_select ON studyx_review.notes FOR SELECT TO studyx_review_role
USING (EXISTS (
  SELECT 1 FROM studyx_review.conversations c WHERE c.id = notes.conversation_id AND c.workspace_id = notes.workspace_id
));
CREATE POLICY review_notes_insert ON studyx_review.notes FOR INSERT TO studyx_review_role
WITH CHECK (
  EXISTS (SELECT 1 FROM studyx_review.conversations c WHERE c.id = notes.conversation_id AND c.workspace_id = notes.workspace_id)
  AND (message_id IS NULL OR EXISTS (
    SELECT 1 FROM studyx_review.messages m WHERE m.id = notes.message_id AND m.conversation_id = notes.conversation_id
  ))
);
CREATE INDEX review_notes_conversation_idx ON studyx_review.notes (conversation_id, created_at DESC, id DESC);

REVOKE ALL ON ALL TABLES IN SCHEMA studyx_review FROM PUBLIC, anon, authenticated;
GRANT SELECT ON studyx_review.conversations, studyx_review.messages, studyx_review.diagnostics,
  studyx_review.notes TO studyx_review_role;
GRANT INSERT (id, workspace_id, conversation_id, message_id, author_id, author_name, body)
  ON studyx_review.notes TO studyx_review_role;

COMMIT;
