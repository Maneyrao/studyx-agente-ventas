CREATE TABLE studyx_private.whatsapp_send_intents (
 workspace_id uuid NOT NULL,waba_id text NOT NULL,phone_number_id text NOT NULL,logical_key text NOT NULL,
 contact_id uuid NOT NULL,outbound_id uuid REFERENCES public.messages(id),attempt integer,trace_id uuid,
 owner text NOT NULL,revision bigint NOT NULL,route_token uuid NOT NULL UNIQUE,
 phase text NOT NULL CHECK(phase IN ('reserved','sending','settled','uncertain')),
 lease_until timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(workspace_id,waba_id,phone_number_id,logical_key),
 FOREIGN KEY(workspace_id,waba_id,phone_number_id) REFERENCES studyx_private.whatsapp_routes,
 FOREIGN KEY(workspace_id,contact_id) REFERENCES public.workspace_contacts(workspace_id,contact_id)
);
ALTER TABLE studyx_private.whatsapp_send_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_send_intents FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT SELECT ON studyx_private.whatsapp_send_intents TO orchestrator_role;
CREATE POLICY whatsapp_intent_scope ON studyx_private.whatsapp_send_intents FOR SELECT TO orchestrator_role USING(
 EXISTS(SELECT 1 FROM public.workspace_contacts wc JOIN public.workspaces w ON w.id=wc.workspace_id
 WHERE wc.workspace_id=whatsapp_send_intents.workspace_id AND wc.contact_id=whatsapp_send_intents.contact_id AND wc.lifecycle_status='active' AND w.status='active'));
CREATE FUNCTION studyx_private.whatsapp_send_reserve(w uuid,a text,p text,o text,v bigint,k text,c uuid,m uuid,n integer,t uuid)
 RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r studyx_private.whatsapp_routes;i studyx_private.whatsapp_send_intents;tok uuid:=gen_random_uuid();
BEGIN
 SELECT * INTO r FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p FOR UPDATE;
 IF r.workspace_id IS NULL OR r.owner<>o OR r.revision<>v OR o NOT IN ('meta','botpress') OR length(k) NOT BETWEEN 1 AND 512 THEN RETURN;END IF;
 IF c IS NULL AND m IS NOT NULL THEN SELECT contact_id INTO c FROM public.outbound_deliveries WHERE message_id=m;END IF;
 IF NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_scoped_identities si JOIN public.workspace_contacts wc ON wc.workspace_id=si.workspace_id AND wc.contact_id=si.contact_id
 JOIN public.workspaces ws ON ws.id=wc.workspace_id WHERE si.workspace_id=w AND si.waba_id=a AND si.phone_number_id=p AND si.contact_id=c AND wc.lifecycle_status='active' AND ws.status='active') THEN RETURN;END IF;
 SELECT * INTO i FROM studyx_private.whatsapp_send_intents WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND logical_key=k FOR UPDATE;
 IF i.logical_key IS NOT NULL AND (i.contact_id<>c OR i.outbound_id IS DISTINCT FROM m OR i.attempt IS DISTINCT FROM n OR i.trace_id IS DISTINCT FROM t) THEN RETURN;END IF;
 IF r.reservation_token IS NOT NULL AND NOT coalesce(i.route_token=r.reservation_token AND i.phase='reserved' AND i.lease_until<=clock_timestamp(),false) THEN RETURN;END IF;
 IF i.logical_key IS NOT NULL AND i.phase IN ('sending','uncertain') THEN RETURN;END IF;
 IF m IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.outbound_deliveries od JOIN public.agent_decision_outbound_parts part ON part.message_id=od.message_id
 JOIN public.agent_decisions ad ON ad.id=part.decision_id WHERE od.message_id=m AND od.contact_id=c AND od.attempt_count=n AND ad.trace_id=t
 AND od.physical_send_state='reserved' AND od.provider_message_id IS NULL AND od.state='leased') THEN RETURN;END IF;
 UPDATE studyx_private.whatsapp_routes SET reservation_token=tok,reservation_uncertain=false WHERE workspace_id=w AND waba_id=a AND phone_number_id=p RETURNING * INTO r;
 INSERT INTO studyx_private.whatsapp_send_intents(workspace_id,waba_id,phone_number_id,logical_key,contact_id,outbound_id,attempt,trace_id,owner,revision,route_token,phase,lease_until)
 VALUES(w,a,p,k,c,m,n,t,o,v,tok,'reserved',clock_timestamp()+interval '1 minute') ON CONFLICT(workspace_id,waba_id,phone_number_id,logical_key)
 DO UPDATE SET owner=o,revision=v,route_token=tok,phase='reserved',lease_until=excluded.lease_until;
 RETURN NEXT r;
END $$;
CREATE FUNCTION studyx_private.whatsapp_send_start(w uuid,a text,p text,t uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND reservation_token=t FOR UPDATE;
 IF NOT FOUND THEN RETURN false;END IF;
 UPDATE studyx_private.whatsapp_send_intents SET phase='sending' WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND route_token=t
 AND phase='reserved' AND lease_until>clock_timestamp();RETURN FOUND;
END $$;
-- Preserve existing operation while atomically closing its associated intent.
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_route_release(w uuid,a text,p text,t uuid,outcome text)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF outcome NOT IN ('confirmed','not_sent','uncertain') THEN RAISE EXCEPTION 'Invalid reservation outcome';END IF;
 UPDATE studyx_private.whatsapp_routes SET reservation_token=CASE WHEN outcome='uncertain' THEN t ELSE NULL END,reservation_uncertain=outcome='uncertain'
 WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND reservation_token=t;
 IF NOT FOUND THEN RETURN false;END IF;
 UPDATE studyx_private.whatsapp_send_intents SET phase=CASE WHEN outcome='uncertain' THEN 'uncertain' ELSE 'settled' END
 WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND route_token=t;RETURN true;
END $$;
REVOKE ALL ON FUNCTION studyx_private.whatsapp_send_reserve(uuid,text,text,text,bigint,text,uuid,uuid,integer,uuid),studyx_private.whatsapp_send_start(uuid,text,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_send_reserve(uuid,text,text,text,bigint,text,uuid,uuid,integer,uuid),studyx_private.whatsapp_send_start(uuid,text,text,uuid) TO orchestrator_role;
ALTER TABLE studyx_private.whatsapp_async_dispatches ADD COLUMN confirmed_refusal boolean NOT NULL DEFAULT false,
 ADD COLUMN request_count integer NOT NULL DEFAULT 0 CHECK(request_count BETWEEN 0 AND 3),ADD COLUMN retry_available_at timestamptz;
