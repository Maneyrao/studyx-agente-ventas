-- A scan checkpoint, not a job queue: no payload, due time, lease or executor.
-- Held/uncertain operations must not starve later eligible continuations.
CREATE TABLE studyx_private.whatsapp_continuation_checks (
 workspace_id uuid NOT NULL, waba_id text NOT NULL, phone_number_id text NOT NULL,
 revision bigint NOT NULL, decision_id uuid NOT NULL REFERENCES public.agent_decisions(id),
 checked_at timestamptz NOT NULL,
 PRIMARY KEY(workspace_id,waba_id,phone_number_id,revision,decision_id),
 FOREIGN KEY(workspace_id,waba_id,phone_number_id,revision)
   REFERENCES studyx_private.whatsapp_route_history(workspace_id,waba_id,phone_number_id,revision)
);
CREATE INDEX whatsapp_continuation_checks_scan ON studyx_private.whatsapp_continuation_checks
 (workspace_id,waba_id,phone_number_id,revision,checked_at,decision_id);
REVOKE ALL ON studyx_private.whatsapp_continuation_checks FROM PUBLIC,anon,authenticated;
GRANT SELECT ON studyx_private.whatsapp_continuation_checks TO orchestrator_role,service_role;

CREATE FUNCTION studyx_private.whatsapp_continuation_touch(w uuid,a text,p text,v bigint,d uuid)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO studyx_private.whatsapp_continuation_checks(workspace_id,waba_id,phone_number_id,revision,decision_id,checked_at)
 SELECT w,a,p,v,d,clock_timestamp() FROM public.agent_decisions decision
 JOIN public.messages message ON message.id=decision.turn_id
 JOIN public.conversations conversation ON conversation.id=message.conversation_id AND conversation.contact_id=message.contact_id
 JOIN studyx_private.whatsapp_scoped_identities identity ON identity.canonical_thread_id=conversation.channel_thread_id AND identity.contact_id=message.contact_id
 JOIN studyx_private.whatsapp_routes route ON route.workspace_id=identity.workspace_id AND route.waba_id=identity.waba_id AND route.phone_number_id=identity.phone_number_id
 WHERE decision.id=d AND identity.workspace_id=w AND identity.waba_id=a AND identity.phone_number_id=p
   AND route.owner='meta' AND route.revision=v
 ON CONFLICT(workspace_id,waba_id,phone_number_id,revision,decision_id)
 DO UPDATE SET checked_at=greatest(whatsapp_continuation_checks.checked_at,excluded.checked_at);
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_continuation_touch(uuid,text,text,bigint,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_continuation_touch(uuid,text,text,bigint,uuid) TO orchestrator_role,service_role;
