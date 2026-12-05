import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { POST as claimBatch } from '@/app/api/agent/batches/[batch_id]/claim/route';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { assertPreviewBatchScope } from '@/features/messaging/adapters/postgres-whatsapp-preview';
import { requireLocalWhatsAppPreviewDatabase } from '@/features/messaging/domain/whatsapp-preview-input';
import { jsonbParam } from '@/lib/db/json';
import { sql } from '@/lib/db/orchestrator';
import { ingestCapturedWhatsAppPreview } from '@/lib/services/ingestion.service';
import { buildAgentAContextV1 } from '../../botpress-agent/src/lib/conversation/agent-a-context';
import { generateDeepSeekAgentATurnProposalV1, validateAgentATurnProposalV1 } from '../../botpress-agent/src/lib/conversation/agent-a-brain';
import { authorizedFactIds } from '../../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless';
import { AGENT_A_BRAIN_PROMPT_VERSION } from '../../botpress-agent/src/prompts/agent-a-brain-v1';
import { STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION } from '../../botpress-agent/src/prompts/studyx-agent-a-canonical.generated';
import { ClaimResponseSchema } from '../../botpress-agent/src/schemas/contracts';

type Draft = {
  outcome: 'draft' | 'suppressed' | 'rejected' | 'superseded';
  messages: string[];
  call_offer?: string | null;
  action_proposed?: string;
  model?: string;
  brain?: string;
  prompt?: string;
  rejection_codes?: string[];
  policy_reason?: string | null;
};

export async function runCapturedWhatsAppPreview(captureId: string, apiKey: string, signal = new AbortController().signal) {
  requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
  if (process.env.AGENT_A_BRAIN_V1_SHADOW !== 'true' || process.env.AGENT_A_BRAIN_V1_ENABLED?.trim().toLowerCase() === 'true') {
    throw new Error('WHATSAPP_PREVIEW_REQUIRES_SHADOW_MODE');
  }
  const linked = await ingestCapturedWhatsAppPreview(captureId);
  const [existing] = await sql<Array<{ body: Draft }>>`
    SELECT body FROM studyx_private.whatsapp_preview_drafts WHERE batch_id = ${linked.batchId}::uuid
  `;
  if (existing) return { ...linked, ...existing.body, replayed: true } as const;

  // Reuse the backend's configured claim in process, without opening an HTTP
  // connection or taking a second version of context/catalog/payment policy.
  const response = await claimBatch(new NextRequest(`http://127.0.0.1/api/agent/batches/${linked.batchId}/claim`, {
    method: 'POST', body: JSON.stringify({ claimed_by: `whatsapp-preview:${randomUUID()}`, trace_id: captureId }),
  }), { params: Promise.resolve({ batch_id: linked.batchId }) });
  const claimed = ClaimResponseSchema.safeParse(await response.json());
  if (!claimed.success) throw new Error(`WHATSAPP_PREVIEW_CLAIM_HTTP_${response.status}`);
  const turn = claimed.data;
  if (turn.outcome !== 'claimed') return { ...linked, outcome: turn.outcome, retryAfterMs: turn.retry_after_ms } as const;
  if (turn.batch.conversation_id !== linked.conversationId) throw new Error('WHATSAPP_PREVIEW_CLAIM_SCOPE_MISMATCH');
  await assertPreviewBatchScope(sql, linked.batchId);

  let draft: Draft = { outcome: 'suppressed', messages: [], policy_reason: turn.policy.reason };
  if (turn.policy.may_respond && turn.policy.allowed_response_types.includes('commercial_reply')) {
    if (!apiKey.trim()) throw new Error('WHATSAPP_PREVIEW_DEEPSEEK_KEY_REQUIRED');
    const context = buildAgentAContextV1(turn, 'Emma');
    if (!context) throw new Error('WHATSAPP_PREVIEW_CONTEXT_UNAVAILABLE');
    const generated = await generateDeepSeekAgentATurnProposalV1({ context, apiKey, signal });
    const rejection = validateAgentATurnProposalV1({ proposal: generated.proposal, context,
      planned_fact_ids: authorizedFactIds(context), rejection_id: randomUUID() });
    draft = { outcome: rejection ? 'rejected' : 'draft',
      messages: rejection ? [] : generated.proposal.response.messages,
      call_offer: rejection ? null : generated.proposal.response.call_offer,
      action_proposed: generated.proposal.proposed_action.type, model: generated.model,
      brain: AGENT_A_BRAIN_PROMPT_VERSION, prompt: STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION,
      ...(rejection ? { rejection_codes: rejection.rejections.map(item => item.code) } : {}),
    };
  }

  const saved = await sql.begin(async tx => {
    // Serialize with canonical ingestion's conversation lock before deciding
    // whether an already generated preview is still the latest turn.
    await tx`SELECT id FROM public.conversations WHERE id = ${linked.conversationId}::uuid FOR UPDATE`;
    const [freshness] = await tx<Array<{ newer: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM public.messages m WHERE m.conversation_id = ${linked.conversationId}::uuid
        AND m.direction = 'inbound' AND m.conversation_seq > COALESCE((SELECT max(part.conversation_seq)
          FROM public.messages part WHERE part.batch_id = ${linked.batchId}::uuid), 0)) AS newer
    `;
    const body: Draft = freshness.newer ? { outcome: 'superseded', messages: [] } : draft;
    const completion = await new PostgresOrchestrationStore(tx).completeBatch({ batch_id: linked.batchId,
      claim_token: turn.batch.claim_token, last_error_code: `WHATSAPP_LOCAL_PREVIEW_${body.outcome.toUpperCase()}` });
    if (completion.outcome !== 'completed') throw new Error('WHATSAPP_PREVIEW_CLAIM_LOST');
    await tx`INSERT INTO studyx_private.whatsapp_preview_drafts (batch_id, body)
      VALUES (${linked.batchId}::uuid, ${jsonbParam(tx, body)})`;
    return body;
  });
  return { ...linked, ...saved, replayed: false } as const;
}
