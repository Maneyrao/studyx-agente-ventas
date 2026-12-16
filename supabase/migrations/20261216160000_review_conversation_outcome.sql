BEGIN;
SET LOCAL lock_timeout = '900ms';

-- Manual reason for a chat that did not end in a sale. Same pattern as ratings:
-- append-only, the last row wins, previous ones keep author and time.
CREATE TABLE studyx_review.outcome_reasons (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN (
    'precio', 'no_es_momento', 'no_era_el_curso', 'compro_en_otro_lado',
    'solo_consulta', 'spam_o_equivocado', 'otro', 'sin_motivo'
  )),
  reason_note text CHECK (reason_note IS NULL OR char_length(reason_note) <= 200),
  author_id uuid NOT NULL,
  author_name text NOT NULL CHECK (char_length(btrim(author_name)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX review_outcome_reasons_conversation_idx
  ON studyx_review.outcome_reasons (conversation_id, workspace_id, created_at DESC, id DESC);
ALTER TABLE studyx_review.outcome_reasons ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_outcome_reasons_select ON studyx_review.outcome_reasons FOR SELECT TO studyx_review_role
USING (EXISTS (
  SELECT 1 FROM studyx_review.conversations c
  WHERE c.id = outcome_reasons.conversation_id AND c.workspace_id = outcome_reasons.workspace_id
));
CREATE POLICY review_outcome_reasons_insert ON studyx_review.outcome_reasons FOR INSERT TO studyx_review_role
WITH CHECK (EXISTS (
  SELECT 1 FROM studyx_review.conversations c
  WHERE c.id = outcome_reasons.conversation_id AND c.workspace_id = outcome_reasons.workspace_id
));

-- Existing columns keep name and order. New ones go at the end.
-- outcome: first that applies of compro, venta_caida, sin_respuesta, en_curso, cerrada.
CREATE OR REPLACE VIEW studyx_review.conversation_index WITH (security_barrier = true) AS
SELECT c.id, c.contact_name, c.phone_suffix, c.channel, c.status, c.last_turn_at,
       NULLIF(latest.rating, 'unrated') AS rating,
       CASE WHEN latest.rating <> 'unrated' THEN latest.author_name END AS rated_by,
       CASE WHEN latest.rating <> 'unrated' THEN latest.created_at END AS rated_at,
       sale.purchased,
       CASE
         WHEN sale.purchased THEN 'compro'
         WHEN lost.detail IS NOT NULL THEN 'venta_caida'
         -- The client stayed silent after Emma spoke (bot follow-ups included) ...
         WHEN last_in.id IS NOT NULL AND last_in.created_at < now() - interval '48 hours' AND EXISTS (
           SELECT 1 FROM public.messages o
           WHERE o.conversation_id = c.id AND o.contact_id = c.contact_id AND o.direction = 'outbound'
             AND coalesce(o.metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call')
             AND (o.created_at, coalesce(o.conversation_seq, 0), o.part_index, o.id)
               > (last_in.created_at, coalesce(last_in.conversation_seq, 0), last_in.part_index, last_in.id)
         ) THEN 'sin_respuesta'
         -- ... or Emma wrote and the client never did.
         WHEN last_in.id IS NULL AND last_out.at < now() - interval '48 hours' THEN 'sin_respuesta'
         WHEN last_in.created_at > now() - interval '48 hours' THEN 'en_curso'
         ELSE 'cerrada'
       END AS outcome,
       CASE WHEN NOT sale.purchased THEN lost.detail END AS outcome_detail,
       EXISTS (
         SELECT 1 FROM public.call_sessions s
         WHERE s.conversation_id = c.id AND s.contact_id = c.contact_id AND s.workspace_id = c.workspace_id
       ) AS had_call,
       EXISTS (
         SELECT 1 FROM public.conversation_sales_context_states_v1 h
         WHERE h.conversation_id = c.id AND h.contact_id = c.contact_id AND h.workspace_id = c.workspace_id
           AND h.human_review_requested_at IS NOT NULL
       ) AS human_review,
       NULLIF(reason.reason, 'sin_motivo') AS outcome_reason,
       CASE WHEN reason.reason <> 'sin_motivo' THEN reason.author_name END AS reason_by,
       CASE WHEN reason.reason <> 'sin_motivo' THEN reason.created_at END AS reason_at,
       CASE WHEN reason.reason <> 'sin_motivo' THEN reason.reason_note END AS reason_note
FROM studyx_review.conversations c
LEFT JOIN LATERAL (
  SELECT r.rating, r.author_name, r.created_at FROM studyx_review.ratings r
  WHERE r.conversation_id = c.id AND r.workspace_id = c.workspace_id
  ORDER BY r.created_at DESC, r.id DESC LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.source_conversation_id = c.id AND p.workspace_id = c.workspace_id
      AND p.contact_id = c.contact_id AND p.provider = 'stripe'
      AND p.environment = 'live' AND p.status = 'paid' AND p.paid_at IS NOT NULL
      AND NOT (p.plan_code IS NULL AND p.amount = 0.5)
      AND NOT EXISTS (SELECT 1 FROM public.payment_intent_supersessions s WHERE s.payment_id = p.id)
  ) AS purchased
) sale ON true
-- The LAST real payment attempt of this chat decides (paid wins earlier, through `purchased`).
-- An attempt in progress (pending and not expired, reserved, creating_checkout,
-- creation_ambiguous) is not a lost sale, and neither is a paid one.
LEFT JOIN LATERAL (
  SELECT CASE
           WHEN p.status = 'refunded' THEN 'devuelto'
           WHEN p.status = 'failed' THEN 'pago_fallido'
           WHEN p.status = 'expired' OR (p.status = 'pending' AND p.checkout_expires_at < now()) THEN 'link_vencido'
         END AS detail
  FROM public.payments p
  WHERE p.source_conversation_id = c.id AND p.workspace_id = c.workspace_id
    AND p.contact_id = c.contact_id AND p.provider = 'stripe' AND p.environment = 'live'
    AND NOT (p.plan_code IS NULL AND p.amount = 0.5)
    AND NOT EXISTS (SELECT 1 FROM public.payment_intent_supersessions s WHERE s.payment_id = p.id)
  ORDER BY p.created_at DESC, p.id DESC LIMIT 1
) lost ON true
-- Messages of manual calls do not count. Same order as the thread.
LEFT JOIN LATERAL (
  SELECT m.id, m.created_at, m.conversation_seq, m.part_index FROM public.messages m
  WHERE m.conversation_id = c.id AND m.contact_id = c.contact_id AND m.direction = 'inbound'
    AND coalesce(m.metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call')
  ORDER BY m.created_at DESC, coalesce(m.conversation_seq, 0) DESC, m.part_index DESC, m.id DESC LIMIT 1
) last_in ON true
LEFT JOIN LATERAL (
  SELECT max(m.created_at) AS at FROM public.messages m
  WHERE m.conversation_id = c.id AND m.contact_id = c.contact_id AND m.direction = 'outbound'
    AND coalesce(m.metadata->>'origin', '') NOT IN ('dashboard_manual_call', 'operator_manual_call')
) last_out ON true
LEFT JOIN LATERAL (
  SELECT r.reason, r.reason_note, r.author_name, r.created_at FROM studyx_review.outcome_reasons r
  WHERE r.conversation_id = c.id AND r.workspace_id = c.workspace_id
  ORDER BY r.created_at DESC, r.id DESC LIMIT 1
) reason ON true;

REVOKE ALL ON studyx_review.outcome_reasons FROM PUBLIC, anon, authenticated;
GRANT SELECT ON studyx_review.outcome_reasons TO studyx_review_role;
GRANT INSERT (id, workspace_id, conversation_id, reason, reason_note, author_id, author_name)
  ON studyx_review.outcome_reasons TO studyx_review_role;

COMMIT;
