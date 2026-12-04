-- A chat appointment is not a call-session record or a consent to dial.
CREATE TABLE public.agent_a_chat_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES public.channel_threads(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('offered','scheduled','sent','cancelled','expired','blocked')),
  scheduled_at timestamptz NOT NULL,
  topic text NOT NULL CHECK (length(topic) BETWEEN 1 AND 280),
  offer_message_id uuid REFERENCES public.messages(id) ON DELETE CASCADE,
  accepted_message_id uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  accepted_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  resume_text text,
  delivery_id uuid REFERENCES public.outbound_deliveries(id) ON DELETE SET NULL,
  result_reason text,
  CHECK (state <> 'offered' OR offer_message_id IS NOT NULL),
  CHECK (state <> 'scheduled' OR accepted_at IS NOT NULL)
);

ALTER TABLE public.agent_a_chat_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_a_chat_followups FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.agent_a_chat_followups TO service_role, orchestrator_role;
CREATE POLICY agent_a_chat_followups_orchestrator ON public.agent_a_chat_followups
  FOR ALL TO orchestrator_role USING (true) WITH CHECK (true);

CREATE UNIQUE INDEX agent_a_chat_followups_one_live_per_state
  ON public.agent_a_chat_followups (workspace_id, contact_id, conversation_id, state)
  WHERE state IN ('offered','scheduled');
CREATE INDEX agent_a_chat_followups_due_idx
  ON public.agent_a_chat_followups (scheduled_at, id) WHERE state = 'scheduled';
CREATE INDEX agent_a_chat_followups_sent_thread_idx
  ON public.agent_a_chat_followups (workspace_id, contact_id, conversation_id, scheduled_at)
  WHERE state = 'sent';
