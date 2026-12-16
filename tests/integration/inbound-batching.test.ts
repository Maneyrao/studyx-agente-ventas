import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openIndependentLocalTestDatabases, openLocalTestDatabase } from '../helpers/db';
import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import { PostgresOrchestrationStore } from '@/features/orchestration/adapters/postgres-orchestration-store';
import { sql } from '@/lib/db/orchestrator';
import { commitClaimedDecision } from '@/features/orchestration/application/commit-claimed-decision';

/**
 * Durable batching invariants (Fase 2).
 *
 * The whole point is that a customer typing three messages in a row gets one
 * answer. That requires (a) messages inside the window to share one batch,
 * (b) exactly one workflow to own that batch no matter how many race for it,
 * and (c) a batch never to span two contacts or two conversations.
 */

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
const store = new PostgresOrchestrationStore();

afterAll(async () => {
  await db?.end();
  await sql.end();
});

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  const identity = randomUUID();
  return {
    schema_version: 1,
    source: 'botpress',
    channel: 'emulator',
    integration_id: 'vitest-batching',
    external_message_id: `message-${identity}`,
    external_conversation_id: `conversation-${identity}`,
    external_user_id: `user-${identity}`,
    phone_e164: `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
    trace_id: randomUUID(),
    message: {
      type: 'text',
      text: 'Hola, quiero información',
      occurred_at: new Date().toISOString(),
      reply_to_external_message_id: null,
    },
    ...overrides,
  };
}

/** A second message from the same customer on the same provider conversation. */
function followUp(first: InboundEnvelope, text: string): InboundEnvelope {
  return {
    ...first,
    external_message_id: `message-${randomUUID()}`,
    trace_id: randomUUID(),
    message: { ...first.message, text, occurred_at: new Date().toISOString() },
  };
}

async function forceDue(batchId: string): Promise<void> {
  await db!`UPDATE inbound_batches SET due_at = now() - interval '1 second' WHERE id = ${batchId}::uuid`;
}

run('durable inbound batching', () => {
  it('collapses messages inside the window into one batch in stable order', async () => {
    const first = envelope();
    const a = await processInboundMessage(first);
    const b = await processInboundMessage(followUp(first, 'sobre el curso de ventas'));
    const c = await processInboundMessage(followUp(first, 'y el precio'));

    expect(b.batch.id).toBe(a.batch.id);
    expect(c.batch.id).toBe(a.batch.id);
    expect(a.batch.joined_existing).toBe(false);
    expect(b.batch.joined_existing).toBe(true);
    expect(c.batch.message_count).toBe(3);

    const members = await store.listBatchMessages(a.batch.id);
    expect(members.map((m) => m.content)).toEqual([
      'Hola, quiero información',
      'sobre el curso de ventas',
      'y el precio',
    ]);
    expect(members.map((m) => m.conversation_seq)).toEqual([1, 2, 3]);
  });

  it('slides due_at forward without ever passing the hard deadline', async () => {
    const first = envelope();
    const a = await processInboundMessage(first);
    const b = await processInboundMessage(followUp(first, 'segundo'));

    expect(Date.parse(b.batch.due_at)).toBeGreaterThanOrEqual(Date.parse(a.batch.due_at));
    expect(Date.parse(b.batch.due_at)).toBeLessThanOrEqual(Date.parse(b.batch.hard_deadline_at));
    expect(b.batch.hard_deadline_at).toBe(a.batch.hard_deadline_at);
  });

  it('keeps an expired unclaimed batch immediately claimable with its unanswered messages', async () => {
    const first = envelope();
    const a = await processInboundMessage(first);
    await db!`UPDATE inbound_batches
      SET due_at = now() - interval '5 seconds', hard_deadline_at = now() - interval '3 seconds'
      WHERE id = ${a.batch.id}::uuid`;
    const [before] = await db!`SELECT due_at, hard_deadline_at FROM inbound_batches WHERE id = ${a.batch.id}::uuid`;
    const b = await processInboundMessage(followUp(first, '¿Me vas a llamar?'));
    expect(b.batch.id).toBe(a.batch.id);
    expect(b.batch.joined_existing).toBe(true);
    expect(b.batch.message_count).toBe(2);
    const [after] = await db!`SELECT state, due_at, hard_deadline_at, last_error_code
      FROM inbound_batches WHERE id = ${a.batch.id}::uuid`;
    expect(after).toEqual({ ...before, state: 'waiting', last_error_code: null });
    const owned = await store.claimBatch({ batch_id: a.batch.id, claimed_by: 'recovered-workflow' });
    expect(owned.outcome).toBe('claimed');
    expect((await store.listBatchMessages(a.batch.id)).map(message => message.content))
      .toEqual(['Hola, quiero información', '¿Me vas a llamar?']);
  });

  it('replays the same live owner after an ambiguous claim response without extending or rotating ownership', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);
    const first = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'same-workflow' });
    const replay = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'same-workflow' });
    expect(replay).toEqual(first);
    const competitor = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'another-workflow' });
    expect(competitor.outcome).toBe('absorbed');
    expect(competitor.claim_token).toBeNull();
    const [row] = await db!`SELECT claim_attempt_count FROM inbound_batches WHERE id = ${ingested.batch.id}::uuid`;
    expect(row.claim_attempt_count).toBe(1);
  });

  it('never returns an old owner token after a competitor has stolen its expired lease', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);
    const original = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'original-workflow' });
    await db!`UPDATE inbound_batches SET lease_until = now() - interval '1 second' WHERE id = ${ingested.batch.id}::uuid`;
    const current = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'replacement-workflow' });
    expect(current.outcome).toBe('claimed');
    expect(current.claim_token).not.toBe(original.claim_token);
    const staleReplay = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'original-workflow' });
    expect(staleReplay.outcome).toBe('absorbed');
    expect(staleReplay.claim_token).toBeNull();
    expect((await store.completeBatch({ batch_id: ingested.batch.id, claim_token: original.claim_token! })).outcome)
      .toBe('stale_claim');
  });

  it('gives exactly one of five concurrent claimers the ownership token', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);

    const clients = openIndependentLocalTestDatabases(5);
    try {
      const results = await Promise.all(
        clients.map((client, index) =>
          new PostgresOrchestrationStore(client).claimBatch({
            batch_id: ingested.batch.id,
            claimed_by: `workflow-${index}`,
          })
        )
      );

      const claimed = results.filter((result) => result.outcome === 'claimed');
      const absorbed = results.filter((result) => result.outcome === 'absorbed');

      expect(claimed).toHaveLength(1);
      expect(absorbed).toHaveLength(4);
      expect(claimed[0].claim_token).toEqual(expect.any(String));
      expect(absorbed.every((result) => result.claim_token === null)).toBe(true);

      const tokens = await db!<Array<{ claim_token: string; claim_attempt_count: number }>>`
        SELECT claim_token, claim_attempt_count FROM inbound_batches WHERE id = ${ingested.batch.id}::uuid
      `;
      expect(tokens[0].claim_token).toBe(claimed[0].claim_token);
      expect(tokens[0].claim_attempt_count).toBe(1);
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
  });

  it('suppresses a stale generated reply when a newer inbound arrived before commit', async () => {
    const firstEnvelope = envelope();
    const first = await processInboundMessage(firstEnvelope);
    await forceDue(first.batch.id);
    const firstClaim = await store.claimBatch({
      batch_id: first.batch.id,
      claimed_by: 'slow-model',
    });
    expect(firstClaim.outcome).toBe('claimed');

    const second = await processInboundMessage(followUp(firstEnvelope, 'Y también quiero saber el precio'));
    expect(second.batch.id).not.toBe(first.batch.id);

    const committed = await commitClaimedDecision({
      turn_id: first.turn_id,
      trace_id: firstEnvelope.trace_id,
      decision: {
        schema_version: 2,
        intent: 'commercial',
        kind: 'reply',
        response: 'Esta respuesta quedó vieja.',
        response_type: 'commercial_reply',
        business_action: null,
        memory_candidates: [],
        missing_information: [],
        next_state: 'waiting_user',
        reason_code: 'SLOW_MODEL_RESULT',
        confidence: 1,
      },
      model: { provider: 'botpress', model: 'test', prompt_version: 'test' },
      supports_turn_supersession: true,
      batch_id: first.batch.id,
      claim_token: firstClaim.claim_token,
    }, { store });

    expect(committed.status).toBe('committed');
    expect(committed.outbound).toBeNull();
    expect(committed.outbounds).toEqual([]);
    expect(committed.batch_completion).toBe('completed');
    const proof = await db!<Array<{ reason_code: string; outbounds: number }>>`
      SELECT ad.reason_code,
        (SELECT count(*)::integer FROM messages m
         WHERE m.in_reply_to = ad.turn_id AND m.direction = 'outbound') AS outbounds
      FROM agent_decisions ad WHERE ad.turn_id = ${first.turn_id}::uuid
    `;
    expect(proof).toEqual([{ reason_code: 'SUPERSEDED_BY_NEWER_INBOUND', outbounds: 0 }]);
  });

  it('answers a delayed message that persisted last even though its provider clock is older (hotfix 2026-12-17: arrival order decides)', async () => {
    const latestEnvelope = envelope({ message: { type: 'text', text: 'Prefiero seguir por chat',
      occurred_at: new Date(Date.now() - 20_000).toISOString(), reply_to_external_message_id: null } });
    const latest = await processInboundMessage(latestEnvelope);
    await forceDue(latest.batch.id);
    await store.claimBatch({ batch_id: latest.batch.id, claimed_by: 'latest' });
    const firstEnvelope = { ...latestEnvelope, external_message_id: randomUUID(), trace_id: randomUUID(),
      message: { ...latestEnvelope.message, text: 'Sí, llamame', occurred_at: new Date(Date.now() - 8 * 60_000).toISOString() } };
    const first = await processInboundMessage(firstEnvelope);
    await forceDue(first.batch.id);
    const firstClaim = await store.claimBatch({ batch_id: first.batch.id, claimed_by: 'delayed-old-message' });

    const committed = await commitClaimedDecision({
      turn_id: first.turn_id,
      trace_id: firstEnvelope.trace_id,
      decision: {
        schema_version: 2,
        intent: 'commercial',
        kind: 'reply',
        response: 'Esta respuesta quedó vieja.',
        response_type: 'commercial_reply',
        business_action: null,
        memory_candidates: [],
        missing_information: [],
        next_state: 'waiting_user',
        reason_code: 'SLOW_MODEL_RESULT',
        confidence: 1,
      },
      model: { provider: 'botpress', model: 'test', prompt_version: 'test' },
      supports_turn_supersession: true,
      batch_id: first.batch.id,
      claim_token: firstClaim.claim_token,
    }, { store });

    expect(committed.status).toBe('committed');
    // Rule changed on purpose: the message that ARRIVED last is the newest one, whatever its phone clock says.
    expect(committed.outbound).not.toBeNull();
    expect(committed.batch_completion).toBe('completed');
    const proof = await db!<Array<{ reason_code: string; outbounds: number }>>`
      SELECT ad.reason_code,
        (SELECT count(*)::integer FROM messages m
         WHERE m.in_reply_to = ad.turn_id AND m.direction = 'outbound') AS outbounds
      FROM agent_decisions ad WHERE ad.turn_id = ${first.turn_id}::uuid
    `;
    expect(proof).toEqual([{ reason_code: 'SLOW_MODEL_RESULT', outbounds: 1 }]);
  });

  it('orders recovered history by trusted provider time across batches', async () => {
    const original = envelope({ message: { type: 'text', text: 'Prefiero chat',
      occurred_at: new Date(Date.now() - 20_000).toISOString(), reply_to_external_message_id: null } });
    const latest = await processInboundMessage(original);
    await forceDue(latest.batch.id);
    await store.claimBatch({ batch_id: latest.batch.id, claimed_by: 'newer' });
    const delayed = await processInboundMessage({ ...original, external_message_id: randomUUID(), trace_id: randomUUID(),
      message: { ...original.message, text: 'Llamame', occurred_at: new Date(Date.now() - 8 * 60_000).toISOString() } });
    await forceDue(delayed.batch.id);
    await store.claimBatch({ batch_id: delayed.batch.id, claimed_by: 'older' });
    const current = await processInboundMessage(followUp(original, 'Quiero los planes'));
    const context = await store.loadClaimedBatchContext({ batch_id: current.batch.id, recent_turns_limit: 10 });
    // Owner 2026-11-10: with no agent reply in between, the earlier batches are
    // part of the current intervention, ordered by trusted provider time.
    expect(context?.batch_messages.map(message => message.content)).toEqual(['Llamame', 'Prefiero chat', 'Quiero los planes']);
    expect(context?.facts.recent_turns.map(turn => turn.content)).toEqual([]);
    expect(context?.logical_recent_turns?.map(turn => turn.content)).toEqual([]);
  });

  it('answers waiting with a bounded retry delay before the window is due', async () => {
    const ingested = await processInboundMessage(envelope());

    const claim = await store.claimBatch({
      batch_id: ingested.batch.id,
      claimed_by: 'too-early',
    });

    expect(claim.outcome).toBe('waiting');
    expect(claim.claim_token).toBeNull();
    expect(claim.retry_after_ms).toBeGreaterThan(0);
    expect(claim.retry_after_ms).toBeLessThanOrEqual(5000);
  });

  it('lets a later claimer steal an expired lease instead of stranding the batch', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);

    const first = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'dead-worker' });
    expect(first.outcome).toBe('claimed');

    await db!`
      UPDATE inbound_batches SET lease_until = now() - interval '1 second'
      WHERE id = ${ingested.batch.id}::uuid
    `;

    const second = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'recovery' });
    expect(second.outcome).toBe('claimed');
    expect(second.stolen).toBe(true);
    expect(second.claim_token).not.toBe(first.claim_token);
  });

  it('refuses to complete a batch with a stale claim token', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);
    const claim = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'owner' });

    const stale = await store.completeBatch({
      batch_id: ingested.batch.id,
      claim_token: randomUUID(),
    });
    expect(stale.outcome).toBe('stale_claim');

    const owned = await store.completeBatch({
      batch_id: ingested.batch.id,
      claim_token: claim.claim_token!,
    });
    expect(owned.outcome).toBe('completed');

    // Completing twice with the same proof is idempotent, not an error.
    const replay = await store.completeBatch({
      batch_id: ingested.batch.id,
      claim_token: claim.claim_token!,
    });
    expect(replay.outcome).toBe('duplicate');
  });

  it('reports a completed batch as completed, never as claimable', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);
    const claim = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'owner' });
    await store.completeBatch({ batch_id: ingested.batch.id, claim_token: claim.claim_token! });

    const late = await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'late' });
    expect(late.outcome).toBe('completed');
    expect(late.claim_token).toBeNull();
  });

  it('keeps a replayed inbound in its original batch without recounting it', async () => {
    const first = envelope();
    const a = await processInboundMessage(first);
    const replay = await processInboundMessage({ ...first, trace_id: randomUUID() });

    expect(replay.status).toBe('duplicate');
    expect(replay.batch.id).toBe(a.batch.id);
    expect(replay.batch.message_count).toBe(1);
    expect(replay.batch.conversation_seq).toBe(a.batch.conversation_seq);
  });

  it('rejects a batch membership that crosses the contact boundary', async () => {
    const one = await processInboundMessage(envelope());
    const other = await processInboundMessage(envelope());
    expect(one.conversation_id).not.toBe(other.conversation_id);

    await expect(db!`
      UPDATE messages SET batch_id = ${other.batch.id}::uuid WHERE id = ${one.turn_id}::uuid
    `).rejects.toMatchObject({ code: '23503' });
  });

  it('allows only one waiting batch per conversation', async () => {
    const ingested = await processInboundMessage(envelope());
    const conversation = await db!<Array<{ conversation_id: string; contact_id: string }>>`
      SELECT conversation_id, contact_id FROM inbound_batches WHERE id = ${ingested.batch.id}::uuid
    `;

    await expect(db!`
      INSERT INTO inbound_batches (
        conversation_id, contact_id, due_at, hard_deadline_at, representative_turn_id
      )
      VALUES (
        ${conversation[0].conversation_id}::uuid,
        ${conversation[0].contact_id}::uuid,
        now() + interval '2 seconds',
        now() + interval '4 seconds',
        ${ingested.turn_id}::uuid
      )
    `).rejects.toMatchObject({ code: '23505' });
  });

  it('surfaces an expired lease to the reconciler and abandons an exhausted one', async () => {
    const ingested = await processInboundMessage(envelope());
    await forceDue(ingested.batch.id);
    await store.claimBatch({ batch_id: ingested.batch.id, claimed_by: 'owner' });
    await db!`
      UPDATE inbound_batches SET lease_until = now() - interval '1 second'
      WHERE id = ${ingested.batch.id}::uuid
    `;

    // This suite is intentionally rerunnable against an approved disposable
    // cluster. A prior interrupted run may leave more than 50 stale fixtures,
    // so the assertion must not depend on global table order.
    const reclaimable = await store.expireStaleClaims({ max_claim_attempts: 3, limit: 10_000 });
    const mine = reclaimable.find((row) => row.batch_id === ingested.batch.id);
    expect(mine?.action).toBe('reclaimable');

    await db!`
      UPDATE inbound_batches
      SET claim_attempt_count = 3, lease_until = now() - interval '1 second'
      WHERE id = ${ingested.batch.id}::uuid
    `;

    const exhausted = await store.expireStaleClaims({ max_claim_attempts: 3, limit: 10_000 });
    expect(exhausted.find((row) => row.batch_id === ingested.batch.id)?.action).toBe('abandoned');

    const final = await db!<Array<{ state: string; last_error_code: string | null }>>`
      SELECT state, last_error_code FROM inbound_batches WHERE id = ${ingested.batch.id}::uuid
    `;
    expect(final[0].state).toBe('abandoned');
    expect(final[0].last_error_code).toBe('CLAIM_LEASE_EXHAUSTED');
  });
});
