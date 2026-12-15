import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresConversationStateStoreV1 } from '@/features/conversation/adapters/postgres-conversation-state-store';
import type { ParsedConversationPipelineCommitV1 } from '@/features/conversation/adapters/conversation-pipeline-schema';
import { authoritativelyPlanConversationTurnV1 } from '@/features/conversation/application/plan-conversation-turn';
import type { ConversationMoveV1 } from '@/features/conversation/domain/conversation-pipeline';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { commitClaimedDecision } from '@/features/orchestration/application/commit-claimed-decision';
import { claimBatch, DEFAULT_CONTEXT_LIMITS } from '@/features/orchestration/application/claim-batch';
import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { PostgresKnowledgeRetriever, PostgresMemoryRetriever } from '@/features/orchestration/adapters/postgres-retrievers';
import { buildBusinessContextView, buildCatalogIndexView } from '@/features/orchestration/domain/business-context';
import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { PostgresSalesContextStore } from '@/features/sales/adapters/postgres-sales-context-store';
import { EMBEDDING_DIMENSIONS } from '@/lib/embeddings/gemini';
import { sql } from '@/lib/db/orchestrator';
import { recordDeliveryReport } from '@/lib/services/decision.service';
import { loadContactIntakeV1 } from '@/lib/repositories/contact-intake.repository';
import { loadCallIntakeReadinessV1 } from '@/lib/repositories/call-intake-readiness.repository';
import {
  applyContactProfileUpdatesV1,
  loadContactProfileV1,
} from '@/lib/repositories/contact-profile.repository';
import { withSerializableTransactionOn } from '@/lib/db/transaction';
import type { ContactProfileUpdateV1 } from '@/shared/conversation/contact-profile-contract';
import { leadProjectionKey } from '@/features/payments/domain/payment-report-projection';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { openLocalTestDatabase } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;

const paymentLinks = {
  monthly_12: 'https://buy.stripe.com/test_pipeline_v1_12',
  monthly_6: 'https://buy.stripe.com/test_pipeline_v1_6',
  one_time: 'https://buy.stripe.com/test_pipeline_v1_once',
};

function move(
  kind: ConversationMoveV1['move'],
  overrides: Partial<ConversationMoveV1> = {},
): ConversationMoveV1 {
  return { schema_version: 1, move: kind, secondary_moves: [], vetoes: [], confidence: 0.96, ...overrides };
}

function placeholderDecision() {
  return {
    schema_version: 4 as const,
    intent: 'commercial' as const,
    kind: 'reply' as const,
    response: 'El backend preparará la respuesta autorizada.',
    response_type: 'commercial_reply' as const,
    confidence: 1,
    reason_code: 'CONVERSATION_PIPELINE_V1_PENDING_BACKEND',
    business_action: null,
    memory_candidates: [],
    missing_information: [],
    next_state: 'waiting_user' as const,
    retrieval_used: null,
  };
}

function valueFreeComposition(factIds: readonly string[]) {
  return {
    schema_version: 1 as const,
    narrative: {
      opening: 'Continuemos con el siguiente paso autorizado.',
      explanation: null,
      next_question: null,
    },
    used_fact_ids: [...factIds],
  };
}

run('conversation pipeline V1 vertical', () => {
  const workspaceSlug = `conversation-v1-${randomUUID().slice(0, 8)}`;
  const identity = randomUUID();
  const conversationExternalId = `conversation-${identity}`;
  const userExternalId = `user-${identity}`;
  const phone = `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const previousEnv: Record<string, string | undefined> = {};
  let workspaceId = '';
  let previousExternalMessageId: string | null = null;
  let sequence = 0;

  const businessStore = new PostgresBusinessContextStore(sql);
  const stateStore = new PostgresConversationStateStoreV1(sql);
  const salesStore = new PostgresSalesContextStore(sql);

  function fakeEmbedding(): Promise<number[]> {
    return Promise.resolve(Array.from(
      { length: EMBEDDING_DIMENSIONS },
      (_, index) => index === 0 ? 1 : 0,
    ));
  }

  const claimDeps = {
    store: orchestrationStore,
    embedding: { embed: fakeEmbedding },
    memory: new PostgresMemoryRetriever(sql),
    knowledge: new PostgresKnowledgeRetriever(sql),
    limits: DEFAULT_CONTEXT_LIMITS,
    business: {
      async load() {
        const raw = await businessStore.loadBusinessContext(workspaceSlug);
        return raw ? buildBusinessContextView(raw) : null;
      },
      async loadCompleteIndex() {
        const raw = await businessStore.loadCompleteIndex(workspaceSlug);
        return raw ? buildCatalogIndexView(raw) : null;
      },
      async loadByCode(code: string) {
        const raw = await businessStore.loadByCode(workspaceSlug, code);
        return raw ? buildBusinessContextView(raw) : null;
      },
    },
    sales: { load: (contactId: string) => salesStore.load(workspaceSlug, contactId) },
    conversationState: {
      load: (conversationId: string, contactId: string) => stateStore.load(
        workspaceSlug, conversationId, contactId,
      ),
    },
    conversationPipelineEnabled: true,
  };

  beforeAll(async () => {
    for (const key of [
      'BUSINESS_WORKSPACE_SLUG', 'PAYMENT_LINK_12M', 'PAYMENT_LINK_6M',
      'PAYMENT_LINK_CONTADO', 'VOICE_PROVIDER',
      'GOOGLE_SHEETS_SPREADSHEET_ID', 'GOOGLE_SHEETS_TAB_NAME',
    ]) previousEnv[key] = process.env[key];
    process.env.BUSINESS_WORKSPACE_SLUG = workspaceSlug;
    process.env.PAYMENT_LINK_12M = paymentLinks.monthly_12;
    process.env.PAYMENT_LINK_6M = paymentLinks.monthly_6;
    process.env.PAYMENT_LINK_CONTADO = paymentLinks.one_time;
    process.env.VOICE_PROVIDER = 'telegram_sandbox';
    // The outbox is local PostgreSQL; no Google client is constructed here.
    process.env.GOOGLE_SHEETS_SPREADSHEET_ID = `pipeline-sheet-${randomUUID()}`;
    process.env.GOOGLE_SHEETS_TAB_NAME = 'Leads';

    const workspaces = await db!<Array<{ id: string }>>`
      INSERT INTO workspaces (slug, display_name, metadata)
      VALUES (
        ${workspaceSlug},
        'Conversation Pipeline V1 Test',
        ${db!.json({
          payment_options: [
            {
              code: 'monthly_12', currency: 'USD', total_amount: '360.00',
              installments: 12, installment_amount: '30.00', payment_link: paymentLinks.monthly_12,
            },
            {
              code: 'monthly_6', currency: 'USD', total_amount: '360.00',
              installments: 6, installment_amount: '60.00', payment_link: paymentLinks.monthly_6,
            },
            {
              code: 'one_time', currency: 'USD', total_amount: '360.00',
              installments: 1, installment_amount: '360.00', payment_link: paymentLinks.one_time,
            },
          ],
        })}
      )
      RETURNING id
    `;
    workspaceId = workspaces[0].id;
    await db!`
      INSERT INTO offerings (
        workspace_id, code, display_name, offering_type, status, description,
        price_type, price_amount, currency, billing_interval, delivery, metadata
      ) VALUES (
        ${workspaceId}::uuid, 'redes-informaticas', 'Redes Informáticas',
        'course', 'active', 'Formación canónica en infraestructura y administración de redes.',
        'fixed', 360, 'USD', 'custom',
        ${db!.json({ classes: 24, modality: 'online', certification: true })},
        ${db!.json({ academy: 'Tecnología', aliases: ['Infraestructura de redes'] })}
      )
    `;
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db?.end();
    await sql.end();
  });

  function envelope(text: string): InboundEnvelope {
    sequence += 1;
    const externalMessageId = `pipeline-message-${identity}-${sequence}`;
    const result: InboundEnvelope = {
      schema_version: 1,
      source: 'botpress',
      channel: 'whatsapp',
      integration_id: 'whatsapp-conversation-pipeline-v1',
      external_message_id: externalMessageId,
      provider_message_id: `pipeline-provider-${identity}-${sequence}`,
      external_conversation_id: conversationExternalId,
      external_user_id: userExternalId,
      phone_e164: phone,
      trace_id: randomUUID(),
      identity_owner: 'agent_a_v1',
      message: {
        type: 'text', text, occurred_at: new Date(Date.now() + sequence * 1_000).toISOString(),
        reply_to_external_message_id: previousExternalMessageId,
      },
    };
    previousExternalMessageId = externalMessageId;
    return result;
  }

  async function prepareTurn(
    text: string,
    interpretedMove: ConversationMoveV1,
    composition?: ParsedConversationPipelineCommitV1['composition'],
    profileUpdates: readonly Omit<ContactProfileUpdateV1, 'source_message_id'>[] = [],
  ) {
    const input = envelope(text);
    const ingested = await processInboundMessage(input);
    await db!`
      INSERT INTO workspace_contacts (workspace_id, contact_id, lifecycle_status, source_channel)
      VALUES (${workspaceId}::uuid, ${ingested.contact.id}::uuid, 'active', 'telegram')
      ON CONFLICT (workspace_id, contact_id) DO NOTHING
    `;
    await db!`
      UPDATE inbound_batches SET due_at = now() - interval '1 second'
      WHERE id = ${ingested.batch.id}::uuid
    `;
    const claimed = await claimBatch({
      batch_id: ingested.batch.id,
      claimed_by: 'conversation-pipeline-v1-test',
      trace_id: input.trace_id,
    }, claimDeps);
    if (claimed.outcome !== 'claimed') throw new Error(`expected claimed, got ${claimed.outcome}`);

    if (profileUpdates.length > 0) {
      const profile = await loadContactProfileV1(claimed.batch.contact_id, sql);
      if (!profile) throw new Error('expected Agent A contact profile');
      await withSerializableTransactionOn(sql, tx => applyContactProfileUpdatesV1(tx, {
        turn_id: claimed.turn_id,
        batch_id: claimed.batch.id,
        claim_token: claimed.batch.claim_token,
        expected_version: profile.version,
        updates: profileUpdates.map(update => ({
          ...update,
          source_message_id: claimed.turn_id,
        })),
      }));
    }

    const planned = await authoritativelyPlanConversationTurnV1({
      turn: {
        workspace_id: workspaceId,
        conversation_id: claimed.batch.conversation_id,
        contact_id: claimed.batch.contact_id,
      },
      workspace_slug: workspaceSlug,
      move: interpretedMove,
      business_context: claimed.business_context,
      catalog_index: claimed.catalog_index,
    }, {
      state_store: stateStore,
      contact_intake: loadContactIntakeV1,
      call_intake_readiness: (contactId, conversationId) => (
        loadCallIntakeReadinessV1(contactId, conversationId, sql)
      ),
    });
    const commitInput = {
      turn_id: claimed.turn_id,
      trace_id: input.trace_id,
      authorized_offering_code: null,
      authorized_payment_plan: null,
      conversation_pipeline_v1: {
        move: {
          ...interpretedMove,
          secondary_moves: [...interpretedMove.secondary_moves],
          vetoes: [...interpretedMove.vetoes],
        },
        plan_hash: planned.plan_hash,
        composition: composition ?? valueFreeComposition(planned.fact_refs.map((fact) => fact.id)),
      },
      decision: placeholderDecision(),
      model: {
        provider: 'groq-direct' as const,
        model: 'conversation-pipeline-v1-test',
        prompt_version: 'conversation-pipeline-v1-test',
      },
      batch_id: claimed.batch.id,
      claim_token: claimed.batch.claim_token,
    };
    return { claimed, planned, commitInput };
  }

  async function commitTurn(
    text: string,
    interpretedMove: ConversationMoveV1,
    composition?: ParsedConversationPipelineCommitV1['composition'],
    profileUpdates: readonly Omit<ContactProfileUpdateV1, 'source_message_id'>[] = [],
  ) {
    const prepared = await prepareTurn(text, interpretedMove, composition, profileUpdates);
    const committed = await commitClaimedDecision(prepared.commitInput, { store: orchestrationStore });
    expect(committed.status).toBe('committed');
    expect(committed.batch_completion).toBe('completed');
    if (committed.outbound) {
      expect(verifyAuthorizedEgress({
        content: committed.outbound.content,
        manifest: committed.outbound.authorized_egress,
      })).toEqual({ ok: true });
    }
    return { ...prepared, committed };
  }

  it('completes the governed sales journey with one offer, link and projection under replay/concurrency', async () => {
    const informed = await commitTurn(
      'Quiero conocer la formación de redes',
      move('ask_course_information', { course_reference: 'Redes Informáticas' }),
      {
        schema_version: 1,
        narrative: {
          opening: 'Por lo que buscás, Redes Informáticas puede encajarte.',
          explanation: 'Te acompaño a evaluar si es la opción indicada para vos.',
          next_question: '¿Querés que te cuente cómo seguir?',
        },
        used_fact_ids: [
          'offering:redes-informaticas:name:v1',
          'offering:redes-informaticas:description:v1',
          'offering:redes-informaticas:duration:v1',
          'offering:redes-informaticas:modality:v1',
        ],
      },
    );
    expect(informed.committed.outbound?.content).toContain(
      'Por lo que buscás, Redes Informáticas puede encajarte.',
    );
    expect(informed.committed.outbound?.content).not.toContain(
      'No tengo ese dato confirmado en el catálogo',
    );
    expect(informed.committed.outbound?.content).toContain('Redes Informáticas');
    expect(informed.committed.outbound?.content).toContain('24 clases');
    expect(informed.committed.outbound?.content).toContain('llamada');

    const chat = await commitTurn(
      'Mantengamos este intercambio en formato escrito',
      move('continue_by_chat'),
    );
    expect(chat.committed.outbound?.content).toContain('siguiente paso autorizado');

    const incompleteCall = await commitTurn(
      'Cambié de idea y deseo una comunicación por voz',
      move('request_call'),
    );
    expect(incompleteCall.planned.plan.response_goal).toBe('request_contact_details');
    expect(incompleteCall.committed.call_request).toBeNull();

    // El dato escrito se persiste antes de planificar la respuesta, como en el
    // endpoint de perfil de producción. Completar el último dato no equivale a
    // aceptar la llamada: hace falta un pedido posterior y explícito.
    const identityConfirmation = await commitTurn(
      'Soy Ariana Paz, ariana.paz@example.test',
      move('provide_contact_details'),
      undefined,
      [
        { field: 'nombre', value: 'Ariana', operation: 'set', source_quote: 'Ariana' },
        { field: 'apellido', value: 'Paz', operation: 'set', source_quote: 'Paz' },
        { field: 'correo', value: 'ariana.paz@example.test', operation: 'set', source_quote: 'ariana.paz@example.test' },
      ],
    );
    expect(identityConfirmation.committed.call_request).toBeNull();

    const call = await commitTurn(
      'Ya te pasé los datos. Llamame ahora',
      move('request_call'),
    );
    expect(call.committed.call_request).not.toBeNull();

    const options = await commitTurn(
      'Mostrame las alternativas para abonar',
      move('ask_payment_options'),
    );
    expect(options.committed.outbound?.content).toContain('12 pagos mensuales de USD 30');

    const selected = await commitTurn(
      'Me quedo con la primera alternativa',
      move('select_payment_plan', { payment_plan: 'monthly_12' }),
    );
    expect(selected.committed.outbound?.content).not.toContain(paymentLinks.monthly_12);

    const deferred = await commitTurn(
      'Conservá la selección para otra ocasión',
      move('defer_payment', { vetoes: ['payment_link'] }),
    );
    expect(deferred.committed.outbound?.content).not.toContain(paymentLinks.monthly_12);

    // The identity was already confirmed for the call. A later explicit
    // payment-link request may therefore advance without asking it again, and
    // the side effect must remain exactly-once under concurrent commits.
    const payment = await prepareTurn(
      'Retomemos el paso pendiente y compartime el acceso de cobro',
      move('request_payment_link'),
    );
    const concurrent = await Promise.all([
      commitClaimedDecision(payment.commitInput, { store: orchestrationStore }),
      commitClaimedDecision(payment.commitInput, { store: orchestrationStore }),
    ]);
    expect(concurrent.map((result) => result.status).sort()).toEqual(['committed', 'duplicate']);
    const committed = concurrent.find((result) => result.status === 'committed')!;
    expect(committed.outbound?.content.split(paymentLinks.monthly_12)).toHaveLength(2);

    await recordDeliveryReport({
      outbound_id: committed.outbound!.id,
      trace_id: randomUUID(),
      status: 'submitted_to_botpress',
      botpress_message_id: `bp-${randomUUID()}`,
      replayed: false,
      error_code: null,
      delivery_attempt: committed.outbound!.delivery_attempt,
    });

    const rows = await db!<Array<{
      call_offers: number;
      call_sessions: number;
      links: number;
      projection_jobs: number;
      payment_actions: number;
      state_events_for_payment: number;
    }>>`
      SELECT
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND ad.response_type = 'call_offer') AS call_offers,
        (SELECT count(*)::integer FROM call_sessions
         WHERE conversation_id = ${payment.claimed.batch.conversation_id}::uuid) AS call_sessions,
        (SELECT count(*)::integer FROM messages
         WHERE conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND direction = 'outbound' AND content LIKE ${`%${paymentLinks.monthly_12}%`}) AS links,
        (SELECT count(*)::integer FROM payment_projection_jobs job
         JOIN agent_decisions ad ON ad.id = job.decision_id
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${payment.claimed.batch.conversation_id}::uuid) AS projection_jobs,
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND ad.business_action ->> 'type' = 'send_payment_link') AS payment_actions,
        (SELECT count(*)::integer FROM conversation_sales_context_state_events_v1
         WHERE conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND source_turn_id = ${payment.claimed.turn_id}::uuid) AS state_events_for_payment
    `;
    expect(rows[0]).toEqual({
      call_offers: 1,
      call_sessions: 1,
      links: 1,
      projection_jobs: 1,
      payment_actions: 1,
      state_events_for_payment: 1,
    });

    // A delivered link enriches the one operator-facing lead row with the
    // canonical course and plan while PostgreSQL remains authoritative.
    const beforeReport = await db!<Array<{ payload: Record<string, string> }>>`
      SELECT payload FROM sheet_projection_rows
      WHERE projection_key = ${leadProjectionKey(workspaceId, payment.claimed.batch.contact_id)}
    `;
    expect(beforeReport).toHaveLength(1);
    expect(beforeReport[0].payload).toEqual({
      fecha_ingreso: expect.stringMatching(/^\d{2}\/\d{2}\/\d{4}$/u),
      hora_inicio: expect.stringMatching(/^\d{2}:\d{2}$/u),
      nombre: 'Ariana',
      apellido: 'Paz',
      mail: 'ariana.paz@example.test',
      telefono: expect.stringMatching(/^\+54911\d{8}$/u),
      campana: '',
      anuncio: '',
      tipo_de_curso: 'Redes Informáticas',
      plan: 'monthly_12',
      monto: 'USD 30.00',
      pago: 'No',
      fecha_venta: '',
    });

    // The customer says they paid. Repeating it must not repeat the row.
    for (const text of ['Ya hice el pago', 'Te confirmo que ya lo pagué']) {
      await commitTurn(text, move('report_payment'));
    }
    const afterReport = await db!<Array<{ payload: Record<string, string> }>>`
      SELECT payload FROM sheet_projection_rows
      WHERE projection_key = ${leadProjectionKey(workspaceId, payment.claimed.batch.contact_id)}
    `;
    expect(afterReport).toHaveLength(1);
    expect(afterReport[0].payload).toEqual({
      fecha_ingreso: expect.stringMatching(/^\d{2}\/\d{2}\/\d{4}$/u),
      hora_inicio: expect.stringMatching(/^\d{2}:\d{2}$/u),
      nombre: 'Ariana',
      apellido: 'Paz',
      mail: 'ariana.paz@example.test',
      telefono: expect.stringMatching(/^\+54911\d{8}$/u),
      campana: '',
      anuncio: '',
      tipo_de_curso: 'Redes Informáticas',
      plan: 'monthly_12',
      monto: 'USD 30.00',
      pago: 'No',
      fecha_venta: '',
    });

    const finalState = await stateStore.load(
      workspaceSlug,
      payment.claimed.batch.conversation_id,
      payment.claimed.batch.contact_id,
    );
    expect(finalState).toMatchObject({
      selected_offering_code: 'redes-informaticas',
      selected_payment_plan: 'monthly_12',
      stage: 'payment_link_sent',
      call_preference: 'call',
      call_offer_status: 'accepted',
      call_offer_count: 1,
      awaiting_reply: 'none',
    });

    const memoryTurnText = 'Mi objetivo es conseguir trabajo en tecnología';
    const memoryTurn = await prepareTurn(memoryTurnText, move('continue_by_chat'));
    const memoryCommit = await commitClaimedDecision({
      ...memoryTurn.commitInput,
      decision: {
        ...memoryTurn.commitInput.decision,
        memory_candidates: [{
          type: 'study_goal' as const,
          key: 'career_goal',
          value: 'conseguir trabajo en tecnología',
          source_quote: memoryTurnText,
          confidence: 0.97,
        }],
      },
    }, { store: orchestrationStore });
    expect(memoryCommit.status).toBe('committed');
    await expect(db!<Array<{ candidate: { key: string }; status: string }>>`
      SELECT candidate, status
      FROM agent_a_memory_projection_jobs
      WHERE decision_id = ${memoryCommit.decision_id}::uuid
    `).resolves.toEqual([{
      candidate: expect.objectContaining({ key: 'career_goal' }),
      status: 'pending',
    }]);
  });

  // Continues the conversation left by the journey above, whose monthly_12 link
  // was already sent. Production answered every follow-up about that link with
  // one fixed sentence that did not address the question.
  it('answers a question about an already sent link in context without emitting a second one', async () => {
    const followUp = await commitTurn(
      '¿Ese link que enviaste es el del pago?',
      move('request_payment_link'),
      {
        schema_version: 1,
        narrative: {
          opening: 'Sí, ese mismo es el link para pagar la inscripción.',
          explanation: 'No hace falta que te mande otro, ese sigue activo.',
          next_question: '¿Querés que te acompañe mientras lo completás?',
        },
        used_fact_ids: [],
      },
    );

    const content = followUp.committed.outbound?.content ?? '';
    expect(content).toContain('Sí, ese mismo es el link para pagar la inscripción.');
    expect(content).not.toContain('Revisá el mensaje anterior');
    expect(content).not.toContain(paymentLinks.monthly_12);

    const rows = await db!<Array<{ links: number; projection_jobs: number; payment_actions: number }>>`
      SELECT
        (SELECT count(*)::integer FROM messages
         WHERE conversation_id = ${followUp.claimed.batch.conversation_id}::uuid
           AND direction = 'outbound' AND content LIKE ${`%${paymentLinks.monthly_12}%`}) AS links,
        (SELECT count(*)::integer FROM payment_projection_jobs job
         JOIN agent_decisions ad ON ad.id = job.decision_id
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${followUp.claimed.batch.conversation_id}::uuid) AS projection_jobs,
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${followUp.claimed.batch.conversation_id}::uuid
           AND ad.business_action ->> 'type' = 'send_payment_link') AS payment_actions
    `;
    expect(rows[0]).toEqual({ links: 1, projection_jobs: 1, payment_actions: 1 });
  });

  // El cliente pregunta por el link que ya recibió. La respuesta debe contestar
  // eso, sin emitir un segundo link ni una segunda acción, y el replay del
  // mismo commit no puede duplicar nada.
  it('answers about the existing link and survives a replay with one link, action and projection', async () => {
    const asked = await commitTurn(
      '¿Ese link que enviaste es el del pago?',
      move('request_payment_link'),
      {
        schema_version: 1,
        narrative: {
          opening: 'Sí, ese mismo es el link para pagar la inscripción.',
          explanation: 'No hace falta que te mande otro, sigue activo.',
          next_question: '¿Querés que te acompañe mientras lo completás?',
        },
        used_fact_ids: [],
      },
    );

    const content = asked.committed.outbound?.content ?? '';
    expect(content).toContain('Sí, ese mismo es el link para pagar la inscripción.');
    expect(content).not.toContain(paymentLinks.monthly_12);
    expect(content).not.toContain('Revisá el mensaje anterior');

    const replayed = await commitClaimedDecision(asked.commitInput, { store: orchestrationStore });
    expect(replayed.status).toBe('duplicate');

    const rows = await db!<Array<{ links: number; actions: number; projections: number }>>`
      SELECT
        (SELECT count(*)::integer FROM messages
         WHERE conversation_id = ${asked.claimed.batch.conversation_id}::uuid
           AND direction = 'outbound' AND content LIKE ${`%${paymentLinks.monthly_12}%`}) AS links,
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${asked.claimed.batch.conversation_id}::uuid
           AND ad.business_action ->> 'type' = 'send_payment_link') AS actions,
        (SELECT count(*)::integer FROM payment_projection_jobs job
         JOIN agent_decisions ad ON ad.id = job.decision_id
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${asked.claimed.batch.conversation_id}::uuid) AS projections
    `;
    expect(rows[0]).toEqual({ links: 1, actions: 1, projections: 1 });
  });

  // Continues the same conversation. A greeting inside a live session is not a
  // reopening: the customer is still here and the context is still theirs.
  it('keeps the live commercial session when a greeting arrives minutes later', async () => {
    const greeting = await commitTurn('Buenas tardes', move('greeting'));

    const live = await stateStore.load(
      workspaceSlug,
      greeting.claimed.batch.conversation_id,
      greeting.claimed.batch.contact_id,
    );
    expect(live).toMatchObject({
      selected_offering_code: 'redes-informaticas',
      selected_payment_plan: 'monthly_12',
      stage: 'payment_link_sent',
    });
    expect(greeting.committed.outbound?.content).not.toContain(paymentLinks.monthly_12);
  });

  // The production incident: a greeting hours after a link was sent inherited
  // the course, the plan and the pending payment question. `sales_context_states`
  // (legacy) still holds monthly_12 and must not be able to reopen it either.
  it('opens a new session when a greeting arrives on a conversation gone quiet', async () => {
    const aged = await db!<Array<{ conversation_id: string; contact_id: string }>>`
      UPDATE conversation_sales_context_states_v1
      SET updated_at = now() - interval '9 hours'
      WHERE conversation_id = (
        SELECT conversation_id FROM conversation_sales_context_states_v1
        ORDER BY updated_at DESC LIMIT 1
      )
      RETURNING conversation_id::text, contact_id::text
    `;
    expect(aged).toHaveLength(1);

    const greeting = await commitTurn('Buenas tardes', move('greeting'));

    const legacy = await salesStore.load(workspaceSlug, greeting.claimed.batch.contact_id);
    expect(legacy?.selected_payment_plan).toBe('monthly_12');

    const state = await stateStore.load(
      workspaceSlug,
      greeting.claimed.batch.conversation_id,
      greeting.claimed.batch.contact_id,
    );
    expect(state).toMatchObject({
      selected_offering_code: null,
      selected_payment_plan: null,
      stage: 'exploring',
    });

    const resumed = await commitTurn('dale, mandame el link', move('request_payment_link'));
    expect(resumed.committed.outbound?.content).not.toContain(paymentLinks.monthly_12);
    expect(resumed.committed.outbound?.content).not.toContain(paymentLinks.monthly_6);
    expect(resumed.committed.outbound?.content).not.toContain(paymentLinks.one_time);

    const after = await db!<Array<{ links: number; payment_actions: number }>>`
      SELECT
        (SELECT count(*)::integer FROM messages
         WHERE conversation_id = ${resumed.claimed.batch.conversation_id}::uuid
           AND direction = 'outbound' AND content LIKE ${`%${paymentLinks.monthly_12}%`}) AS links,
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${resumed.claimed.batch.conversation_id}::uuid
           AND ad.business_action ->> 'type' = 'send_payment_link') AS payment_actions
    `;
    expect(after[0]).toEqual({ links: 1, payment_actions: 1 });
  });
});
