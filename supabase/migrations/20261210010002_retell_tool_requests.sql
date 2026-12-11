-- One receipt per HTTP invocation, including retries. Business idempotency remains independent.
CREATE TABLE studyx_private.retell_tool_requests (
  request_id uuid PRIMARY KEY,
  tool text NOT NULL CHECK (tool IN ('consultar_curso','consultar_oferta','guardar_datos_contacto',
    'registrar_resultado','enviar_link_pago','verificar_pago','enviar_material',
    'derivar_a_asesor_humano','agendar_seguimiento')),
  received_at timestamptz NOT NULL,
  completed_at timestamptz,
  -- Unverified lookup hint for a rejected envelope. Never used to establish ownership.
  reported_call_hash text CHECK (reported_call_hash ~ '^[a-f0-9]{64}$'),
  call_id uuid,
  workspace_id uuid,
  delivery_id uuid,
  material_type text CHECK (material_type IN ('catalogo','temario','testimonios','acceso_campus','comprobante')),
  phase text NOT NULL CHECK (phase IN ('received','configuration','authentication','validation','correlation','execution')),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  accepted boolean,
  error_code text CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  send_state text CHECK (send_state IN ('submitted','unconfirmed','rejected')),
  CHECK ((completed_at IS NULL) = (accepted IS NULL))
);
CREATE INDEX retell_tool_requests_call_idx ON studyx_private.retell_tool_requests(call_id,received_at);
CREATE INDEX retell_tool_requests_time_idx ON studyx_private.retell_tool_requests(received_at);
REVOKE ALL ON studyx_private.retell_tool_requests FROM PUBLIC,anon,authenticated,orchestrator_role;

-- Restrict the runtime to a write-only interface. Resolve scope and delivery from verified records.
CREATE FUNCTION studyx_private.record_retell_tool_request(
  rid uuid, kind text, received timestamptz, step text, cid uuid, did uuid, material text,
  status_code integer, ok boolean, failure text, dispatch text, reported_hash text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  verified_call uuid;
  tenant uuid;
  delivery uuid;
BEGIN
  IF cid IS NOT NULL THEN
    SELECT c.id,c.workspace_id,d.id INTO verified_call,tenant,delivery
    FROM public.call_sessions c LEFT JOIN public.outbound_deliveries d
      ON d.id=did AND d.contact_id=c.contact_id AND d.conversation_id=c.conversation_id
    WHERE c.id=cid AND c.provider='retell';
  END IF;
  INSERT INTO studyx_private.retell_tool_requests AS r
    (request_id,tool,received_at,phase,call_id,workspace_id,delivery_id,material_type,
     http_status,accepted,error_code,send_state,reported_call_hash,completed_at)
  VALUES (rid,kind,received,step,verified_call,tenant,delivery,material,status_code,ok,failure,dispatch,reported_hash,
    CASE WHEN ok IS NOT NULL THEN clock_timestamp() END)
  ON CONFLICT (request_id) DO UPDATE SET
    reported_call_hash=excluded.reported_call_hash,phase=excluded.phase,call_id=excluded.call_id,workspace_id=excluded.workspace_id,
    delivery_id=excluded.delivery_id,material_type=excluded.material_type,http_status=excluded.http_status,
    accepted=excluded.accepted,error_code=excluded.error_code,send_state=excluded.send_state,
    completed_at=excluded.completed_at
  WHERE r.completed_at IS NULL AND r.tool=excluded.tool AND excluded.phase <> 'received'
    AND (r.call_id IS NULL OR r.call_id=excluded.call_id);
END
$$;
REVOKE ALL ON FUNCTION studyx_private.record_retell_tool_request(uuid,text,timestamptz,text,uuid,uuid,text,integer,boolean,text,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION studyx_private.record_retell_tool_request(uuid,text,timestamptz,text,uuid,uuid,text,integer,boolean,text,text,text)
  TO orchestrator_role;
