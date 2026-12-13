-- A follow-up handed to the per-chat WhatsApp system lane (STUDYX_LANE_CHAT_FOLLOWUP) is 'queued':
-- composed and authorized by the cron, owned by the lane until its settler reports the final word.
ALTER TABLE public.agent_a_chat_followups DROP CONSTRAINT agent_a_chat_followups_state_check;
ALTER TABLE public.agent_a_chat_followups ADD CONSTRAINT agent_a_chat_followups_state_check
  CHECK (state IN ('offered','scheduled','queued','sent','cancelled','expired','blocked'));
