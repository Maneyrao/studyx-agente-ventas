import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresRetellOrchestrationStore } from '@/features/calls/adapters/postgres-retell-orchestration-store';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { PostgresRetellContactToolStore } from '@/features/calls/adapters/postgres-retell-tools';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { handleRetellToolRequest } from '@/features/calls/application/retell-tools';
import { mapRetellLifecycleEvent } from '@/features/calls/adapters/retell-lifecycle';
import { buildPostCallNarrativeEgress } from '@/features/calls/domain/post-call-narrative-egress';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { openIndependentLocalTestDatabases } from '../helpers/db';
import { seedTerminalCall } from '../helpers/post-call-http-seed';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
afterAll(async () => { await sql.end(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
async function prepare() {
  const call = await seedTerminalCall({ status: 'failed', analysis_status: 'pending', provider: 'retell' });
  const [identity] = await sql`SELECT c.phone,v.channel_thread_id AS thread_id FROM contacts c
    JOIN conversations v ON v.contact_id=c.id WHERE c.id=${call.contactId}::uuid AND v.id=${call.conversationId}::uuid`;
  const scope = { workspaceId: call.workspaceId, wabaId: '901', phoneNumberId: '902' };
  stubWhatsAppPilotFixture(scope, identity.phone, ['turn', 'message', 'call', 'followup']);
  for (const [key, value] of Object.entries({ STUDYX_WHATSAPP_DIRECT_ENABLED: 'true', WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic-local-token',
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: scope.phoneNumberId, WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0' })) vi.stubEnv(key, value);
  const routes = new PostgresWhatsAppRouteStore(sql);
  await routes.create(scope, 'meta');
  await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
    VALUES(${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${identity.phone.slice(1)},${call.contactId}::uuid,${identity.thread_id}::uuid)`;
  await sql`UPDATE call_sessions SET provider_call_id=NULL,whatsapp_route=studyx_private.followup_route_snapshot(conversation_id) WHERE id=${call.callId}::uuid`;
  const [workspace] = await sql`SELECT slug FROM workspaces WHERE id=${scope.workspaceId}::uuid`;
  const id = 'wamid.window.' + randomUUID();
  await captureWhatsAppWebhookBatch(workspace.slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
    { kind: 'message', message_id: id, status: '', occurred_at: new Date(Date.now()-11*60_000).toISOString(), payload: {
      message: { id, from: identity.phone.slice(1), type: 'text', text: { body: 'Consulta de prueba.' } } } },
  ], sql);
  const store = new PostgresPostCallFollowupStore(sql);
  const run = () => runPostCallFollowup({ call_id: call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
    store, composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.', sendOutbound: createManagedOutboundSender(sql),
  });
  return { call, scope, routes, store, run, windowMessageId: id, workspaceSlug: workspace.slug, senderId: identity.phone.slice(1) };
}
async function markers(callId: string) {
  const [row] = await sql`SELECT count(*)::int n FROM channel_events WHERE external_event_id=${'system:call_result:' + callId}`;
  return row.n;
}
function transport(uncertain = false) {
  const request = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'graph.facebook.com' || !url.pathname.endsWith('/902/messages')) throw new Error('UNEXPECTED_EXTERNAL_TRANSPORT');
    if (uncertain) throw new Error('SIMULATED_NETWORK_RESULT_UNKNOWN');
    return Response.json({ messages: [{ id: 'wamid.fixture.' + randomUUID() }] });
  });
  vi.stubGlobal('fetch', request);
  return request;
}
async function captureOnly(fixture: Awaited<ReturnType<typeof prepare>>, overrides: {
  id?: string; occurredAt?: string; sender?: string; phoneNumberId?: string; wabaId?: string; workspaceSlug?: string; status?: boolean;
} = {}) {
  const id=overrides.id ?? 'wamid.capture.'+randomUUID();
  const event = overrides.status
    ? { kind: 'status' as const, message_id: id, status: 'delivered', occurred_at: overrides.occurredAt ?? new Date().toISOString(),
      payload: { status: { id, status: 'delivered' } } }
    : { kind: 'message' as const, message_id: id, status: '' as const, occurred_at: overrides.occurredAt ?? new Date().toISOString(),
      payload: { message: { id, from: overrides.sender ?? fixture.senderId, type: 'text', text: { body: 'Nueva captura sintética.' } } } };
  return captureWhatsAppWebhookBatch(overrides.workspaceSlug ?? fixture.workspaceSlug, {
    businessAccountId: overrides.wabaId ?? fixture.scope.wabaId, phoneNumberId: overrides.phoneNumberId ?? fixture.scope.phoneNumberId,
  }, [event], sql);
}

async function scheduleSameCall(fixture: Awaited<ReturnType<typeof prepare>>) {
  vi.stubEnv('STUDYX_CALL_APPOINTMENTS_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', fixture.scope.wabaId);
  const [workspace] = await sql`SELECT slug FROM workspaces WHERE id=${fixture.call.workspaceId}::uuid`;
  const callStore = new PostgresCallStore(sql);
  const dependencies = { apiKey: '', requireRetellSignature: false, toolsSecret: 'synthetic-tools',
    workspaceSlug: workspace.slug, calls: callStore, contacts: new PostgresRetellContactToolStore(sql),
    business: new PostgresBusinessContextStore(sql), sheets: null,
    orchestration: new PostgresRetellOrchestrationStore(sql) };
  const invoke = (name: 'agendar_seguimiento' | 'registrar_resultado', args: unknown) => handleRetellToolRequest(new Request('http://localhost/retell/tools', {
    method: 'POST', headers: { 'x-studyx-tools-secret': 'synthetic-tools' }, body: JSON.stringify({
      name, call: { call_id: fixture.call.providerCallId, metadata: { internal_call_id: fixture.call.callId,
        contact_id: fixture.call.contactId, conversation_id: fixture.call.conversationId } }, args,
    }),
  }), name, dependencies);
  const scheduled = await invoke('agendar_seguimiento', { cuando: new Date(Date.now()+60*60_000).toISOString(),
    canal: 'llamada', motivo: 'Cliente confirmó el horario.', confirmado_por_cliente: true });
  expect(await scheduled.json()).toMatchObject({ ok: true, seguimiento: { confirmado: true, agendado: true } });
  const registered = await invoke('registrar_resultado', { resultado: 'seguimiento_agendado', resumen: 'Cliente confirmó una cita futura.' });
  expect(await registered.json()).toMatchObject({ ok: true, recorded: true });
}

run('post-call Meta managed recovery with real PostgreSQL and simulated transport', () => {
  it.each(['status', 'duplicate', 'historical', 'other_sender', 'other_number', 'other_waba', 'other_workspace', 'call_origin'] as const)(
    'does not treat %s as a new scoped customer turn', async kind => {
      const fixture=await prepare();
      const request=transport();
      const result=await runPostCallFollowup({ call_id:fixture.call.callId,trace_id:randomUUID(),grace_seconds:0 },{
        store:fixture.store,sendOutbound:createManagedOutboundSender(sql),composeFollowup:async()=>{
          if(kind==='status') await captureOnly(fixture,{status:true});
          else if(kind==='duplicate') await captureOnly(fixture,{id:fixture.windowMessageId});
          else if(kind==='historical') await captureOnly(fixture,{occurredAt:new Date(Date.now()-20*60_000).toISOString()});
          else if(kind==='other_sender') await captureOnly(fixture,{sender:'5491100000000'});
          else if(kind==='other_number') await captureOnly(fixture,{phoneNumberId:'903'});
          else if(kind==='other_waba') await captureOnly(fixture,{wabaId:'904'});
          else if(kind==='other_workspace') {
            const [workspace]=await sql`INSERT INTO workspaces(slug,display_name,environment,status)
              VALUES(${'other-capture-'+randomUUID()},'Other fixture','sandbox','active') RETURNING slug`;
            await captureOnly(fixture,{workspaceSlug:workspace.slug});
          } else {
            const id='wamid.origin.'+randomUUID();
            await captureOnly(fixture,{id});
            const [event]=await sql`INSERT INTO channel_events(provider,integration_id,channel,event_kind,direction,
              external_event_id,external_message_id,external_conversation_id,payload_hash,payload,contact_id,channel_thread_id,status,processed_at)
              SELECT 'whatsapp_cloud',${fixture.scope.wabaId+':'+fixture.scope.phoneNumberId},e.channel,e.event_kind,e.direction,
                ${id},${id},e.external_conversation_id,e.payload_hash,e.payload,e.contact_id,e.channel_thread_id,e.status,e.processed_at
              FROM call_sessions cs JOIN messages m ON m.id=cs.source_turn_id JOIN channel_events e ON e.id=m.source_event_id
              WHERE cs.id=${fixture.call.callId}::uuid RETURNING id`;
            await sql`UPDATE messages SET source_event_id=${event.id}::uuid WHERE id=(SELECT source_turn_id FROM call_sessions WHERE id=${fixture.call.callId}::uuid)`;
          }
          return 'Podemos continuar por aquí con tu consulta.';
        },
      });
      expect(result.findings).toContainEqual(expect.objectContaining({action:'send'}));
      expect(result.sent).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
    });

  it('reconciles blocked accepted delivery before policy checks and advances a limit=1 sweep',async()=>{
    const prior=await prepare();
    const request=transport();
    const failedMarker=vi.spyOn(prior.store,'markFollowupCompleted').mockRejectedValueOnce(new Error('SIMULATED_MARKER_CRASH'));
    expect((await prior.run()).failed).toBe(1);
    failedMarker.mockRestore();
    await sql`SELECT * FROM record_contact_permission_event(${'blocked-accepted:'+randomUUID()},${prior.call.contactId}::uuid,
      'whatsapp','revoked','test_setup',NULL,'{}'::jsonb,now())`;
    const fresh=await prepare();
    const ids=[prior.call.callId,fresh.call.callId];
    const bounded=Object.create(prior.store) as PostgresPostCallFollowupStore;
    // Scope this two-contact limit=1 fixture away from unrelated retained DB rows.
    bounded.listPendingFollowups=async input=>(await Promise.all(ids.map(callId=>prior.store.listPendingFollowups({
      ...input,call_id:callId,limit:1,
    })))).flat().slice(0,input.limit);
    let compositions=0;
    const sweep=()=>runPostCallFollowup({trace_id:randomUUID(),limit:1,grace_seconds:0},{store:bounded,
      composeFollowup:async()=>{compositions++;return 'Podemos continuar por aquí con tu consulta.';},sendOutbound:createManagedOutboundSender(sql)});
    try{
      const recovered=await sweep();
      expect(recovered.findings).toContainEqual(expect.objectContaining({call_id:prior.call.callId,reason:'PROVIDER_ACCEPTANCE_RECONCILED'}));
      expect(await markers(prior.call.callId)).toBe(1);
      expect(compositions).toBe(0);
      expect(request).toHaveBeenCalledTimes(1);
      const [marker]=await sql`SELECT payload FROM channel_events WHERE external_event_id=${'system:call_result:'+prior.call.callId}`;
      expect(marker.payload.followup).toBeNull();
      const [decisions]=await sql`SELECT count(*)::int n FROM agent_decisions d JOIN messages m ON m.id=d.turn_id WHERE m.metadata->>'call_id'=${prior.call.callId}`;
      expect(decisions.n).toBe(0);
      const [permission]=await sql`SELECT consent_status FROM contact_channel_permissions WHERE contact_id=${prior.call.contactId}::uuid AND channel='whatsapp'`;
      expect(permission.consent_status).toBe('revoked');
      expect((await sweep()).findings).toContainEqual(expect.objectContaining({call_id:fresh.call.callId,action:'send'}));
      await sweep();
      expect(compositions).toBe(1);
      expect(request).toHaveBeenCalledTimes(2);
    }finally{await sql`UPDATE call_sessions SET completed_at='2100-01-01'::timestamptz WHERE id=ANY(${ids}::uuid[])`;}
  });

  it.each(['before', 'after'] as const)('recovers a real acceptance %s durable review without another send', async timing => {
    const fixture=await prepare();
    const request=transport();
    const [call]=await fixture.store.listPendingFollowups({call_id:fixture.call.callId,limit:1,grace_seconds:0});
    const text='Podemos continuar por aquí con tu consulta.';
    await fixture.store.commitFollowupNarrative(call,text,undefined,undefined);
    const original=fixture.store.recordFollowupReview.bind(fixture.store);
    const accept=()=>createManagedOutboundSender(sql)({workspaceId:fixture.call.workspaceId,contactId:fixture.call.contactId,
      conversationId:fixture.call.conversationId,text,authorizedEgress:buildPostCallNarrativeEgress(text,null),
      idempotencyKey:'post-call:'+fixture.call.callId,preferredChannel:'whatsapp',purpose:'conversational'});
    const review=vi.spyOn(fixture.store,'recordFollowupReview').mockImplementation(async (candidate,input)=>{
      if(timing==='before') expect((await accept()).outcome).toBe('sent');
      const recorded=await original(candidate,input);
      if(timing==='after') expect((await accept()).outcome).toBe('sent');
      return recorded;
    });
    expect((await fixture.run()).sent).toBe(0);
    review.mockRestore();
    await captureOnly(fixture);
    expect(await fixture.store.listPendingFollowups({call_id:fixture.call.callId,limit:1,grace_seconds:0})).toHaveLength(1);
    expect((await fixture.run()).sent).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(1);
  });

  it('keeps concurrent call DNC ahead of acceptance-only marker recovery',async()=>{
    const fixture=await prepare();
    const request=transport();
    const failed=vi.spyOn(fixture.store,'markFollowupCompleted').mockRejectedValueOnce(new Error('SIMULATED_MARKER_CRASH'));
    expect((await fixture.run()).failed).toBe(1);
    failed.mockRestore();
    const original=fixture.store.reconcileAcceptedFollowup.bind(fixture.store);
    vi.spyOn(fixture.store,'reconcileAcceptedFollowup').mockImplementation(async(call,trace)=>{
      await sql`UPDATE call_sessions SET result='no_contactar' WHERE id=${call.call_id}::uuid`;
      return original(call,trace);
    });
    expect((await fixture.run()).revoked).toBe(1);
    expect(await markers(fixture.call.callId)).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    const [permission]=await sql`SELECT consent_status FROM contact_channel_permissions WHERE contact_id=${fixture.call.contactId}::uuid AND channel='whatsapp'`;
    expect(permission.consent_status).toBe('revoked');
  });

  it('keeps an uncertain Meta result fenced when its stale draft receives a review disposition', async()=>{
    const fixture=await prepare();
    const request=transport(true);
    expect((await fixture.run()).sent).toBe(0);
    const [uncertain]=await fixture.store.listPendingFollowups({call_id:fixture.call.callId,limit:1,grace_seconds:0});
    expect(await fixture.store.reconcileAcceptedFollowup(uncertain,randomUUID())).toBe('not_accepted');
    await sql`UPDATE messages SET metadata=jsonb_set(metadata,'{post_call_followup_narrative_v1,payment_verified}','null'::jsonb)
      WHERE id=(SELECT source_turn_id FROM call_sessions WHERE id=${fixture.call.callId}::uuid)`;
    expect((await fixture.run()).findings).toContainEqual(expect.objectContaining({reason:'NARRATIVE_PAYMENT_STATE_UNKNOWN'}));
    expect((await fixture.run()).findings).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(0);
    expect(await fixture.routes.changeOwner(fixture.scope,1,'botpress')).toBeNull();
    const [review]=await sql`SELECT metadata->'post_call_followup_disposition_v1' review FROM messages
      WHERE id=(SELECT source_turn_id FROM call_sessions WHERE id=${fixture.call.callId}::uuid)`;
    expect(review.review).toMatchObject({state:'review_required',draft_content_hash:expect.stringMatching(/^[0-9a-f]{64}$/)});
  });

  it('processes late DNC even after a durable financial review disposition',async()=>{
    const fixture=await prepare();
    const request=transport();
    const [call]=await fixture.store.listPendingFollowups({call_id:fixture.call.callId,limit:1,grace_seconds:0});
    await fixture.store.commitFollowupNarrative(call,'Borrador antiguo de prueba.',undefined,undefined);
    expect((await fixture.run()).sent).toBe(0);
    await sql`UPDATE call_sessions SET result='no_contactar' WHERE id=${fixture.call.callId}::uuid`;
    await captureOnly(fixture);
    expect((await fixture.run()).revoked).toBe(1);
    expect(await markers(fixture.call.callId)).toBe(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['.000',0,0,'INBOUND_ORDER_AMBIGUOUS'],['.500',500,0,'INBOUND_ORDER_AMBIGUOUS'],
    ['.999',999,0,'INBOUND_ORDER_AMBIGUOUS'],['following_second',500,1000,'CONVERSATION_ALREADY_RESUMED'],
    ['historical_boundary',1000,0,null],
  ] as const)('handles Meta second intervals at closure %s without inventing precision',async(_label,closedOffset,eventOffset,reason)=>{
    const fixture=await prepare();
    const request=transport();
    const result=await runPostCallFollowup({call_id:fixture.call.callId,trace_id:randomUUID(),grace_seconds:0},{
      store:fixture.store,sendOutbound:createManagedOutboundSender(sql),composeFollowup:async()=>{
        const base=Math.floor(Date.now()/1000)*1000-3000;
        await sql`UPDATE call_sessions SET completed_at=${new Date(base+closedOffset).toISOString()}::timestamptz WHERE id=${fixture.call.callId}::uuid`;
        await captureOnly(fixture,{occurredAt:new Date(base+eventOffset).toISOString()});
        return 'Podemos continuar por aquí con tu consulta.';
      },
    });
    if(reason){
      expect(result.sent).toBe(0);
      expect(request).not.toHaveBeenCalled();
      expect(result.findings).toContainEqual(expect.objectContaining({reason}));
    }else{
      expect(result.sent).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the appointment fingerprint stable across database session time zones',async()=>{
    const fixture=await prepare();
    await sql`UPDATE call_sessions SET provider_call_id=${fixture.call.providerCallId} WHERE id=${fixture.call.callId}::uuid`;
    const calls=new PostgresCallStore(sql);
    await calls.appendEvent(mapRetellLifecycleEvent({event:'call_ended',call:{call_id:fixture.call.providerCallId,
      end_timestamp:Date.now()-10*60_000,disconnection_reason:'user_hangup'}},fixture.call.callId));
    await calls.recomputeProjection(fixture.call.callId);
    await scheduleSameCall(fixture);
    const clients=openIndependentLocalTestDatabases(2);
    const read=async(database:typeof sql)=>{
      const [candidate]=await new PostgresPostCallFollowupStore(database).listPendingFollowups({call_id:fixture.call.callId,limit:1,grace_seconds:0});
      return candidate.followup_schedule_version;
    };
    try{
      const [utc,local]=await Promise.all([
        clients[0].begin(async tx=>{await tx`SET LOCAL TIME ZONE 'UTC'`;return read(tx as unknown as typeof sql);}),
        clients[1].begin(async tx=>{await tx`SET LOCAL TIME ZONE 'America/Argentina/Buenos_Aires'`;return read(tx as unknown as typeof sql);}),
      ]);
      expect(utc).toMatch(/^[0-9a-f]{32}$/);
      expect(local).toBe(utc);
      await sql`UPDATE retell_followup_requests SET updated_at=now()+interval '1 minute' WHERE call_id=${fixture.call.callId}::uuid`;
      expect(await read(sql)).toBe(utc);
      await sql`UPDATE retell_followup_requests SET scheduled_at=scheduled_at+interval '1 minute' WHERE call_id=${fixture.call.callId}::uuid`;
      const moved=await read(sql);
      expect(moved).not.toBe(utc);
      await sql`UPDATE retell_followup_requests SET appointment_revision=appointment_revision+1 WHERE call_id=${fixture.call.callId}::uuid`;
      const revised=await read(sql);
      expect(revised).not.toBe(moved);
      await sql`UPDATE retell_followup_requests SET appointment_state='reminded' WHERE call_id=${fixture.call.callId}::uuid`;
      expect(await read(sql)).not.toBe(revised);
    }finally{await Promise.all(clients.map(client=>client.end()));}
  });

  it.each(['composition', 'physical'] as const)('holds a new scoped Meta capture without ingestion at %s', async phase => {
    const fixture = await prepare();
    const request = transport();
    const [workspace] = await sql`SELECT slug FROM workspaces WHERE id=${fixture.call.workspaceId}::uuid`;
    const [identity] = await sql`SELECT phone FROM contacts WHERE id=${fixture.call.contactId}::uuid`;
    const capture = async () => {
      const id = 'wamid.new.'+randomUUID();
      await captureWhatsAppWebhookBatch(workspace.slug, { businessAccountId: fixture.scope.wabaId,
        phoneNumberId: fixture.scope.phoneNumberId }, [{ kind: 'message', message_id: id, status: '',
        occurred_at: new Date().toISOString(), payload: { message: { id, from: identity.phone.slice(1),
          type: 'text', text: { body: 'Consulta nueva aún sin ingerir.' } } } }], sql);
    };
    const managed = createManagedOutboundSender(sql);
    const result = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => {
        if (phase === 'composition') await capture();
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: input => phase === 'physical' ? managed({ ...input, beforeSend: async () => {
        await capture(); return input.beforeSend ? input.beforeSend() : true;
      } }) : managed(input),
    });
    const [canonical] = await sql`SELECT count(*)::int n FROM messages WHERE conversation_id=${fixture.call.conversationId}::uuid
      AND content='Consulta nueva aún sin ingerir.'`;
    expect(canonical.n).toBe(0);
    expect(result.sent).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'CONVERSATION_ALREADY_RESUMED' }));
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['composition', 'physical'] as const)('suppresses old copy after an accepted same-call appointment at %s', async phase => {
    const fixture = await prepare();
    await sql`UPDATE call_sessions SET provider_call_id=${fixture.call.providerCallId} WHERE id=${fixture.call.callId}::uuid`;
    const calls = new PostgresCallStore(sql);
    await calls.appendEvent(mapRetellLifecycleEvent({ event: 'call_ended', call: { call_id: fixture.call.providerCallId,
      end_timestamp: Date.now()-10*60_000, disconnection_reason: 'user_hangup' } }, fixture.call.callId));
    await calls.recomputeProjection(fixture.call.callId);
    const request = transport();
    const managed = createManagedOutboundSender(sql);
    const result = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => {
        if (phase === 'composition') await scheduleSameCall(fixture);
        return 'Podemos reintentar la llamada o seguir por aquí.';
      }, sendOutbound: async input => {
        if (phase === 'physical') {
          const original = input.beforeSend;
          return managed({ ...input, beforeSend: async () => { await scheduleSameCall(fixture); return original ? original() : true; } });
        }
        return managed(input);
      },
    });
    expect(result.sent).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'FOLLOWUP_SCHEDULE_CHANGED' }));
    expect(request).not.toHaveBeenCalled();
    expect(await markers(fixture.call.callId)).toBe(0);
    const [appointment] = await sql`SELECT appointment_state,appointment_revision FROM retell_followup_requests WHERE call_id=${fixture.call.callId}::uuid`;
    expect(appointment).toMatchObject({ appointment_state: 'planned', appointment_revision: 1 });
  });

  it('recovers a crash before reservation through the same durable narrative and identity', async () => {
    const fixture = await prepare();
    const request = transport();
    const first = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.',
      sendOutbound: async () => { throw new Error('SIMULATED_BEFORE_RESERVATION_CRASH'); },
    });
    expect(first.failed).toBe(1);
    expect(request).not.toHaveBeenCalled();
    expect((await fixture.run()).sent).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(1);
  });

  it('recovers accepted Meta delivery without marker and without regenerating or sending again', async () => {
    const fixture = await prepare();
    const request = transport();
    const marker = vi.spyOn(fixture.store, 'markFollowupCompleted').mockRejectedValueOnce(new Error('SIMULATED_MARKER_CRASH'));
    expect((await fixture.run()).failed).toBe(1);
    expect(await markers(fixture.call.callId)).toBe(0);
    marker.mockRestore();
    expect((await fixture.run()).sent).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(1);
  });

  it('holds an uncertain Meta result through backup and replay, retaining its physical fence', async () => {
    const fixture = await prepare();
    const request = transport(true);
    expect((await fixture.run()).sent).toBe(0);
    const replay = await fixture.run();
    expect(replay.findings).toContainEqual(expect.objectContaining({ reason: 'LOGICAL_SEND_UNCERTAIN' }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(await markers(fixture.call.callId)).toBe(0);
    expect(await fixture.routes.changeOwner(fixture.scope, 1, 'botpress')).toBeNull();
  });

  it('rejects an owner change during composition under the original post-call identity', async () => {
    const fixture = await prepare();
    const request = transport();
    const result = await runPostCallFollowup({ call_id: fixture.call.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store: fixture.store, composeFollowup: async () => {
        expect(await fixture.routes.changeOwner(fixture.scope, 1, 'paused')).toMatchObject({ owner: 'paused' });
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: createManagedOutboundSender(sql),
    });
    expect(result.sent).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'WHATSAPP_SCHEDULE_OWNER_CHANGED' }));
    expect(request).not.toHaveBeenCalled();
  });
});
