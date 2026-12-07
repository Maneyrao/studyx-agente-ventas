import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';

const f = vi.hoisted(() => ({
  db: vi.fn(), claim: vi.fn(), commit: vi.fn(), generate: vi.fn(), context: vi.fn(), resolve: vi.fn(), recover: vi.fn(),
}));
vi.mock('@/lib/db/orchestrator', () => ({ sql: f.db }));
vi.mock('@/app/api/agent/batches/[batch_id]/claim/route', () => ({ POST: f.claim }));
vi.mock('@/features/orchestration/application/commit-claimed-decision', () => ({ commitClaimedDecision: f.commit }));
vi.mock('@/features/orchestration/adapters/postgres-turn-recovery', () => ({ scheduleRejectedTurnRecovery: f.recover }));
vi.mock('@/features/orchestration/adapters/postgres-orchestration-store', () => ({ orchestrationStore: {} }));
vi.mock('../../botpress-agent/src/lib/conversation/agent-a-context', () => ({ buildAgentAContextV1: f.context }));
vi.mock(import('../../botpress-agent/src/lib/conversation/agent-a-brain'), async original => ({ ...(await original()), generateDeepSeekAgentATurnProposalV1: f.generate }));
vi.mock('../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless', () => ({ resolveAgentAPlannerlessProposalV2: f.resolve }));
vi.mock('../../botpress-agent/src/schemas/contracts', () => ({
  ClaimResponseSchema: { safeParse: (data: unknown) => ({ success: true, data }) },
}));
import { DecisionPolicyError } from '@/lib/services/decision.service';
import { prepareMetaTestTurn } from '../../scripts/lib/prepare-meta-test-turn';

const batch = randomUUID(), turn = randomUUID(), conversation = randomUUID(), token = randomUUID();
const scope = { turn_id: turn, conversation_id: conversation };
const raw = { response: { messages: ['Un borrador que nunca sale.'] }, move: { move: 'greeting' }, proposed_action: { type: 'none' }, memory_candidates: [] };
const generated = (proposal: unknown) => ({ proposal, provider: 'deepseek-direct', model: 'fake-deepseek' });
const receipt = (text = 'Texto que autorizó el backend.') => {
  const id = randomUUID();
  return { trace_id: batch, decision_kind: 'reply', no_action: true, first_id: id, part_index: 0, part_count: 1,
    id, content: text, manifest: buildAuthorizedEgress({ content: text, authorized_urls: [], protected_facts: [] }),
    text_only: true, owned: true, attempt: 1 };
};
const run = () => prepareMetaTestTurn(batch, batch, 'fixture');
function claim(outcome: string) {
  f.claim.mockResolvedValue(Response.json(outcome === 'claimed' ? { outcome, turn_id: turn, trace_id: batch,
    batch: { id: batch, conversation_id: conversation, claim_token: token },
    contact: { blocked: false, consent_status: 'unknown' }, policy: { may_respond: true, allowed_response_types: ['commercial_reply'] },
    sales_context: { offering_code: null } } : { outcome, trace_id: batch, batch_id: batch }));
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DATABASE_URL', 'postgresql://fixture@127.0.0.1/studyx_whatsapp_preview');
  vi.stubEnv('BUSINESS_WORKSPACE_SLUG', 'local-fixture');
  vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', '+15191111111');
  vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', '11');
  vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '22');
  f.db.mockResolvedValueOnce([scope]);
  f.generate.mockResolvedValue(generated(raw));
  f.resolve.mockImplementation(async ({initial}) => ({ effective: initial }));
  f.context.mockReturnValue({ capabilities: { may_offer_call: true, may_request_call_now: true,
    may_send_payment_link: true, course_bonus: { enabled: true }, chat_followup: {} },
    catalog: { test_payment_options: ['fixture'] }, commercial_state: {} });
  f.commit.mockResolvedValue({ status: 'committed', call_request: null, commercial_followups: [], outbounds: [] });
  claim('claimed');
});

describe('direct Meta test turn', () => {
  it('commits a conversation-only proposal, and returns only persisted authorized text with the physical attempt', async () => {
    const row = receipt();
    f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    expect(await run()).toEqual({kind: 'outbound', parts: [{ id: row.id, text: row.content, attempt: 1 }]});
    expect(f.generate).toHaveBeenCalledWith(expect.objectContaining({ conversation_only: true,
      context: expect.objectContaining({ capabilities: expect.objectContaining({ may_offer_call: false,
        may_request_call_now: false, may_send_payment_link: false, course_bonus: undefined, chat_followup: undefined }),
        catalog: { test_payment_options: [] } }) }));
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.commit).toHaveBeenCalledWith(expect.objectContaining({ turn_id: turn, claim_token: token, trace_id: batch,
      agent_turn_v2: { schema_version: 2, conversation_only: true, proposal: raw },
      supports_send_fencing: true, supports_turn_supersession: true }), expect.anything());
  });

  it('repairs a rejected course name on the same claim and sends only committed text', async () => {
    const final = receipt();
    f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([final]);
    f.commit.mockRejectedValueOnce(new DecisionPolicyError('AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['offering_not_canonical']));
    const result = await run();
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.generate.mock.calls[1]?.[0].context.turn_rejection.rejections).toEqual([{ code: 'FACT_VALUE_MISMATCH', subject: 'offering_not_canonical' }]);
    expect(f.commit.mock.calls.map(args => args[0].claim_token)).toEqual([token, token]);
    expect(result).toMatchObject({ kind: 'outbound', parts: [{id: final.id, text: final.content}] });
  });

  it('revalidates the safe part of Emma’s own draft when the backend identifies the offending sentence', async () => {
    const final = receipt('Qué te gustaría aprender?');
    f.context.mockReturnValue({ commercial_state: {}, capabilities: {},
      catalog: { selected_offering: null, candidate_offerings: [], available_offerings: [], payment_plans: [], general_facts: [] } });
    f.generate.mockResolvedValue(generated({...raw, used_fact_ids: [],
      response: {messages: ['Tenemos un curso de Aeronáutica.', final.content]} }));
    f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([final]);
    f.commit.mockRejectedValueOnce(new DecisionPolicyError('AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION',
      ['offering_not_canonical'], [{code: 'sentence', sentence: 'Tenemos un curso de Aeronáutica.', value: '', message_index: 0}]));
    expect(await run()).toMatchObject({kind: 'outbound', parts: [{text: final.content}]});
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.commit.mock.calls[1]?.[0].agent_turn_v2.proposal.response.messages).toEqual([final.content]);
  });

  it.each(['model', 'backend'])('hands off the same claim after a failed %s repair', async failure => {
    f.db.mockResolvedValueOnce([]);
    const veto = new DecisionPolicyError('AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION', ['offering_not_canonical']);
    f.commit.mockRejectedValueOnce(veto);
    if (failure === 'model') f.generate.mockResolvedValueOnce(generated(raw)).mockRejectedValueOnce(Error('MODEL_TIMEOUT'));
    else f.commit.mockRejectedValueOnce(veto);
    await expect(run()).rejects.toThrow();
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(f.recover).toHaveBeenCalledWith(expect.objectContaining({batchId: batch, claimToken: token, workspaceSlug: 'local-fixture'}));
    expect(f.commit).toHaveBeenCalledTimes(failure === 'model' ? 1 : 2);
  });

  it('does not regenerate or requeue an ambiguous commit', async () => {
    f.db.mockResolvedValueOnce([]);
    f.commit.mockRejectedValueOnce(Error('DB_CONNECTION_LOST'));
    await expect(run()).rejects.toThrow('DB_CONNECTION_LOST');
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('recovers all committed parts in order, without claiming or generating again', async () => {
    const first = {...receipt('Hola.'), part_count: 2};
    const second = {...receipt('Qué quieres aprender?'), first_id: first.id, part_index: 1, part_count: 2};
    f.db.mockResolvedValueOnce([first, second]);
    expect(await run()).toEqual({ kind: 'outbound', parts: [
      {id: first.id, text: first.content, attempt: 1}, {id: second.id, text: second.content, attempt: 1},
    ] });
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each(['waiting', 'absorbed'])('treats %s without a decision as waiting', async outcome => {
    claim(outcome); f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    expect(await run()).toEqual({kind: 'waiting'});
    expect(f.generate).not.toHaveBeenCalled();
  });

  it('recovers a concurrent commit after an absorbed claim', async () => {
    const row = receipt();
    claim('absorbed'); f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    expect(await run()).toEqual({kind: 'outbound', parts: [{id: row.id, text: row.content, attempt: 1}]});
    expect(f.generate).not.toHaveBeenCalled();
  });

  it('requires a positive suppression receipt for a completed turn with no outbound', async () => {
    const silent = {...receipt(), decision_kind: 'suppress', first_id: null, id: null, part_index: null};
    claim('completed'); f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([silent]);
    expect(await run()).toEqual({kind: 'done'});
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each(['completed', 'abandoned', 'not_found'])('does not report a %s batch as delivered without proof', async outcome => {
    claim(outcome); f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(run()).rejects.toThrow('WITHOUT_RECEIPT');
  });

  it.each([
    { id: null }, { part_count: 2 }, { text_only: false }, { owned: false }, { attempt: null },
    { trace_id: randomUUID() }, { no_action: false }, { content: 'Texto cambiado.' },
  ])('blocks corrupted or foreign receipts %#', async mutation => {
    f.db.mockResolvedValueOnce([{...receipt(), ...mutation}]);
    await expect(run()).rejects.toThrow('META_TEST_');
    expect(f.claim).not.toHaveBeenCalled();
  });

  it.each(['Te llamo ahora.', 'Te envío el enlace de pago.', 'Ya te inscribí en el curso.',
    'Te comparto el programa en PDF.', 'Puedo pasarte el enlace si querés.', 'Mañana te vuelvo a escribir.'])('rejects unsupported effect claims even in signed text (%s)', async text => {
    f.db.mockResolvedValueOnce([receipt(text)]);
    await expect(run()).rejects.toThrow('META_TEST_EXTERNAL_EFFECT');
  });

  it.each(['No puedo mandarte el enlace desde acá.', 'Te escribo por acá para responderte.'])('keeps ordinary chat and honest limits (%s)', async text => {
    const row = receipt(text);
    f.db.mockResolvedValueOnce([row]);
    expect(await run()).toEqual({kind: 'outbound', parts: [{id: row.id, text, attempt: 1}]});
  });

  it('blocks actual URLs even with a valid manifest authorizing the link', async () => {
    const text = 'https://example.com/pago';
    f.db.mockResolvedValueOnce([{ ...receipt(text),
      manifest: buildAuthorizedEgress({ content: text, authorized_urls: [text], protected_facts: [] }) }]);
    await expect(run()).rejects.toThrow('META_TEST_EXTERNAL_EFFECT');
  });

  it('does not commit the model’s forbidden call or make a provider request to send it', async () => {
    f.db.mockResolvedValueOnce([]);
    f.generate.mockResolvedValue(generated({...raw, proposed_action: {type: 'request_call_now'}}));
    await expect(run()).rejects.toThrow('META_TEST_EXTERNAL_EFFECT');
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.commit).not.toHaveBeenCalled();
  });

  it('does not report success if commit returns but there is no persisted decision', async () => {
    f.db.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(run()).rejects.toThrow('META_TEST_COMMIT_RECEIPT_MISSING');
  });

  it('refuses any nonlocal database before invoking the database, model, or claim', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://example.org/studyx_whatsapp_preview');
    await expect(run()).rejects.toThrow('REQUIRES_LOCAL_DATABASE');
    expect(f.db).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
  });
});
