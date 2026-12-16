import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST as claimBatch } from '@/app/api/agent/batches/[batch_id]/claim/route';
import { loadBusinessWorkspaceConfig } from '@/lib/config';
import { sql } from '@/lib/db/orchestrator';
import { parseDecisionAnyVersion } from '@/features/orchestration/domain/decision-v4';
import { verifyAuthorizedEgress } from '@/features/orchestration/domain/egress-guard';
import { commitClaimedDecision, type CommitClaimedDecisionInput } from '@/features/orchestration/application/commit-claimed-decision';
import { DecisionPolicyError } from '@/lib/services/decision.service';
import { scheduleRejectedTurnRecovery } from '@/features/orchestration/adapters/postgres-turn-recovery';
import { orchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { requireLocalWhatsAppPreviewDatabase, WHATSAPP_PREVIEW_DATABASE_NAME } from '@/features/messaging/domain/whatsapp-preview-input';
import { assertsCompletedOperationalOutcome, confirmsACall, solicitsACall } from '@/features/conversation/domain/operational-promise-guard';
import { claimsImmediateCallDispatchV1 } from '@/shared/conversation/call-dispatch-claim';
import { claimsUnverifiedCallProgressV1 } from '@/shared/conversation/call-progress-claim';
import { claimsImmediatePaymentLinkDeliveryV1 } from '@/shared/conversation/payment-link-claim';
import { claimsProgramSendNowV1 } from '@/shared/conversation/program-send-claim';
import { buildAgentAContextV1 } from '../../botpress-agent/src/lib/conversation/agent-a-context';
import { generateDeepSeekAgentATurnProposalV1 } from '../../botpress-agent/src/lib/conversation/agent-a-brain';
import { salvageFactClaimsV1 } from '../../botpress-agent/src/lib/conversation/agent-a-claim-repair';
import { resolveAgentAPlannerlessProposalV2 } from '../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless';
import { ClaimResponseSchema, type ClaimedTurn } from '../../botpress-agent/src/schemas/contracts';
import type { AgentAContextV1, AgentATurnProposalV1 } from '../../botpress-agent/src/schemas/agent-a-brain';
import type { TurnRejectionV1 } from '../../botpress-agent/src/schemas/turn-rejection';
import { routeCommercialTurn } from '../../botpress-agent/src/utils/commercial-router';
import { suppress } from '../../botpress-agent/src/utils/decision-policy';
import { AGENT_A_BRAIN_PROMPT_VERSION } from '../../botpress-agent/src/prompts/agent-a-brain-v1';

type Part = { id: string; text: string; attempt: number };
type Prepared = { kind: 'waiting' } | { kind: 'done' } | { kind: 'outbound'; parts: Part[] };
type BatchScope = { turn_id: string; conversation_id: string; integration: string };

async function scopeOf(batchId: string): Promise<BatchScope> {
  requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
  const { workspaceSlug } = loadBusinessWorkspaceConfig();
  const account = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() ?? '';
  const number = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim() ?? '';
  if (![account, number].every(id => /^[0-9]{1,32}$/u.test(id))) throw new Error('META_TEST_ACCOUNT_UNCONFIGURED');
  const integration = `${account}:${number}`;
  const recipients = (process.env.STUDYX_META_TEST_RECIPIENTS ?? '').split(',').map(value => value.trim())
    .filter(phone => /^\+[1-9]\d{7,14}$/u.test(phone) && !phone.startsWith('+999'));
  if (!recipients.length) throw new Error('META_TEST_RECIPIENTS_REQUIRED');
  // Every member, including the representative, must originate in the signed
  // inbox for this one account and local workspace. Do this before any claim.
  const [row] = await sql<Array<Omit<BatchScope, 'integration'>>>`
    SELECT b.representative_turn_id AS turn_id, b.conversation_id
    FROM inbound_batches b
    JOIN messages origin ON origin.id=b.representative_turn_id AND origin.batch_id=b.id
      AND origin.conversation_id=b.conversation_id AND origin.direction='inbound'
    JOIN contacts c ON c.id=b.contact_id AND c.phone=ANY(${recipients}::text[])
    JOIN conversations conv ON conv.id=b.conversation_id AND conv.contact_id=b.contact_id AND conv.channel='whatsapp'
    JOIN channel_threads ct ON ct.id=conv.channel_thread_id AND ct.contact_id=b.contact_id
      AND ct.channel='whatsapp' AND ct.provider='whatsapp_cloud' AND ct.integration_id=${integration}
    JOIN workspaces w ON w.slug=${workspaceSlug} AND w.status='active' AND w.environment IN ('sandbox','staging')
    JOIN workspace_contacts member ON member.workspace_id=w.id AND member.contact_id=b.contact_id
    WHERE b.id=${batchId}::uuid AND ct.metadata->>'workspace_id'=w.id::text AND current_database()=${WHATSAPP_PREVIEW_DATABASE_NAME}
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        LEFT JOIN channel_events e ON e.id=m.source_event_id AND e.provider='whatsapp_cloud'
          AND e.integration_id=${integration} AND e.channel_thread_id=ct.id AND e.channel='whatsapp' AND e.event_kind='inbound_message'
        LEFT JOIN studyx_private.whatsapp_webhook_inbox i ON i.preview_batch_id=b.id AND i.workspace_id=w.id
          AND i.kind='message' AND i.business_account_id=${account} AND i.phone_number_id=${number}
          AND i.message_id=e.external_message_id AND i.payload->'message'->>'type'='text'
          AND i.payload#>>'{message,id}'=i.message_id AND i.payload#>>'{message,from}'=substr(c.phone,2)
        WHERE m.batch_id=b.id AND m.direction='inbound'
          AND (i.id IS NULL OR m.conversation_id<>b.conversation_id OR m.contact_id<>origin.contact_id))
  `;
  if (!row) throw new Error('META_TEST_BATCH_SCOPE_MISMATCH');
  return { ...row, integration };
}

// Production permits conditional invitations and later delivery. This test
// channel cannot honour those commitments either. Keep factual explanations
// about the customer's own options and explicit statements of unavailability.
function offersUnavailableOperation(text: string): boolean {
  const folded = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const direct = /\b(?:te\s+(?:inscribi|inscribire|matricule|matriculare|di de alta|llamare|llamamos|vuelvo a escribir|escribire)|(?:voy a|puedo|podemos|queres que|quieres que)\s+(?:inscribirte|matricularte|llamarte|te llame|agendar(?:te)? una llamada))\b/gu;
  const resource = /\b(?:link|enlace|pdf|archivo|documento|programa completo|ficha|credenciales)\b/u;
  const send = /\b(?:te\s+(?:lo\s+|la\s+)?(?:paso|mando|envio|adjunto|comparto|pasare|enviare|mandare)|(?:puedo|podemos|voy a|vamos a)\s+(?:pasarte|mandarte|enviarte|adjuntarte|compartirte)|(?:queres|quieres) que te (?:pase|mande|envie|adjunte|comparta))\b/gu;
  return folded.split(/[.!?;\n]|\bpero\b/u).some(clause => {
    const affirmative = (pattern: RegExp) => [...clause.matchAll(pattern)].some(match =>
      !/\b(?:no|nunca|tampoco)\s+(?:te\s+)?$/u.test(clause.slice(0, match.index)));
    const later = /\b(?:manana|luego|despues|el (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)|a las \d|en un rato|mas tarde)\b/u;
    return affirmative(direct) || (later.test(clause) && affirmative(/\bte escribo\b/gu))
      || (resource.test(clause) && affirmative(send));
  });
}

function claimsDisabledEffect(text: string): boolean {
  return offersUnavailableOperation(text) || claimsImmediatePaymentLinkDeliveryV1(text) || claimsProgramSendNowV1(text)
    || claimsImmediateCallDispatchV1(text) || claimsUnverifiedCallProgressV1(text)
    || solicitsACall(text) || confirmsACall(text)
    || text.split(/[.!?;\n]/u).some(assertsCompletedOperationalOutcome);
}

// The durable commit receipt is the only source of transport payloads, on
// both fresh commits and recovery. A send that already started still returns
// its original ID: the caller must use authorizeDeliveryContinuation for
// EACH part and reconcile any already-started send without sending it again.
async function readReceipt(scope: BatchScope, traceId: string): Promise<Prepared | null> {
  const rows = await sql<Array<{
    trace_id: string; decision_kind: string; no_action: boolean; first_id: string | null;
    part_index: number | null; part_count: number | null; id: string | null; content: string | null;
    manifest: { authorized_urls?: unknown[] } | null; text_only: boolean; attempt: number | null; owned: boolean;
  }>>`
    SELECT d.trace_id, d.decision_kind, d.business_action IS NULL AS no_action, d.outbound_message_id AS first_id,
      p.part_index, (m.metadata->>'part_count')::int AS part_count, m.id, m.content,
      m.metadata->'authorized_egress' AS manifest, NOT (m.metadata ? 'course_program') AS text_only,
      od.attempt_count AS attempt, od.provider='whatsapp_cloud' AND od.integration_id=${scope.integration}
        AND od.conversation_id=${scope.conversation_id}::uuid AND od.physical_send_state IS NOT NULL AS owned
    FROM agent_decisions d
    LEFT JOIN agent_decision_outbound_parts p ON p.decision_id=d.id
    LEFT JOIN messages m ON m.id=p.message_id AND m.in_reply_to=d.turn_id AND m.direction='outbound'
      AND m.conversation_id=${scope.conversation_id}::uuid
    LEFT JOIN outbound_deliveries od ON od.message_id=m.id
    WHERE d.turn_id=${scope.turn_id}::uuid ORDER BY p.part_index
  `;
  const first = rows[0];
  if (!first) return null;
  if (first.trace_id !== traceId || !first.no_action) throw new Error('META_TEST_DECISION_SCOPE_MISMATCH');
  if (first.decision_kind === 'suppress' && !first.first_id && first.part_index === null) return { kind: 'done' };
  if (!first.first_id || first.first_id !== first.id) throw new Error('META_TEST_RECEIPT_INCOMPLETE');
  const parts = rows.map((row, index) => {
    if (row.part_index !== index || row.part_count !== rows.length || !row.id || !row.content
      || !row.owned || !row.text_only || !Number.isSafeInteger(row.attempt) || (row.attempt ?? 0) < 1) {
      throw new Error('META_TEST_RECEIPT_INCOMPLETE');
    }
    const authorized = verifyAuthorizedEgress({ content: row.content, manifest: row.manifest });
    if (!authorized.ok) throw new Error(`META_TEST_EGRESS_${authorized.reason}`);
    if (row.manifest?.authorized_urls?.length || claimsDisabledEffect(row.content)) throw new Error('META_TEST_EXTERNAL_EFFECT');
    return { id: row.id, text: row.content, attempt: row.attempt! };
  });
  return { kind: 'outbound', parts };
}

function textOnlyContext(context: AgentAContextV1): AgentAContextV1 {
  const state = context.commercial_state;
  return { ...context,
    catalog: { ...context.catalog, test_payment_options: [] },
    commercial_state: { ...state,
      ...(state.sales_profile ? { sales_profile: { ...state.sales_profile, next_allowed_effects: [] } } : {}),
      ...(state.negotiation ? { negotiation: { ...state.negotiation,
        call_invitation: { ...state.negotiation.call_invitation, authorization: 'not_authorized' } } } : {}),
    },
    ...(context.obligations ? { obligations: { ...context.obligations,
      owes: context.obligations.owes.filter(item => item !== 'payment_link') } } : {}),
    capabilities: { ...context.capabilities, may_offer_call: false, call_offer_required: undefined, may_request_call_now: false,
      may_send_payment_link: false, authorized_payment_plan: null, action_requirements: [],
      call_execution: { next_step: 'none', request_call_now_authorized: false },
      course_programs: { available_offering_codes: [], sent_offering_codes: context.capabilities.course_programs?.sent_offering_codes ?? [] },
      chat_followup: undefined, course_bonus: undefined },
  };
}

function testEffect(proposal: AgentATurnProposalV1): string | null {
  if (proposal.proposed_action.type !== 'none') return proposal.proposed_action.type;
  if (proposal.chat_followup) return 'chat_followup';
  if (proposal.call_destination || proposal.response.call_offer) return 'call_offer';
  if (proposal.response.messages.some(claimsDisabledEffect)) return 'external_effect';
  return null;
}

async function commercialInput(turn: ClaimedTurn, apiKey: string, backendRejection?: TurnRejectionV1) {
  if (!apiKey.trim()) throw new Error('META_TEST_DEEPSEEK_KEY_REQUIRED');
  const base = buildAgentAContextV1(turn, 'Emma');
  if (!base) throw new Error('META_TEST_CONTEXT_UNAVAILABLE');
  const context = textOnlyContext(base);
  let attempts = backendRejection ? 1 : 0;
  const generate = (rejection?: TurnRejectionV1) => {
    if (++attempts > 2) throw new Error('META_TEST_REPAIR_EXHAUSTED');
    return generateDeepSeekAgentATurnProposalV1({ context: rejection ? { ...context, turn_rejection: {
      ...rejection, authorized_alternatives: { ...rejection.authorized_alternatives, actions: ['none'] },
    } } : context, apiKey, signal: new AbortController().signal, conversation_only: true });
  };
  let initial = await generate(backendRejection);
  const prohibited = testEffect(initial.proposal);
  if (prohibited) initial = await generate({
    schema_version: 1, rejection_id: randomUUID(), attempt: 1,
    rejections: [{ code: 'ACTION_NOT_AUTHORIZED', subject: prohibited }],
    authorized_alternatives: { actions: ['none'], fact_ids: [], missing_information: [] },
  });
  const resolved = await resolveAgentAPlannerlessProposalV2({ initial, context, repair_enabled: attempts < 2,
    repair: generate, rejection_id: randomUUID(), semantic_rejections: 'advisory' });
  const { proposal, model, provider } = resolved.effective;
  if (testEffect(proposal)) throw new Error('META_TEST_EXTERNAL_EFFECT');
  return {
    agent_turn_v2: { schema_version: 2 as const, conversation_only: true, proposal },
    decision: parseDecisionAnyVersion({ schema_version: 4, intent: 'commercial', kind: 'reply',
      response: 'El backend preparará la respuesta autorizada.', response_type: 'commercial_reply',
      confidence: 1, reason_code: 'AGENT_A_PLANNERLESS_V2_PENDING_BACKEND', business_action: null,
      memory_candidates: proposal.memory_candidates, missing_information: [], next_state: 'waiting_user', retrieval_used: null }),
    model: { provider, model, prompt_version: AGENT_A_BRAIN_PROMPT_VERSION },
  };
}

export async function prepareMetaTestTurn(batchId: string, traceId: string, apiKey: string, signalTyping?: (batchId: string) => Promise<void>): Promise<Prepared> {
  const scope = await scopeOf(batchId);
  const recovered = await readReceipt(scope, traceId);
  if (recovered) return recovered;
  const response = await claimBatch(new NextRequest(`http://127.0.0.1/api/agent/batches/${batchId}/claim`, {
    method: 'POST', body: JSON.stringify({ claimed_by: `meta-test:${randomUUID()}`, trace_id: traceId }),
  }), { params: Promise.resolve({ batch_id: batchId }) });
  const result = ClaimResponseSchema.safeParse(await response.json());
  if (!result.success) throw new Error(`META_TEST_CLAIM_HTTP_${response.status}`);
  const turn = result.data;
  if (turn.trace_id !== traceId || (turn.outcome === 'claimed' ? turn.batch.id : turn.batch_id) !== batchId) {
    throw new Error('META_TEST_CLAIM_SCOPE_MISMATCH');
  }
  if (turn.outcome !== 'claimed') {
    const concurrent = await readReceipt(scope, traceId);
    if (concurrent) return concurrent;
    if (turn.outcome === 'waiting' || turn.outcome === 'absorbed') return { kind: 'waiting' };
    throw new Error(`META_TEST_CLAIM_${turn.outcome.toUpperCase()}_WITHOUT_RECEIPT`);
  }
  if (turn.turn_id !== scope.turn_id || turn.batch.conversation_id !== scope.conversation_id) throw new Error('META_TEST_CLAIM_SCOPE_MISMATCH');
  let payload: Awaited<ReturnType<typeof commercialInput>>
    | (Pick<CommitClaimedDecisionInput, 'decision' | 'model'> & { agent_turn_v2?: undefined });
  if (turn.policy.may_respond && turn.policy.allowed_response_types.includes('commercial_reply')
    && !turn.contact.blocked && turn.contact.consent_status !== 'revoked') {
    if (signalTyping) void signalTyping(batchId).catch(() => undefined);
    payload = await commercialInput(turn, apiKey);
  } else {
    const route = routeCommercialTurn({ claimed: turn, automationEnabled: true });
    const decision = route.kind === 'deterministic' && route.origin === 'opt_out_ack'
      ? route.decision : suppress(turn.policy.reason ?? 'POLICY_SUPPRESSED');
    payload = { decision: parseDecisionAnyVersion(decision),
      model: { provider: 'botpress', model: 'policy-only', prompt_version: AGENT_A_BRAIN_PROMPT_VERSION } };
  }
  const commit = (input: typeof payload) => commitClaimedDecision({ ...input, turn_id: scope.turn_id, trace_id: traceId,
    authorized_offering_code: turn.sales_context.offering_code, batch_id: batchId, claim_token: turn.batch.claim_token,
    supports_turn_supersession: true, supports_send_fencing: true, supports_multi_outbound: true,
  }, { store: orchestrationStore });
  const checkedCommit = async (input: typeof payload) => {
    try { return await commit(input); }
    catch (error) {
      if (!(error instanceof DecisionPolicyError) || !input.agent_turn_v2
        || error.reason !== 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION') throw error;
      const sentences = error.violations.filter(v => v.code === 'sentence' && v.sentence.trim());
      const base = sentences.length ? buildAgentAContextV1(turn, 'Emma') : null;
      if (!base) throw error;
      // Reuse the normal Agent A workflow for a sentence explicitly rejected by the backend.
      // Only a new successful commit can authorize delivery of the remaining model-authored text.
      const proposal = salvageFactClaimsV1({ proposal: input.agent_turn_v2.proposal, context: textOnlyContext(base),
        backend_sentences: sentences, backend_subjects: error.subjects });
      if (!proposal || testEffect(proposal)) throw error;
      return commit({ ...input, agent_turn_v2: { ...input.agent_turn_v2, proposal } });
    }
  };
  let receipt;
  try {
    receipt = await checkedCommit(payload);
  } catch (err) {
    if (!(err instanceof DecisionPolicyError) || !payload.agent_turn_v2
      || err.reason !== 'AGENT_TURN_V2_REJECTED:COMMERCIAL_TRUTH_VIOLATION') throw err;
    // The first proposal was rolled back by the truth guard. Give the author the
    // real rejection while we still own the same claim. Never send the draft.
    const subjects = [...new Set(err.subjects.filter(s => /^[a-z0-9_:.\-]{1,160}$/iu.test(s)))];
    const rejection: TurnRejectionV1 = { schema_version: 1, attempt: 1, rejection_id: randomUUID(),
      rejections: (subjects.length ? subjects : ['backend_commercial_fact']).map(subject => ({ code: 'FACT_VALUE_MISMATCH', subject })),
      authorized_alternatives: { actions: ['none'], fact_ids: [], missing_information: [] } };
    let repaired: typeof payload;
    try {
      repaired = await commercialInput(turn, apiKey, rejection);
    } catch (repairError) {
      await scheduleRejectedTurnRecovery({ batchId, claimToken: turn.batch.claim_token,
        workspaceSlug: loadBusinessWorkspaceConfig().workspaceSlug, reasonCode: 'META_TEST_TEXT_REPAIR_FAILED' });
      throw repairError;
    }
    // Never reinterpret an ambiguous DB commit or transport error as a veto.
    try { receipt = await checkedCommit(repaired); }
    catch (again) {
      if (again instanceof DecisionPolicyError) await scheduleRejectedTurnRecovery({ batchId,
        claimToken: turn.batch.claim_token, workspaceSlug: loadBusinessWorkspaceConfig().workspaceSlug,
        reasonCode: 'META_TEST_TEXT_REPAIR_REJECTED' });
      throw again;
    }
  }
  if (receipt.status === 'rejected' || receipt.call_request || receipt.commercial_followups.length
    || receipt.outbounds.some(part => part.document)) throw new Error('META_TEST_COMMIT_NOT_TEXT_ONLY');
  const committed = await readReceipt(scope, traceId);
  if (!committed) throw new Error('META_TEST_COMMIT_RECEIPT_MISSING');
  return committed;
}
