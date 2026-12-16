BEGIN;

CREATE TABLE studyx_review.ratings (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  rating text NOT NULL CHECK (rating IN ('positive', 'neutral', 'negative', 'unrated')),
  author_id uuid NOT NULL,
  author_name text NOT NULL CHECK (char_length(btrim(author_name)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The last review wins, but previous classifications keep their author and time.
CREATE INDEX review_ratings_conversation_idx
  ON studyx_review.ratings (conversation_id, workspace_id, created_at DESC, id DESC);
ALTER TABLE studyx_review.ratings ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_ratings_select ON studyx_review.ratings FOR SELECT TO studyx_review_role
USING (EXISTS (
  SELECT 1 FROM studyx_review.conversations c
  WHERE c.id = ratings.conversation_id AND c.workspace_id = ratings.workspace_id
));
CREATE POLICY review_ratings_insert ON studyx_review.ratings FOR INSERT TO studyx_review_role
WITH CHECK (EXISTS (
  SELECT 1 FROM studyx_review.conversations c
  WHERE c.id = ratings.conversation_id AND c.workspace_id = ratings.workspace_id
));

-- Only expose whether this exact chat has a verified sale. This private
-- projection never exposes IDs, amounts, credentials or checkout links.
CREATE VIEW studyx_review.conversation_index WITH (security_barrier = true) AS
SELECT c.id, c.contact_name, c.phone_suffix, c.channel, c.status, c.last_turn_at,
       NULLIF(latest.rating, 'unrated') AS rating,
       CASE WHEN latest.rating <> 'unrated' THEN latest.author_name END AS rated_by,
       CASE WHEN latest.rating <> 'unrated' THEN latest.created_at END AS rated_at,
       EXISTS (
         SELECT 1 FROM public.payments p
         WHERE p.source_conversation_id = c.id AND p.workspace_id = c.workspace_id
           AND p.contact_id = c.contact_id AND p.provider = 'stripe'
           AND p.environment = 'live' AND p.status = 'paid' AND p.paid_at IS NOT NULL
           AND NOT (p.plan_code IS NULL AND p.amount = 0.5)
           AND NOT EXISTS (SELECT 1 FROM public.payment_intent_supersessions s WHERE s.payment_id = p.id)
       ) AS purchased
FROM studyx_review.conversations c
LEFT JOIN LATERAL (
  SELECT r.rating, r.author_name, r.created_at FROM studyx_review.ratings r
  WHERE r.conversation_id = c.id AND r.workspace_id = c.workspace_id
  ORDER BY r.created_at DESC, r.id DESC LIMIT 1
) latest ON true;

REVOKE ALL ON studyx_review.ratings, studyx_review.conversation_index FROM PUBLIC, anon, authenticated;
GRANT SELECT ON studyx_review.ratings, studyx_review.conversation_index TO studyx_review_role;
GRANT INSERT (id, workspace_id, conversation_id, rating, author_id, author_name)
  ON studyx_review.ratings TO studyx_review_role;

COMMIT;
