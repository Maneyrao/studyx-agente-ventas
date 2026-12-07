-- Preview migration deployment history is unknown: retain its immutable history; no shared database lookup authorized.
-- Additive scoped ownership. No secrets, phone-based history recovery or provider fallback.
CREATE TABLE studyx_private.whatsapp_routes (
 workspace_id uuid NOT NULL REFERENCES public.workspaces(id), waba_id text NOT NULL CHECK(waba_id ~ '^[0-9]{1,32}$'),
 phone_number_id text NOT NULL CHECK(phone_number_id ~ '^[0-9]{1,32}$'),
 owner text NOT NULL CHECK(owner IN ('botpress','meta','paused')), revision bigint NOT NULL DEFAULT 1 CHECK(revision > 0),
 reservation_token uuid, reservation_uncertain boolean NOT NULL DEFAULT false,
 PRIMARY KEY(workspace_id,waba_id,phone_number_id), CHECK(NOT reservation_uncertain OR reservation_token IS NOT NULL)
);
CREATE TABLE studyx_private.whatsapp_route_history (
 workspace_id uuid NOT NULL REFERENCES public.workspaces(id), waba_id text NOT NULL, phone_number_id text NOT NULL,
 revision bigint NOT NULL, owner text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,waba_id,phone_number_id,revision)
);
CREATE INDEX whatsapp_routes_reserved ON studyx_private.whatsapp_routes(workspace_id,waba_id,phone_number_id) WHERE reservation_token IS NOT NULL;
CREATE FUNCTION studyx_private.whatsapp_route_create(w uuid,a text,p text,o text)
 RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r studyx_private.whatsapp_routes;
BEGIN
 -- History makes removal fail closed, including accidental administrative deletion.
 IF EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history WHERE workspace_id=w AND waba_id=a AND phone_number_id=p) THEN RETURN; END IF;
 INSERT INTO studyx_private.whatsapp_routes(workspace_id,waba_id,phone_number_id,owner) VALUES(w,a,p,o)
 ON CONFLICT DO NOTHING RETURNING * INTO r;
 IF r.workspace_id IS NOT NULL THEN
 INSERT INTO studyx_private.whatsapp_route_history(workspace_id,waba_id,phone_number_id,revision,owner) VALUES(w,a,p,r.revision,r.owner);
 RETURN NEXT r; END IF;
END $$;
CREATE FUNCTION studyx_private.whatsapp_route_change(w uuid,a text,p text,v bigint,o text)
 RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE r studyx_private.whatsapp_routes;
BEGIN
 UPDATE studyx_private.whatsapp_routes SET owner=o,revision=revision+1
 WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND revision=v AND reservation_token IS NULL RETURNING * INTO r;
 IF r.workspace_id IS NOT NULL THEN
 INSERT INTO studyx_private.whatsapp_route_history(workspace_id,waba_id,phone_number_id,revision,owner) VALUES(w,a,p,r.revision,r.owner);
 RETURN NEXT r; END IF;
END $$;
CREATE FUNCTION studyx_private.whatsapp_route_reserve(w uuid,a text,p text,v bigint,o text)
 RETURNS SETOF studyx_private.whatsapp_routes LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 UPDATE studyx_private.whatsapp_routes SET reservation_token=gen_random_uuid(),reservation_uncertain=false
 WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND revision=v AND owner=o AND o IN ('meta','botpress')
 AND reservation_token IS NULL RETURNING *
$$;
CREATE FUNCTION studyx_private.whatsapp_route_release(w uuid,a text,p text,t uuid,outcome text)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF outcome NOT IN ('confirmed','not_sent','uncertain') THEN RAISE EXCEPTION 'Invalid reservation outcome'; END IF;
 UPDATE studyx_private.whatsapp_routes SET reservation_token=CASE WHEN outcome='uncertain' THEN t ELSE NULL END,
 reservation_uncertain=outcome='uncertain' WHERE workspace_id=w AND waba_id=a AND phone_number_id=p AND reservation_token=t;
 RETURN FOUND;
END $$;
CREATE TABLE studyx_private.whatsapp_scoped_identities (
 workspace_id uuid NOT NULL, waba_id text NOT NULL, phone_number_id text NOT NULL,
 sender_id text NOT NULL CHECK(length(sender_id) BETWEEN 1 AND 512), contact_id uuid NOT NULL,
 canonical_thread_id uuid NOT NULL, source_inbox_id uuid REFERENCES studyx_private.whatsapp_webhook_inbox(id),
 legacy_integration_id text, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,waba_id,phone_number_id,sender_id),
 FOREIGN KEY(workspace_id,waba_id,phone_number_id) REFERENCES studyx_private.whatsapp_routes,
 FOREIGN KEY(workspace_id,contact_id) REFERENCES public.workspace_contacts(workspace_id,contact_id),
 FOREIGN KEY(canonical_thread_id,contact_id) REFERENCES public.channel_threads(id,contact_id)
);
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_identity_bind_legacy(w uuid,a text,p text,i text,t uuid,s text)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 -- Caller supplies the verified WABA-to-number operational mapping. Existing immutable
 -- account binding AND immutable provider-verified inbound phone proof must agree. No contacts.phone join.
 INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id,legacy_integration_id)
 SELECT w,a,p,s,b.contact_id,t,i FROM public.channel_account_thread_bindings b
 WHERE b.workspace_id=w AND b.bot_phone_number_id=p AND b.integration_id=i AND b.canonical_thread_id=t
 AND EXISTS(SELECT 1 FROM public.channel_events e WHERE e.channel_thread_id=t AND e.contact_id=b.contact_id
   AND e.provider='botpress' AND e.integration_id=i AND e.direction='inbound'
   AND s ~ '^[1-9][0-9]{7,14}$' AND e.payload->>'phone_e164'='+'||s
   AND e.payload #>> '{message,metadata,bot_phone_number_id}'=p)
 ON CONFLICT DO NOTHING;
 RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION studyx_private.whatsapp_identity_resolve_incoming(w uuid,a text,p text,capture uuid)
 RETURNS TABLE(contact_id uuid,canonical_thread_id uuid,sender_id text,reply_window_expires_at timestamptz)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE incoming studyx_private.whatsapp_webhook_inbox; identity studyx_private.whatsapp_scoped_identities;
 sender text; cid uuid; tid uuid;
BEGIN
 SELECT * INTO incoming FROM studyx_private.whatsapp_webhook_inbox e
 WHERE e.id=capture AND e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message';
 IF incoming.id IS NULL OR NOT EXISTS(SELECT 1 FROM public.workspaces WHERE id=w AND status='active')
 OR NOT EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes WHERE workspace_id=w AND waba_id=a AND phone_number_id=p) THEN RETURN; END IF;
 sender:=incoming.payload #>> '{message,from}';
 IF sender IS NULL OR length(sender) NOT BETWEEN 1 AND 512 THEN RETURN; END IF;
 -- Serialize only this identity; no external work or route reservation is held here.
 PERFORM pg_advisory_xact_lock(hashtextextended(w::text||':'||a||':'||p||':'||sender,0));
 SELECT * INTO identity FROM studyx_private.whatsapp_scoped_identities si
 WHERE si.workspace_id=w AND si.waba_id=a AND si.phone_number_id=p AND si.sender_id=sender;
 IF identity.contact_id IS NULL THEN
  -- BSUID-only bootstrap requires a compatible contacts.phone design. Hold, never invent.
  IF sender !~ '^[1-9][0-9]{7,14}$' OR sender LIKE '999%' THEN RETURN; END IF;
  -- A global phone collision is NOT proof of customer continuity in this business.
  INSERT INTO public.contacts(phone,channel_origin) VALUES('+'||sender,'whatsapp') ON CONFLICT(phone) DO NOTHING RETURNING id INTO cid;
  IF cid IS NULL THEN RETURN; END IF;
  INSERT INTO public.workspace_contacts(workspace_id,contact_id,source_channel) VALUES(w,cid,'whatsapp');
  INSERT INTO public.channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
  VALUES(cid,'whatsapp_cloud',a||':'||p,'whatsapp',sender,jsonb_build_object('workspace_id',w,'business_account_id',a,'bot_phone_number_id',p,'external_user_id',sender)) RETURNING id INTO tid;
  INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id,source_inbox_id)
  VALUES(w,a,p,sender,cid,tid,capture) RETURNING * INTO identity;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.workspace_contacts wc JOIN public.contacts c ON c.id=wc.contact_id
  JOIN public.channel_threads t ON t.id=identity.canonical_thread_id AND t.contact_id=c.id
  WHERE wc.workspace_id=w AND wc.contact_id=identity.contact_id AND wc.lifecycle_status='active'
  AND c.deleted_at IS NULL AND (c.lifecycle_status IS NULL OR c.lifecycle_status='active')
  AND c.status<>'inactivo' AND t.unusable_at IS NULL) THEN RETURN; END IF;
 RETURN QUERY SELECT identity.contact_id,identity.canonical_thread_id,sender,
  (SELECT max(e.occurred_at)+interval '24 hours' FROM studyx_private.whatsapp_webhook_inbox e
   WHERE e.workspace_id=w AND e.business_account_id=a AND e.phone_number_id=p AND e.kind='message'
   AND e.payload #>> '{message,from}'=sender AND e.occurred_at<=now());
END $$;
ALTER TABLE studyx_private.whatsapp_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE studyx_private.whatsapp_route_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE studyx_private.whatsapp_scoped_identities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_routes,studyx_private.whatsapp_route_history,studyx_private.whatsapp_scoped_identities FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT SELECT ON studyx_private.whatsapp_routes,studyx_private.whatsapp_route_history TO orchestrator_role;
CREATE POLICY whatsapp_routes_read ON studyx_private.whatsapp_routes FOR SELECT TO orchestrator_role USING(true);
CREATE POLICY whatsapp_route_history_read ON studyx_private.whatsapp_route_history FOR SELECT TO orchestrator_role USING(true);
REVOKE ALL ON FUNCTION studyx_private.whatsapp_route_create(uuid,text,text,text),studyx_private.whatsapp_route_change(uuid,text,text,bigint,text),studyx_private.whatsapp_route_reserve(uuid,text,text,bigint,text),studyx_private.whatsapp_route_release(uuid,text,text,uuid,text),studyx_private.whatsapp_identity_bind_legacy(uuid,text,text,text,uuid,text),studyx_private.whatsapp_identity_resolve_incoming(uuid,text,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.whatsapp_route_reserve(uuid,text,text,bigint,text),studyx_private.whatsapp_route_release(uuid,text,text,uuid,text),studyx_private.whatsapp_identity_resolve_incoming(uuid,text,text,uuid) TO orchestrator_role;
-- Route creation/change and legacy binding deliberately require an operational admin,
-- never the orchestrator sender. Coordinator can expose a separate maintenance role.
