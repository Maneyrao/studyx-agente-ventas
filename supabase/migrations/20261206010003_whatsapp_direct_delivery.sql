CREATE TABLE studyx_private.whatsapp_direct_attempts (
 outbound_id uuid PRIMARY KEY REFERENCES public.messages(id), attempt integer NOT NULL CHECK(attempt>0),
 trace_id uuid NOT NULL, workspace_id uuid NOT NULL, waba_id text NOT NULL, phone_number_id text NOT NULL,
 revision bigint NOT NULL, route_token uuid NOT NULL, destination text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), provider_message_id text,
 accepted_at timestamptz, sent_at timestamptz, delivered_at timestamptz, read_at timestamptz, failed_at timestamptz,error_code text,
 FOREIGN KEY(workspace_id,waba_id,phone_number_id) REFERENCES studyx_private.whatsapp_routes,
 UNIQUE(workspace_id,waba_id,phone_number_id,provider_message_id)
);
ALTER TABLE studyx_private.whatsapp_direct_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_direct_attempts FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT SELECT,INSERT,UPDATE ON studyx_private.whatsapp_direct_attempts TO service_role;
CREATE TABLE studyx_private.whatsapp_async_dispatches (
 workspace_id uuid NOT NULL,contact_id uuid NOT NULL,idempotency_key text NOT NULL,route_token uuid NOT NULL,
 result jsonb,started_at timestamptz NOT NULL DEFAULT clock_timestamp(),settled_at timestamptz,
 PRIMARY KEY(workspace_id,contact_id,idempotency_key),
 FOREIGN KEY(workspace_id,contact_id) REFERENCES public.workspace_contacts(workspace_id,contact_id)
);
ALTER TABLE studyx_private.whatsapp_async_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON studyx_private.whatsapp_async_dispatches FROM PUBLIC,anon,authenticated,orchestrator_role;
GRANT SELECT,INSERT,UPDATE ON studyx_private.whatsapp_async_dispatches TO service_role;
-- Read only identities bound to active scoped routes and active tenant membership.
GRANT SELECT ON studyx_private.whatsapp_scoped_identities TO orchestrator_role;
CREATE POLICY whatsapp_identity_delivery_read ON studyx_private.whatsapp_scoped_identities FOR SELECT TO orchestrator_role USING (
 EXISTS(SELECT 1 FROM public.workspace_contacts wc JOIN public.workspaces w ON w.id=wc.workspace_id
 WHERE wc.workspace_id=whatsapp_scoped_identities.workspace_id AND wc.contact_id=whatsapp_scoped_identities.contact_id
 AND wc.lifecycle_status='active' AND w.status='active')
 AND EXISTS(SELECT 1 FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=whatsapp_scoped_identities.workspace_id
 AND r.waba_id=whatsapp_scoped_identities.waba_id AND r.phone_number_id=whatsapp_scoped_identities.phone_number_id));
GRANT SELECT,INSERT,UPDATE ON studyx_private.whatsapp_direct_attempts,studyx_private.whatsapp_async_dispatches TO orchestrator_role;
CREATE POLICY whatsapp_attempt_delivery_scope ON studyx_private.whatsapp_direct_attempts TO orchestrator_role USING (
 EXISTS(SELECT 1 FROM public.outbound_deliveries od JOIN studyx_private.whatsapp_scoped_identities si ON si.contact_id=od.contact_id
 WHERE od.message_id=whatsapp_direct_attempts.outbound_id AND si.workspace_id=whatsapp_direct_attempts.workspace_id
 AND si.waba_id=whatsapp_direct_attempts.waba_id AND si.phone_number_id=whatsapp_direct_attempts.phone_number_id))
 WITH CHECK(EXISTS(SELECT 1 FROM public.outbound_deliveries od JOIN studyx_private.whatsapp_scoped_identities si ON si.contact_id=od.contact_id
 WHERE od.message_id=whatsapp_direct_attempts.outbound_id AND si.workspace_id=whatsapp_direct_attempts.workspace_id
 AND si.waba_id=whatsapp_direct_attempts.waba_id AND si.phone_number_id=whatsapp_direct_attempts.phone_number_id));
CREATE POLICY whatsapp_async_delivery_scope ON studyx_private.whatsapp_async_dispatches TO orchestrator_role USING (
 EXISTS(SELECT 1 FROM public.workspace_contacts wc JOIN public.workspaces w ON w.id=wc.workspace_id
 WHERE wc.workspace_id=whatsapp_async_dispatches.workspace_id AND wc.contact_id=whatsapp_async_dispatches.contact_id
 AND wc.lifecycle_status='active' AND w.status='active')) WITH CHECK (
 EXISTS(SELECT 1 FROM public.workspace_contacts wc JOIN public.workspaces w ON w.id=wc.workspace_id
 WHERE wc.workspace_id=whatsapp_async_dispatches.workspace_id AND wc.contact_id=whatsapp_async_dispatches.contact_id
 AND wc.lifecycle_status='active' AND w.status='active'));
ALTER TABLE studyx_private.whatsapp_direct_attempts ADD COLUMN request_count integer NOT NULL DEFAULT 0 CHECK(request_count BETWEEN 0 AND 3),
 ADD COLUMN retry_available_at timestamptz;
