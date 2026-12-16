BEGIN;
SET LOCAL lock_timeout = '900ms';

-- The previous projection only reserved credentials written as "contraseña:".
-- Prose such as "tu contraseña es Abc123" or "password = x" stayed visible.
-- Reserve any message that mentions an access credential, whatever separator
-- follows. Over-reserving a sales message is acceptable; leaking access is not.
-- Bare "clave" in prose is excluded on purpose ("es clave"); a labelled "clave:" is not.
CREATE OR REPLACE VIEW studyx_review.messages WITH (security_barrier = true) AS
SELECT m.id, c.id AS conversation_id, m.direction, m.conversation_seq, m.part_index,
       public.message_occurrence_v1(m.metadata, m.created_at) AS occurred_at,
       d.state AS delivery_state,
       CASE
         WHEN d.idempotency_key ~ '^post-sale:.*:(access_ready|access_delayed)$'
           OR (m.metadata->>'origin' = 'direct_outbound'
               AND m.metadata->>'idempotency_key' ~ '^post-sale:.*:(access_ready|access_delayed)$')
           OR m.content ~* '(contrase(n|ñ|Ñ)a|password|passwd|clave de acceso|usuario y clave|pin de acceso)'
           -- Keep the labelled form of the previous rule: "Clave: x", "PIN = 1234", "pwd: x".
           OR m.content ~* '(clave|pin|pass|pwd)[[:blank:]*_]*[:=]'
         THEN '[Mensaje reservado por contener datos de acceso]'
         ELSE m.content
       END AS content
FROM studyx_review.conversations c
JOIN public.messages m ON m.conversation_id = c.id AND m.contact_id = c.contact_id
LEFT JOIN public.outbound_deliveries d ON d.message_id = m.id AND d.conversation_id = c.id
  AND d.contact_id = c.contact_id
WHERE coalesce(m.metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call');

COMMIT;
