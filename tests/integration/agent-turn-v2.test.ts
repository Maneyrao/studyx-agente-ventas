import { seedWrittenCallIntakeV1 } from '../helpers/call-intake-fixtures';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentATurnProposalV1 } from '@/features/conversation/domain/agent-a-brain';
import { PostgresConversationStateStoreV1 } from '@/features/conversation/adapters/postgres-conversation-state-store';
import { PostgresBusinessContextStore } from '@/features/orchestration/adapters/postgres-business-context';
import { PostgresKnowledgeRetriever, PostgresMemoryRetriever } from '@/features/orchestration/adapters/postgres-retrievers';
import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { claimBatch, DEFAULT_CONTEXT_LIMITS } from '@/features/orchestration/application/claim-batch';
import { commitClaimedDecision } from '@/features/orchestration/application/commit-claimed-decision';
import { buildBusinessContextView, buildCatalogIndexView } from '@/features/orchestration/domain/business-context';
import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { PostgresSalesContextStore } from '@/features/sales/adapters/postgres-sales-context-store';
import { EMBEDDING_DIMENSIONS } from '@/lib/embeddings/gemini';
import { sql } from '@/lib/db/orchestrator';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { openLocalTestDatabase } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;

const link12 = 'https://buy.stripe.com/test_plannerless_v2_12';
const link6 = 'https://buy.stripe.com/test_plannerless_v2_6';
const verificationLink = 'https://buy.stripe.com/test_plannerless_v2_050';

function placeholderDecision() {
  return {
    schema_version: 4 as const,
    intent: 'commercial' as const,
    kind: 'reply' as const,
    response: 'El backend autorizará la propuesta completa.',
    response_type: 'commercial_reply' as const,
    confidence: 1,
    reason_code: 'AGENT_A_PLANNERLESS_V2_PENDING_BACKEND',
    business_action: null,
    memory_candidates: [], missing_information: [],
    next_state: 'waiting_user' as const, retrieval_used: null,
  };
}

run('plannerless Agent A vertical', () => {
  const workspaceSlug = `agent-turn-v2-${randomUUID().slice(0, 8)}`;
  const identity = randomUUID();
  const externalConversationId = `conversation-${identity}`;
  const externalUserId = `user-${identity}`;
  const phone = `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const previousEnv: Record<string, string | undefined> = {};
  let workspaceId = '';
  let sequence = 0;
  let previousExternalMessageId: string | null = null;
  const businessStore = new PostgresBusinessContextStore(sql);
  const stateStore = new PostgresConversationStateStoreV1(sql);
  const salesStore = new PostgresSalesContextStore(sql);

  const claimDeps = {
    store: orchestrationStore,
    embedding: {
      embed: async () => Array.from(
        { length: EMBEDDING_DIMENSIONS },
        (_, index) => index === 0 ? 1 : 0,
      ),
    },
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
      'PAYMENT_LINK_CONTADO', 'PAYMENT_LINK_STRIPE_VERIFICATION', 'VOICE_PROVIDER',
    ]) previousEnv[key] = process.env[key];
    process.env.BUSINESS_WORKSPACE_SLUG = workspaceSlug;
    process.env.PAYMENT_LINK_12M = link12;
    process.env.PAYMENT_LINK_6M = link6;
    process.env.PAYMENT_LINK_CONTADO = 'https://buy.stripe.com/test_plannerless_v2_once';
    process.env.PAYMENT_LINK_STRIPE_VERIFICATION = verificationLink;
    process.env.VOICE_PROVIDER = 'telegram_sandbox';

    const workspaces = await db!<Array<{ id: string }>>`
      INSERT INTO workspaces (slug, display_name, metadata)
      VALUES (
        ${workspaceSlug}, 'Plannerless Agent A Test',
        ${db!.json({
          payment_options: [
            { code: 'monthly_12', currency: 'USD', total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: process.env.PAYMENT_LINK_12M },
            { code: 'monthly_6', currency: 'USD', total_amount: '360.00', installments: 6, installment_amount: '60.00', payment_link: link6 },
            { code: 'one_time', currency: 'USD', total_amount: '360.00', installments: 1, installment_amount: '360.00', payment_link: process.env.PAYMENT_LINK_CONTADO },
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
        'course', 'active', 'Formación práctica en infraestructura y redes.',
        'fixed', 360, 'USD', 'custom',
        ${db!.json({ classes: 16, modality: 'online', certification: true })},
        ${db!.json({ academy: 'Tecnología', aliases: ['redes'] })}
      )
    `;
    await seedWrittenCallIntakeV1({ phone, nombre:'Matía', apellido:'Damonte', correo:'matia@example.test' }, sql);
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
    const externalMessageId = `plannerless-${identity}-${sequence}`;
    const result: InboundEnvelope = {
      schema_version: 1, source: 'botpress', channel: 'telegram',
      integration_id: 'telegram-plannerless-v2',
      external_message_id: externalMessageId,
      external_conversation_id: externalConversationId,
      external_user_id: externalUserId,
      phone_e164: phone,
      trace_id: randomUUID(),
      message: {
        type: 'text', text, occurred_at: new Date(Date.now() + sequence * 1_000).toISOString(),
        reply_to_external_message_id: previousExternalMessageId,
      },
    };
    previousExternalMessageId = externalMessageId;
    return result;
  }

  async function commitTurn(text: string, proposal: AgentATurnProposalV1) {
    const input = envelope(text);
    const ingested = await processInboundMessage(input);
    await db!`
      UPDATE inbound_batches SET due_at = now() - interval '1 second'
      WHERE id = ${ingested.batch.id}::uuid
    `;
    const claimed = await claimBatch({
      batch_id: ingested.batch.id,
      claimed_by: 'agent-turn-v2-test',
      trace_id: input.trace_id,
    }, claimDeps);
    if (claimed.outcome !== 'claimed') throw new Error(`expected claimed, got ${claimed.outcome}`);
    const commitInput = {
      turn_id: claimed.turn_id,
      trace_id: input.trace_id,
      authorized_offering_code: null,
      authorized_payment_plan: null,
      conversation_pipeline_v1: null,
      agent_turn_v2: { schema_version: 2 as const, proposal },
      supports_multi_outbound: true,
      decision: placeholderDecision(),
      model: {
        provider: 'deepseek-direct' as const,
        model: 'deepseek-chat-test',
        prompt_version: 'studyx-agent-a-brain-plannerless-test',
      },
      batch_id: claimed.batch.id,
      claim_token: claimed.batch.claim_token,
    };
    const committed = await commitClaimedDecision(commitInput, { store: orchestrationStore });
    expect(committed.status).toBe('committed');
    expect(committed.batch_completion).toBe('completed');
    if (committed.outbound) {
      expect(verifyAuthorizedEgress({
        content: committed.outbound.content,
        manifest: committed.outbound.authorized_egress,
      })).toEqual({ ok: true });
    }
    return { claimed, commitInput, committed };
  }

  it('preserves natural model copy and commits course, plan and one canonical link without a planner', async () => {
    const selected = await commitTurn(
      'Soy Matía Damonte, matia@example.test. Quiero aprender sobre redes.',
      {
        schema_version: 1,
        move: {
          schema_version: 1, move: 'select_course', secondary_moves: [], vetoes: [],
          course_reference: 'redes', confidence: 0.98,
        },
        response: {
          messages: ['Buenísimo, veamos si Redes encaja con lo que querés lograr.'],
          call_offer: 'Si te resulta más cómodo, también podemos conversarlo en una llamada.',
        },
        proposed_action: { type: 'none' },
        used_fact_ids: ['offering:redes-informaticas:name:v1'],
        used_memory_ids: [], memory_candidates: [], repair_of: null,
      },
    );
    expect(selected.committed.outbound?.content).toContain('Buenísimo, veamos si Redes encaja');
    expect(selected.committed.outbound?.content).not.toContain('siguiente paso autorizado');
    expect(selected.committed.outbounds).toHaveLength(2);
    expect(selected.committed.outbounds.map((outbound) => outbound.content)).toEqual([
      'Buenísimo, veamos si Redes encaja con lo que querés lograr.',
      'Si te resulta más cómodo, también podemos conversarlo en una llamada.',
    ]);
    expect(selected.committed.outbounds.map((outbound) => outbound.part_index)).toEqual([0, 1]);
    expect(selected.committed.outbounds.every((outbound) => outbound.part_count === 2)).toBe(true);

    const selectedReplay = await commitClaimedDecision(
      selected.commitInput,
      { store: orchestrationStore },
    );
    expect(selectedReplay.status).toBe('duplicate');
    expect(selectedReplay.outbounds).toEqual(selected.committed.outbounds);

    const planSelected = await commitTurn('Me quedo con 12 cuotas', {
      schema_version: 1,
      move: {
        schema_version: 1, move: 'select_payment_plan', secondary_moves: [], vetoes: [],
        payment_plan: 'monthly_12', confidence: 0.99,
      },
      response: { messages: ['Perfecto, guardo esa opción. Cuando quieras avanzar, decime y seguimos.'] },
      proposed_action: { type: 'none' },
      used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
    });

    // Production can contain a stale legacy row from before plannerless V2:
    // the active conversation state has the durable plan, while the legacy
    // sales projection still says the older one-time plan. Payment authority must follow the
    // state reloaded and authorized by this same Agent Turn V2 transaction.
    await db!`
      UPDATE sales_context_states
      SET stage = 'course_selected', selected_payment_plan = 'one_time'
      WHERE contact_id = ${planSelected.claimed.batch.contact_id}::uuid
    `;

    // Exact production wording after the agent asked whether to proceed with
    // the already persisted plan. Agent A owns that semantic interpretation;
    // the backend must validate the selected plan without reclassifying text.
    const payment = await commitTurn('Sí, ¿cómo se paga?', {
      schema_version: 1,
      move: {
        schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [],
        // Reproduce the production failure: the model inferred another plan
        // even though this turn did not change the durable customer choice.
        payment_plan: 'one_time', confidence: 0.99,
      },
      response: { messages: ['Dale, te lo comparto para que puedas avanzar.'] },
      proposed_action: {
        type: 'send_payment_link', offering_code: 'redes-informaticas', payment_plan: 'one_time',
      },
      used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
    });
    expect(payment.committed.outbound?.content).toContain('Dale, te lo comparto');
    expect(payment.committed.outbounds.filter((outbound) => outbound.content.includes(link12))).toHaveLength(1);
    expect(payment.committed.outbounds.map((outbound) => outbound.content).join('\n')).toContain(link12);

    const replay = await commitClaimedDecision(payment.commitInput, { store: orchestrationStore });
    expect(replay.status).toBe('duplicate');

    const rows = await db!<Array<{ links: number; actions: number; jobs: number }>>`
      SELECT
        (SELECT count(*)::integer FROM messages
         WHERE conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND direction = 'outbound' AND content LIKE ${`%${link12}%`}) AS links,
        (SELECT count(*)::integer FROM agent_decisions ad
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${payment.claimed.batch.conversation_id}::uuid
           AND ad.business_action ->> 'type' = 'send_payment_link') AS actions,
        (SELECT count(*)::integer FROM payment_projection_jobs job
         JOIN agent_decisions ad ON ad.id = job.decision_id
         JOIN messages m ON m.id = ad.turn_id
         WHERE m.conversation_id = ${payment.claimed.batch.conversation_id}::uuid) AS jobs
    `;
    expect(rows[0]).toEqual({ links: 1, actions: 1, jobs: 1 });

    const state = await stateStore.load(
      workspaceSlug, payment.claimed.batch.conversation_id, payment.claimed.batch.contact_id,
    );
    expect(state).toMatchObject({
      selected_offering_code: 'redes-informaticas', selected_payment_plan: 'monthly_12',
      stage: 'payment_link_sent', call_offer_count: 1,
    });
  });

  it.each([
    'Dale, te paso el link de prueba.',
    'Un pago de USD 0.50.',
  ])('delivers a correlated USD 0.50 test link without changing the commercial plan: %s', async (copy) => {
    const payment = await commitTurn('Mandame el link de prueba de 0,50 dólares.', {
      schema_version: 1,
      move: {
        schema_version: 1,
        move: 'request_payment_link',
        secondary_moves: [],
        vetoes: [],
        confidence: 1,
      },
      response: {
        messages: [
          `${copy} Cuando Stripe acredite el pago, el equipo gestionará tu inscripción y acceso.`,
        ],
      },
      proposed_action: {
        type: 'send_test_payment_link',
        offering_code: 'redes-informaticas',
      },
      used_fact_ids: [
        'payment-test:stripe_verification_050:label:v1',
        'process:human_verification:v1',
        'process:access_after_verification:v1',
      ],
      used_memory_ids: [],
      memory_candidates: [],
      repair_of: null,
    });

    const content = payment.committed.outbounds.map((outbound) => outbound.content).join('\n');
    expect(content).toContain('el equipo gestionará tu inscripción y acceso');
    expect(content).toContain(verificationLink);
    expect(content).toContain('client_reference_id=');
    const rows = await db!<Array<{ amount: string; plan_code: string | null }>>`
      SELECT amount::text AS amount, plan_code
      FROM payments
      WHERE idempotency_key = ${`agent-a-stripe-verification:${payment.claimed.turn_id}`}
    `;
    expect(rows).toEqual([{ amount: '0.50', plan_code: null }]);

    const state = await stateStore.load(
      workspaceSlug, payment.claimed.batch.conversation_id, payment.claimed.batch.contact_id,
    );
    expect(state?.selected_payment_plan).toBe('monthly_12');
  });

  it('creates a sandbox purchase after a historical unverified claim and replays it without duplication', async () => {
    const previousMode = process.env.PAYMENT_LINK_ENVIRONMENT;
    const previousLink = process.env.PAYMENT_LINK_SANDBOX_6M;
    try {
      process.env.PAYMENT_LINK_ENVIRONMENT = 'test';
      process.env.PAYMENT_LINK_SANDBOX_6M = link6;
      // Keep the old statement and the old payment ledger intact. Only this
      // test customer's current course/plan selection is reset for the retry.
      await db!`
        UPDATE conversation_sales_context_states_v1
        SET selected_offering_code = 'redes-informaticas', selected_payment_plan = 'monthly_6',
            stage = 'plan_selected', awaiting_reply = 'payment_confirmation',
            payment_reported_at = '2026-10-03T10:57:31.097Z'::timestamptz,
            payment_link_request = NULL, updated_at = now()
        WHERE workspace_id = ${workspaceId}::uuid
      `;
      const payment = await commitTurn('y el link?', {
        schema_version: 1,
        move: { schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Ahí va. El enlace es de Stripe.'] },
        proposed_action: { type: 'none' }, used_fact_ids: [], used_memory_ids: [],
        memory_candidates: [], repair_of: null,
      });
      const texts = payment.committed.outbounds.map(outbound => outbound.content).join('\n');
      expect(texts).toContain(link6);
      expect(texts).toMatch(/client_reference_id=[0-9a-f-]{36}/u);
      const ledger = await db!`
        SELECT id,environment,status,source_conversation_id,registration_email
        FROM payments WHERE idempotency_key = ${`agent-a-payment-link:${payment.claimed.turn_id}`}
      `;
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({ environment: 'test', status: 'reserved',
        source_conversation_id: payment.claimed.batch.conversation_id, registration_email: 'matia@example.test' });
      const replay = await commitClaimedDecision(payment.commitInput, { store: orchestrationStore });
      expect(replay.status).toBe('duplicate');
      expect(replay.outbounds).toEqual(payment.committed.outbounds);
      const resend = await commitTurn('No encuentro el enlace, mandamelo otra vez', {
        schema_version: 1,
        move: { schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Te paso el enlace de nuevo.'] },
        proposed_action: { type: 'none' }, used_fact_ids: [], used_memory_ids: [],
        memory_candidates: [], repair_of: null,
      });
      const resentText = resend.committed.outbounds.map(outbound => outbound.content).join('\n');
      expect(resentText).toContain(`client_reference_id=${ledger[0].id}`);
      const purchaseCount = await db!`
        SELECT count(*)::integer AS n FROM payments
        WHERE workspace_id = ${workspaceId}::uuid AND environment = 'test' AND plan_code = 'monthly_6'
      `;
      expect(purchaseCount[0].n).toBe(1);
      const state = await stateStore.load(workspaceSlug, payment.claimed.batch.conversation_id, payment.claimed.batch.contact_id);
      expect(state).toMatchObject({ stage: 'payment_link_sent', payment_reported_at: expect.any(String),
        payment_link_request: { status: 'consumed' } });
    } finally {
      if (previousMode === undefined) delete process.env.PAYMENT_LINK_ENVIRONMENT;
      else process.env.PAYMENT_LINK_ENVIRONMENT = previousMode;
      if (previousLink === undefined) delete process.env.PAYMENT_LINK_SANDBOX_6M;
      else process.env.PAYMENT_LINK_SANDBOX_6M = previousLink;
    }
  });

  it('rejects a fabricated two-payment test option despite an authorized test link', async () => {
    await expect(commitTurn('Mandame el link de prueba de 0,50 dólares.', {
      schema_version: 1,
      move: { schema_version: 1, move: 'request_payment_link', secondary_moves: [], vetoes: [], confidence: 1 },
      response: { messages: ['Podés hacerlo en 2 pagos de USD 0.50.'] },
      proposed_action: { type: 'send_test_payment_link', offering_code: 'redes-informaticas' },
      used_fact_ids: ['payment-test:stripe_verification_050:label:v1'],
      used_memory_ids: [], memory_candidates: [], repair_of: null,
    })).rejects.toMatchObject({
      reason: 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION',
      subjects: ['payment_plan_not_canonical'],
    });
  });

  it('commits a natural customer-scoped discount denial through the complete backend boundary', async () => {
    const content = 'No te corresponde un descuento por haberte anotado antes. El precio es el mismo para todos.';
    const result = await commitTurn('¿Tengo descuento por haberme anotado?', {
      schema_version: 1,
      move: {
        schema_version: 1,
        move: 'ask_payment_options',
        secondary_moves: [],
        vetoes: [],
        confidence: 1,
      },
      response: { messages: [content] },
      proposed_action: { type: 'none' },
      used_fact_ids: [],
      used_memory_ids: [],
      memory_candidates: [],
      repair_of: null,
    });

    expect(result.committed.outbound?.content).toBe(content);
    const [decision] = await db!<Array<{ reason_code: string; model_provider: string }>>`
      SELECT reason_code, model_provider
      FROM agent_decisions
      WHERE id = ${result.committed.decision_id}::uuid
    `;
    expect(decision).toEqual({ reason_code: 'AGENT_A_PLANNERLESS_V2', model_provider: 'deepseek-direct' });
  });

  it('commits the natural discount refusal that production previously rejected', async () => {
    const content = 'No hacemos descuentos. El total es USD 360.';
    const result = await commitTurn('Ofreces descuentos?', {
      schema_version: 1,
      move: {
        schema_version: 1,
        move: 'ask_payment_options',
        secondary_moves: [],
        vetoes: [],
        confidence: 1,
      },
      response: { messages: [content] },
      proposed_action: { type: 'none' },
      used_fact_ids: [],
      used_memory_ids: [],
      stage_hypothesis: 'qualified',
      memory_candidates: [],
      repair_of: null,
    });

    expect(result.committed.status).toBe('committed');
    expect(result.committed.outbound?.content).toBe(content);
  });

  it('keeps a natural Agent A uncertainty reply even when the heuristic labels it commercial', async () => {
    const content = 'No tengo confirmado si hay un descuento por ser alumno. Puedo orientarte con los planes disponibles.';
    const result = await commitTurn('¿Tengo descuento por haberme anotado?', {
      schema_version: 1,
      move: {
        schema_version: 1,
        move: 'ask_payment_options',
        secondary_moves: [],
        vetoes: [],
        confidence: 1,
      },
      response: { messages: [content] },
      proposed_action: { type: 'none' },
      used_fact_ids: [],
      used_memory_ids: [],
      memory_candidates: [],
      repair_of: null,
    });

    expect(result.committed.outbound?.content).toBe(content);
    expect(result.committed.status).toBe('committed');
  });

});
