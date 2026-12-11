import { auditRetellTool } from '@/features/calls/adapters/retell-tool-audit';
import { RetellCallCorrelationError } from '@/features/calls/ports/retell-call-correlation-store';
import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  handleRetellToolRequest,
  type RetellOrchestrationStore,
  type RetellToolDependencies,
} from '@/features/calls/application/retell-tools';
import type { CallStore } from '@/features/calls/ports/call-store';
import type { RetellToolCallCorrelationStore } from '@/features/calls/ports/retell-call-correlation-store';
import {
  buildRetellMaterialAuthorization,
  resolveRetellPaymentPlanRequest,
  resolveRetellFollowupTimestamp,
  resolveRetellPaymentPlan,
  retellPaymentPlanIsSupported,
} from '@/features/calls/adapters/postgres-retell-orchestration-store';

const apiKey = 'five-tools-api-key';
const toolsSecret = 'five-tools-secret';
const nowMs = 1_788_966_000_000;
const internalCallId = randomUUID();
const contactId = randomUUID();
const conversationId = randomUUID();
const providerCallId = 'call_five_tools_fixture';

function envelope(name: string, args: unknown) {
  return {
    name,
    call: {
      call_id: providerCallId,
      metadata: {
        internal_call_id: internalCallId,
        contact_id: contactId,
        conversation_id: conversationId,
      },
    },
    args,
  };
}

function signedRequest(body: unknown, options: { secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const digest = createHmac('sha256', apiKey).update(raw + String(nowMs), 'utf8').digest('hex');
  return new Request('http://localhost/retell/tools/test', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-studyx-tools-secret': options.secret ?? toolsSecret,
      'x-retell-signature': `v=${nowMs},d=${digest}`,
    },
    body: raw,
  });
}

function dependencies(overrides: Partial<RetellOrchestrationStore> = {}) {
  const calls = {
    claimDispatch: vi.fn(),
    attachProviderCall: vi.fn(),
    markDispatchAmbiguous: vi.fn(),
    markDispatchFailed: vi.fn(),
    appendEvent: vi.fn(async () => 'recorded' as const),
    recomputeProjection: vi.fn(),
    resolveRetellCall: vi.fn(),
    resolveRetellToolCall: vi.fn(async () => ({
      callId: internalCallId,
      contactId,
      conversationId,
    })),
  } satisfies CallStore & RetellToolCallCorrelationStore;
  const orchestration: RetellOrchestrationStore = {
    recordConfirmedSelection: vi.fn(async () => ({ recorded: true })),
    recordAnalyzedResult: vi.fn(async () => ({ recorded: true, projection: {
      status: 'in_progress' as const,
      analysisStatus: 'completed' as const,
      result: 'no_interesado' as const,
    } })),
    requestAgentAPaymentLink: vi.fn(async () => ({
      sent: true,
      reference: 'delivery_1',
      channel: 'telegram' as const,
    })),
    verifyPayment: vi.fn(async () => ({ found: true as const, state: 'paid' })),
    sendMaterial: vi.fn(async () => ({
      sent: true,
      reference: 'delivery_1',
      channel: 'telegram' as const,
    })),
    requestHumanHandoff: vi.fn(async () => ({ requestId: 'handoff_1', available: null })),
    scheduleFollowup: vi.fn(async () => ({
      requestId: 'followup_1', scheduledAt: null, needsResolution: true,
      whenText: 'el lunes por la mañana', channel: 'whatsapp' as const, reason: 'Lo habla con su pareja',
    })),
    ...overrides,
  };
  return {
    apiKey,
    toolsSecret,
    workspaceSlug: 'studyx',
    calls,
    business: {
      loadCompleteIndex: vi.fn(), loadByCode: vi.fn(), loadBusinessContext: vi.fn(),
    },
    contacts: { saveCorrelatedContact: vi.fn() },
    sheets: null,
    orchestration,
    now: () => new Date(nowMs),
  } satisfies RetellToolDependencies;
}

async function invoke(name: Parameters<typeof handleRetellToolRequest>[1], args: unknown, deps = dependencies()) {
  const response = await handleRetellToolRequest(signedRequest(envelope(name, args)), name, deps);
  return { response, body: await response.json(), deps };
}

describe('remaining Retell orchestration tools', () => {
  it('only materializes a follow-up timestamp from an explicit timezone-aware ISO instant', () => {
    expect(resolveRetellFollowupTimestamp('2026-09-10T15:30:00-03:00')).toBe('2026-09-10T18:30:00.000Z');
    expect(resolveRetellFollowupTimestamp('el lunes por la mañana')).toBeNull();
    expect(resolveRetellFollowupTimestamp('2026-09-10T15:30:00')).toBeNull();
    expect(resolveRetellFollowupTimestamp('2026-02-30T15:30:00-03:00')).toBeNull();
    expect(resolveRetellFollowupTimestamp('2026-04-31T15:30:00-03:00')).toBeNull();
  });

  it('requires canonical checkout mode and billing interval to match the requested plan', () => {
    expect(retellPaymentPlanIsSupported('contado', 'payment', 'one_time')).toBe(true);
    expect(retellPaymentPlanIsSupported('contado', 'subscription', 'monthly')).toBe(false);
    expect(retellPaymentPlanIsSupported('cuotas', 'subscription', 'monthly')).toBe(true);
    expect(retellPaymentPlanIsSupported('cuotas', 'payment', 'one_time')).toBe(false);
    expect(retellPaymentPlanIsSupported('cuotas', 'subscription', 'one_time')).toBe(false);
  });

  it('never resolves coarse cuotas without a durable six-or-twelve selection', () => {
    const options = [
      { code: 'monthly_12' as const },
      { code: 'monthly_6' as const },
      { code: 'one_time' as const },
    ];
    expect(resolveRetellPaymentPlan('contado', 'payment', 'custom', options)).toEqual({
      ok: true,
      planCode: 'one_time',
    });
    expect(resolveRetellPaymentPlan('cuotas', 'payment', 'custom', options)).toEqual({
      ok: false,
      reason: 'PLAN_SELECTION_REQUIRED',
    });
    expect(resolveRetellPaymentPlan('cuotas', 'payment', 'custom', [{ code: 'monthly_12' }])).toEqual({
      ok: false,
      reason: 'PLAN_SELECTION_REQUIRED',
    });
    expect(resolveRetellPaymentPlan('contado', 'payment', 'custom', [
      { code: 'monthly_12' },
      { code: 'monthly_6' },
    ])).toEqual({
      ok: false,
      reason: 'PAYMENT_PLAN_UNAVAILABLE',
    });
    expect(resolveRetellPaymentPlan('contado', 'subscription', 'custom', options)).toEqual({
      ok: false,
      reason: 'PAYMENT_PLAN_UNAVAILABLE',
    });
    expect(resolveRetellPaymentPlanRequest('cuotas', null)).toEqual({
      ok: false,
      reason: 'PLAN_SELECTION_REQUIRED',
    });
    expect(resolveRetellPaymentPlanRequest('cuotas', 'monthly_6')).toEqual({
      ok: true,
      planCode: 'monthly_6',
    });
    expect(resolveRetellPaymentPlanRequest('monthly_12', null)).toEqual({
      ok: true,
      planCode: 'monthly_12',
    });
    expect(resolveRetellPaymentPlanRequest('one_time', 'monthly_12')).toEqual({
      ok: false,
      reason: 'PLAN_SELECTION_CONFLICT',
    });
  });

  it('authorizes only exact sanitized canonical material URLs/facts', () => {
    const approved = buildRetellMaterialAuthorization(
      'Temario oficial: modalidad online. Ver https://studyx.example/temario',
      {
        authorized_urls: ['https://studyx.example/temario'],
        protected_facts: [{ kind: 'modality', value: 'online' }],
      },
    );
    expect(approved).not.toBeNull();
    expect(buildRetellMaterialAuthorization(
      'Temario oficial. Ver https://evil.example/steal',
      { authorized_urls: [], protected_facts: [] },
    )).toBeNull();
  });

  it('returns 401 before effects when the shared secret is missing or invalid', async () => {
    const deps = dependencies();
    const response = await handleRetellToolRequest(
      signedRequest(envelope('verificar_pago', {}), { secret: 'wrong' }),
      'verificar_pago',
      deps,
    );
    expect(response.status).toBe(401);
    expect(deps.orchestration.verifyPayment).not.toHaveBeenCalled();
  });

  it('lets Agent B request one of the three fixed plans and routes delivery through Agent A', async () => {
    const result = await invoke('enviar_link_pago', {
      curso: 'reparacion_celulares', plan_code: 'monthly_12',
    });
    expect(result.body).toEqual({
      ok: true,
      enviado: true, canal: 'telegram', referencia: 'delivery_1',
      pago: { enviado: true, canal: 'telegram', referencia: 'delivery_1' },
    });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      course: 'reparacion_celulares',
      paymentPlan: 'monthly_12',
    });
  });

  it('passes an explicit Agent B promotional pack to the payment bridge', async () => {
    const result = await invoke('enviar_link_pago', {
      curso: 'reparacion_celulares',
      plan_code: 'monthly_12',
      cursos_promocionales: ['redes_informaticas', 'marketing_digital'],
    });

    expect(result.body).toMatchObject({ ok: true, pago: { enviado: true } });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      course: 'reparacion_celulares',
      paymentPlan: 'monthly_12',
      promotionalCourses: ['redes_informaticas', 'marketing_digital'],
    });
  });

  it('returns the v4 promotional-course reason before running any payment effect', async () => {
    const deps = dependencies();
    const result = await invoke('enviar_link_pago', {
      curso: 'reparacion_celulares',
      plan_code: 'monthly_12',
      cursos_promocionales: ['a', 'b', 'c', 'd'],
    }, deps);

    expect(result.body).toEqual({
      ok: false,
      motivo: 'curso_promocional_invalido',
    });
    expect(deps.orchestration.requestAgentAPaymentLink).not.toHaveBeenCalled();
  });

  it('passes only the explicit backend promotion identity through the existing WhatsApp payment bridge', async () => {
    const result = await invoke('enviar_link_pago', {
      curso: 'reparacion_celulares',
      plan_code: 'monthly_12',
      promotion_code: 'ingles_1_mas_ingles_2',
    });
    expect(result.body).toMatchObject({ ok: true, pago: { enviado: true } });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      course: 'reparacion_celulares',
      paymentPlan: 'monthly_12',
      promotionCode: 'ingles_1_mas_ingles_2',
    });
  });

  it('uses StudyX lead_id when Retell also supplies its own different contact_id', async () => {
    const deps = dependencies();
    const body = envelope('enviar_link_pago', {
      curso: 'reparacion_celulares', plan_code: 'monthly_12',
    });
    body.call.metadata = {
      ...body.call.metadata,
      contact_id: randomUUID(),
      lead_id: contactId,
    } as typeof body.call.metadata & { lead_id: string };

    const response = await handleRetellToolRequest(
      signedRequest(body),
      'enviar_link_pago',
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      enviado: true, canal: 'telegram', referencia: 'delivery_1',
      pago: { enviado: true, canal: 'telegram', referencia: 'delivery_1' },
    });
    expect(deps.calls.resolveRetellToolCall).toHaveBeenCalledWith({
      providerCallId,
      metadata: { internalCallId, contactId, conversationId },
      workspaceSlug: 'studyx',
    });
  });

  it('translates Lucas\'s contado shape but derives identity and delivery channel in the backend', async () => {
    const result = await invoke('enviar_link_pago', {
      cursos: ['reparacion_celulares'], plan: 'contado', email: 'lead@example.com', canal: 'whatsapp',
    });
    expect(result.body).toEqual({
      ok: true,
      enviado: true, canal: 'telegram', referencia: 'delivery_1',
      pago: { enviado: true, canal: 'telegram', referencia: 'delivery_1' },
    });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      course: 'reparacion_celulares',
      paymentPlan: 'one_time',
    });
  });

  it('accepts Lucas\'s plan_code shape with exactly one course', async () => {
    const result = await invoke('enviar_link_pago', {
      cursos: ['reparacion_celulares'],
      plan_code: 'monthly_12',
      email: 'lead@example.com',
      canal: 'whatsapp',
    });
    expect(result.body).toEqual({
      ok: true,
      enviado: true, canal: 'telegram', referencia: 'delivery_1',
      pago: { enviado: true, canal: 'telegram', referencia: 'delivery_1' },
    });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      course: 'reparacion_celulares',
      paymentPlan: 'monthly_12',
    });
  });

  it.each(['WHATSAPP_SEND_AMBIGUOUS', 'CONCURRENT_SEND_IN_PROGRESS'])('preserves uncertainty for %s', async reason => {
    const deps = dependencies({ requestAgentAPaymentLink: vi.fn(async () => ({
      sent: false, reference: 'delivery_1', reason,
    })) });
    const result = await invoke('enviar_link_pago', {
      curso: 'reparacion_celulares', plan_code: 'monthly_12',
    }, deps);
    expect(result.body).toMatchObject({ ok: false, estado_envio: 'sin_confirmar', error: { code: reason } });
    expect(result.body).not.toHaveProperty('enviado');
  });

  it('passes ambiguous cuotas through for durable backend resolution without guessing 6 or 12', async () => {
    const deps = dependencies({
      requestAgentAPaymentLink: vi.fn(async () => ({
        sent: false,
        reference: null,
        reason: 'PLAN_SELECTION_REQUIRED',
      })),
    });
    const result = await invoke('enviar_link_pago', {
      cursos: ['reparacion_celulares'], plan: 'cuotas', canal: 'whatsapp',
    }, deps);
    expect(result.body).toMatchObject({ ok: false, error: { code: 'PLAN_SELECTION_REQUIRED' } });
    expect(result.deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledWith(
      expect.objectContaining({ paymentPlan: 'cuotas' }),
    );
  });

  it('returns canonical payment state and never accepts a model assertion as state', async () => {
    const result = await invoke('verificar_pago', { referencia_pago: 'arbitrary-reference' });
    expect(result.body).toEqual({
      ok: true,
      pago: { estado: 'pagado', estado_backend: 'paid' },
    });
    expect(result.deps.orchestration.verifyPayment).toHaveBeenCalledWith(expect.objectContaining({
      callId: internalCallId, contactId, reference: 'arbitrary-reference',
    }));
  });

  it('returns a structured authenticated failure when no canonical payment exists', async () => {
    const deps = dependencies({ verifyPayment: vi.fn(async () => ({ found: false as const, reason: 'PAYMENT_NOT_FOUND' })) });
    const result = await invoke('verificar_pago', {}, deps);
    expect(result.response.status).toBe(200);
    expect(result.body).toMatchObject({ ok: false, error: { code: 'PAYMENT_NOT_FOUND' } });
  });

  it('accepts the export-compatible empty payment reference and resolves by correlated contact', async () => {
    const result = await invoke('verificar_pago', { referencia_pago: '' });
    expect(result.body).toEqual({
      ok: true,
      pago: { estado: 'pagado', estado_backend: 'paid' },
    });
    expect(result.deps.orchestration.verifyPayment).toHaveBeenCalledWith(expect.objectContaining({
      callId: internalCallId,
    }));
  });

  it('routes an explicit full catalog request without requiring a course', async () => {
    const result = await invoke('enviar_material', { tipo: 'catalogo' });
    expect(result.body).toMatchObject({ ok: true, enviado: true });
    expect(result.deps.orchestration.sendMaterial).toHaveBeenCalledWith(expect.objectContaining({
      type: 'catalogo', callId: internalCallId, conversationId,
    }));
  });

  it('fails closed when canonical material delivery cannot prove an asset/channel', async () => {
    const deps = dependencies({
      sendMaterial: vi.fn(async () => ({ sent: false, reference: null, reason: 'MATERIAL_UNAVAILABLE' })),
    });
    const result = await invoke('enviar_material', { tipo: 'temario', curso: 'desconocido' }, deps);
    expect(result.body).toMatchObject({ ok: false, error: { code: 'MATERIAL_UNAVAILABLE' } });
  });

  it('returns the actual material channel and pins delivery to the original conversation', async () => {
    const result = await invoke('enviar_material', { tipo: 'temario', curso: 'reparacion_celulares' });
    expect(result.body).toEqual({
      ok: true,
      enviado: true,
      canal: 'telegram',
      referencia: 'delivery_1',
      material: { enviado: true, canal: 'telegram', referencia: 'delivery_1' },
    });
    expect(result.deps.orchestration.sendMaterial).toHaveBeenCalledWith({
      callId: internalCallId,
      contactId,
      conversationId,
      workspaceSlug: 'studyx',
      type: 'temario',
      course: 'reparacion_celulares',
    });
  });

  it('gives Agent B an enunciable reason for an authenticated operational failure', async () => {
    const deps = dependencies({
      verifyPayment: vi.fn(async () => ({ found: false as const, reason: 'PAYMENT_NOT_FOUND' })),
    });
    const result = await invoke('verificar_pago', {}, deps);
    expect(result.body).toMatchObject({
      ok: false,
      motivo: expect.stringContaining('pago'),
      error: { code: 'PAYMENT_NOT_FOUND' },
    });
  });

  it('returns durable handoff identity and does not claim unknown availability', async () => {
    const result = await invoke('derivar_a_asesor_humano', {
      motivo: 'pedido_explicito', detalle: 'Quiere hablar con una persona.', urgencia: 'normal',
    });
    expect(result.body).toEqual({
      ok: true,
      disponible: null,
      referencia: 'handoff_1',
      derivacion: { creada: true, referencia: 'handoff_1', disponible: null },
    });
  });

  it('preserves exact free-text schedule wording and explicitly requests resolution', async () => {
    const result = await invoke('agendar_seguimiento', {
      cuando: 'el lunes por la mañana', canal: 'whatsapp', motivo: 'Lo habla con su pareja',
    });
    expect(result.body).toEqual({
      ok: true,
      seguimiento: {
        agendado: false, confirmado: false, referencia: 'followup_1', cuando: 'el lunes por la mañana',
        canal: 'whatsapp', motivo: 'Lo habla con su pareja', needs_resolution: true,
      },
    });
    expect(result.deps.orchestration.scheduleFollowup).toHaveBeenCalledWith(expect.objectContaining({
      whenText: 'el lunes por la mañana', channel: 'whatsapp', reason: 'Lo habla con su pareja',
    }));
  });

  it('returns the durable first-write follow-up fields on replay', async () => {
    const deps = dependencies({
      scheduleFollowup: vi.fn(async () => ({
        requestId: 'followup_original', scheduledAt: null, needsResolution: true,
        whenText: 'mañana a las 6', channel: 'llamada' as const, reason: 'cobra el viernes',
      })),
    });
    const result = await invoke('agendar_seguimiento', {
      cuando: 'el lunes por la mañana', canal: 'whatsapp', motivo: 'Lo habla con su pareja',
    }, deps);
    expect(result.body).toMatchObject({
      seguimiento: {
        referencia: 'followup_original', cuando: 'mañana a las 6',
        canal: 'llamada', motivo: 'cobra el viernes',
      },
    });
  });

  it('returns structured authenticated validation failures with HTTP 200', async () => {
    const result = await invoke('enviar_link_pago', { curso: '', plan_code: 'monthly_24' });
    expect(result.response.status).toBe(200);
    expect(result.body).toMatchObject({ ok: false, error: { code: 'INVALID_TOOL_REQUEST' } });
  });
});

describe('Retell request receipts', () => {
  it.each(['bad-secret', 'oversized', 'invalid', 'unmatched', 'sent', 'uncertain'] as const)('records %s without raw payload', async scenario => {
    const id = randomUUID();
    const deps = dependencies({ sendMaterial: async () => scenario === 'uncertain'
      ? { sent: false, reference: id, reason: 'WHATSAPP_SEND_AMBIGUOUS' }
      : { sent: true, reference: id, channel: 'whatsapp' } });
    if (scenario === 'unmatched') deps.calls.resolveRetellToolCall.mockRejectedValueOnce(
      new RetellCallCorrelationError('CALL_CORRELATION_MISMATCH'));
    const request = signedRequest(envelope('enviar_material', scenario === 'invalid'
      ? { tipo: 'secreto@example.test' } : { tipo: 'temario', curso: 'masoterapia' }),
    scenario === 'bad-secret' ? { secret: 'wrong' } : {});
    if (scenario === 'oversized') request.headers.set('content-length', '9999999');
    const writes: unknown[] = [];
    const response = await auditRetellTool('enviar_material', async trace => {
      await trace.start();
      return handleRetellToolRequest(request, 'enviar_material', { ...deps, trace });
    }, async receipt => { writes.push(receipt); });
    expect(writes[0]).toMatchObject({ phase: 'received' });
    const expected = {
      'bad-secret': ['authentication',401,'UNAUTHORIZED'],
      oversized: ['validation',413,'PAYLOAD_TOO_LARGE'],
      invalid: ['validation',200,'INVALID_TOOL_REQUEST'],
      unmatched: ['correlation',200,'CALL_CORRELATION_MISMATCH'],
      sent: ['execution',200,null],
      uncertain: ['execution',200,'WHATSAPP_SEND_AMBIGUOUS'],
    }[scenario];
    expect(response.status).toBe(expected[1]);
    expect(writes.at(-1)).toMatchObject({ phase: expected[0], accepted: scenario === 'sent',
      ...(expected[2] ? { error: expected[2] } : {}) });
    if (scenario === 'invalid' || scenario === 'unmatched') {
      expect(writes.at(-1)).toMatchObject({ reportedCallHash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    }
    if (scenario === 'bad-secret' || scenario === 'oversized') expect(writes.at(-1)).not.toHaveProperty('reportedCallHash');
    if (expected[0] === 'execution') {
      expect(writes.at(-1)).toMatchObject({ deliveryId: id, material: 'temario', callId: internalCallId,
        sendState: scenario === 'sent' ? 'submitted' : 'unconfirmed' });
    } else expect(writes.at(-1)).not.toHaveProperty('callId');
    for (const raw of [providerCallId,contactId,toolsSecret,'secreto@example.test','masoterapia']) {
      expect(JSON.stringify(writes)).not.toContain(raw);
    }
  });

  it('does not repeat or change the operation when audit storage fails', async () => {
    const deps = dependencies();
    const request = signedRequest(envelope('enviar_link_pago', { curso: 'masoterapia', plan_code: 'monthly_12' }));
    const response = await auditRetellTool('enviar_link_pago', async trace => {
      await trace.start();
      return handleRetellToolRequest(request, 'enviar_link_pago', { ...deps, trace });
    }, async () => { throw new Error('database unavailable'); });
    expect(await response.json()).toMatchObject({ ok: true, enviado: true });
    expect(deps.orchestration.requestAgentAPaymentLink).toHaveBeenCalledTimes(1);
  });
});
