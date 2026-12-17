import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import {
  CONFIG_ERROR,
  reviveConfigDeadLetterMemoryEmbeddings,
  revertRevivedMemoryEmbeddings,
} from '@/lib/services/selected-memory-embedding-recovery.service';
import { runSelectedMemoryEmbeddingWorker } from '@/lib/services/selected-memory-embedding-worker.service';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => db?.end());

async function workspaceId(): Promise<string> {
  const [row] = await db!<Array<{ id: string }>>`SELECT id FROM workspaces WHERE slug = 'studyx'`;
  return row.id;
}

async function memory(workspace: string | null, state: string, error: string | null, attempts = 1) {
  const phone = `+54915${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const [contact] = await db!<Array<{ id: string }>>`
    INSERT INTO contacts (phone, channel_origin) VALUES (${phone}, 'whatsapp') RETURNING id`;
  if (workspace) await db!`INSERT INTO workspace_contacts (workspace_id, contact_id) VALUES (${workspace}::uuid, ${contact.id}::uuid)`;
  const [conversation] = await db!<Array<{ id: string }>>`
    INSERT INTO conversations (contact_id, channel) VALUES (${contact.id}::uuid, 'whatsapp') RETURNING id`;
  const [message] = await db!<Array<{ id: string }>>`
    INSERT INTO messages (conversation_id, contact_id, direction, content)
    VALUES (${conversation.id}::uuid, ${contact.id}::uuid, 'inbound', 'quiero vender por instagram') RETURNING id`;
  const [row] = await db!<Array<{ id: string }>>`
    INSERT INTO selected_memories (contact_id, conversation_id, source_message_id, status, memory_type, memory_key,
      value_normalized, source_quote, confidence, dedupe_hash, embedding_state, embedding_attempts, embedding_last_error)
    VALUES (${contact.id}::uuid, ${conversation.id}::uuid, ${message.id}::uuid, 'active', 'study_goal',
      ${`goal_${randomUUID().replaceAll('-', '')}`}, 'vender por instagram', 'quiero vender por instagram', 1,
      ${randomUUID().replaceAll('-', '').padEnd(64, '0')}, ${state}, ${attempts}, ${error}) RETURNING id`;
  return { contactId: contact.id, memoryId: row.id };
}

const state = async (id: string) => (await db!<Array<{ embedding_state: string; embedding_attempts: number;
  embedding_last_error: string | null }>>`
  SELECT embedding_state, embedding_attempts, embedding_last_error FROM selected_memories WHERE id = ${id}::uuid`)[0];

run('dead_letter recovery of configuration-failed selected memories', () => {
  it('simulates by default, revives only the key-missing row of the scoped contact, is idempotent and reversible', async () => {
    const workspace = await workspaceId();
    const target = await memory(workspace, 'dead_letter', `EmbeddingProviderError: ${CONFIG_ERROR}`);
    const otherError = await memory(workspace, 'dead_letter', 'MAX_ATTEMPTS_EXHAUSTED', 3);
    const otherContact = await memory(workspace, 'dead_letter', `EmbeddingProviderError: ${CONFIG_ERROR}`);
    const noMembership = await memory(null, 'dead_letter', `EmbeddingProviderError: ${CONFIG_ERROR}`);
    const scope = { workspaceId: workspace, contactId: target.contactId };

    expect(await reviveConfigDeadLetterMemoryEmbeddings(db!, scope))
      .toEqual({ mode: 'dry_run', memory_ids: [target.memoryId] });
    expect((await state(target.memoryId)).embedding_state).toBe('dead_letter');

    expect((await reviveConfigDeadLetterMemoryEmbeddings(db!, { ...scope, contactId: noMembership.contactId })).memory_ids).toEqual([]);
    expect((await reviveConfigDeadLetterMemoryEmbeddings(db!, { ...scope, contactId: otherError.contactId, dryRun: false })).memory_ids).toEqual([]);

    expect(await reviveConfigDeadLetterMemoryEmbeddings(db!, { ...scope, dryRun: false }))
      .toEqual({ mode: 'applied', memory_ids: [target.memoryId] });
    expect(await state(target.memoryId)).toMatchObject({ embedding_state: 'failed_retryable', embedding_attempts: 0 });
    expect((await reviveConfigDeadLetterMemoryEmbeddings(db!, { ...scope, dryRun: false })).memory_ids).toEqual([]);
    for (const untouched of [otherError, otherContact, noMembership]) {
      expect((await state(untouched.memoryId)).embedding_state).toBe('dead_letter');
    }

    expect((await revertRevivedMemoryEmbeddings(db!, scope)).memory_ids).toEqual([target.memoryId]);
    expect((await revertRevivedMemoryEmbeddings(db!, { ...scope, dryRun: false })).memory_ids).toEqual([target.memoryId]);
    expect(await state(target.memoryId)).toEqual({ embedding_state: 'dead_letter', embedding_attempts: 1,
      embedding_last_error: `EmbeddingProviderError: ${CONFIG_ERROR}` });
    expect((await revertRevivedMemoryEmbeddings(db!, { ...scope, dryRun: false })).memory_ids).toEqual([]);
  });

  it('lets the existing worker embed a revived row once the key exists, and revert no longer touches it', async () => {
    const workspace = await workspaceId();
    const target = await memory(workspace, 'dead_letter', `EmbeddingProviderError: ${CONFIG_ERROR}`);
    const scope = { workspaceId: workspace, contactId: target.contactId, dryRun: false };
    await reviveConfigDeadLetterMemoryEmbeddings(db!, scope);
    const vector = Array.from({ length: 768 }, (_, index) => index === 0 ? 1 : 0);
    for (let guard = 0; guard < 20 && (await state(target.memoryId)).embedding_state !== 'ready'; guard += 1) {
      await runSelectedMemoryEmbeddingWorker({ worker_id: `recovery-test:${randomUUID()}`, limit: 2, deadline_ms: 5_000 },
        { embed: async () => vector });
    }
    expect((await state(target.memoryId)).embedding_state).toBe('ready');
    expect((await revertRevivedMemoryEmbeddings(db!, scope)).memory_ids).toEqual([]);
  });
});
