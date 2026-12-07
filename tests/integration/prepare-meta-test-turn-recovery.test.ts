import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { commitAgentDecision } from '@/lib/services/decision.service';
import { ingestMetaTestCapture } from '@/lib/services/ingestion.service';
import { authorizeDeliveryContinuation } from '@/lib/services/delivery-continuation.service';
import { prepareMetaTestTurn } from '../../scripts/lib/prepare-meta-test-turn';
import { openLocalTestDatabase } from '../helpers/db';

describe.skipIf(!process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview'))('Meta receipt recovery in the local test database', () => {
  afterAll(async () => { vi.unstubAllEnvs(); await sql.end(); });
  it('restores exactly what was committed if the worker exits before saving its parts, even if a physical attempt already started', async () => {
    const db = openLocalTestDatabase();
    try {
      const slug = `meta-recovery-${randomUUID()}`, account = { businessAccountId: '83901', phoneNumberId: '83902' };
      const from = `1531${randomInt(1e8, 1e9)}`, msg = `wamid.${randomUUID()}`;
      vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', '+' + from);
      vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
      vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', account.businessAccountId);
      vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', account.phoneNumberId);
      await db`INSERT INTO workspaces (slug,display_name,environment) VALUES (${slug},'Test','sandbox')`;
      await captureWhatsAppWebhookBatch(slug, account, [{ kind: 'message', status: '', message_id: msg,
        occurred_at: new Date().toISOString(), payload: { message: { id: msg, type: 'text', from, text: { body: 'Hola!' } } } }], db);
      const [cap] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${msg}`;
      const { turnId, batchId } = await ingestMetaTestCapture(cap.id);
      const content = 'Qué te interesa estudiar?';
      const receipt = await commitAgentDecision({ turn_id: turnId, trace_id: batchId, supports_send_fencing: true,
        supports_multi_outbound: true, supports_turn_supersession: true,
        // Match the actual restricted pilot: a persisted conversation-only proposal, no effects.
        agent_turn_v2: { schema_version: 2, conversation_only: true, proposal: {
          schema_version: 1,
          move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
          response: { messages: [content], call_offer: null }, proposed_action: { type: 'none' },
          course_mentions: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
        } },
        decision: { schema_version: 3, intent: 'commercial', kind: 'reply', response: content,
          response_type: 'commercial_reply', business_action: null, memory_candidates: [], missing_information: [],
          next_state: 'waiting_user', reason_code: 'INFORMATION', confidence: 1, retrieval_used: null },
        model: { provider: 'deepseek-direct', model: 'fixture', prompt_version: 'fixture' } });
      const first = receipt.outbounds[0]!;
      const want = { kind: 'outbound', parts: [{ id: first.id, text: content, attempt: first.delivery_attempt }] };
      // The batch was never closed, there is no model credential, and nothing is sent.
      expect(await prepareMetaTestTurn(batchId, batchId, '')).toEqual(want);
      const fence = { outbound_id: first.id, delivery_attempt: first.delivery_attempt, trace_id: batchId, workspaceSlug: slug };
      expect((await authorizeDeliveryContinuation(fence)).outcome).toBe('authorized');
      expect(await prepareMetaTestTurn(batchId, batchId, '')).toEqual(want);
      expect(await authorizeDeliveryContinuation(fence)).toMatchObject({ outcome: 'not_owner', reason: 'SEND_ALREADY_STARTED' });
      await expect(prepareMetaTestTurn(batchId, randomUUID(), '')).rejects.toThrow('DECISION_SCOPE_MISMATCH');
      vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', '+15191111111');
      await expect(prepareMetaTestTurn(batchId, batchId, '')).rejects.toThrow('BATCH_SCOPE_MISMATCH');
      vi.stubEnv('STUDYX_META_TEST_RECIPIENTS', '+' + from);
      vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '83903');
      await expect(prepareMetaTestTurn(batchId, batchId, '')).rejects.toThrow('BATCH_SCOPE_MISMATCH');
    } finally { await db.end(); }
  });
});
