import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { PostgresCallStore } from '@/features/calls/adapters/postgres-call-store';
import { openIndependentLocalTestDatabases, openLocalTestDatabase } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => db?.end());

async function fixture(input: { declaredPhone?: string; destinationPhone?: string } = {}) {
  const callId = randomUUID();
  const phone = `+999${Math.floor(10_000_000 + Math.random() * 89_999_999).toString().padStart(10, '0')}`;
  const contacts = await db!<Array<{ id: string }>>`
    INSERT INTO contacts (phone, declared_phone, channel_origin)
    VALUES (${phone}, ${input.declaredPhone ?? null}, 'whatsapp')
    RETURNING id
  `;
  const conversations = await db!<Array<{ id: string }>>`INSERT INTO conversations (contact_id, channel) VALUES (${contacts[0].id}::uuid, 'whatsapp') RETURNING id`;
  const messages = await db!<Array<{ id: string }>>`INSERT INTO messages (conversation_id, contact_id, direction, content) VALUES (${conversations[0].id}::uuid, ${contacts[0].id}::uuid, 'inbound', 'Llamame') RETURNING id`;
  const context = { call_id: callId, nombre_lead: '', curso_interes: 'Python', pais: '', email_lead: '', resumen_whatsapp: 'Llamada preautorizada.', prompt_version: 'agent-b-v1' };
  await db!`
    INSERT INTO call_sessions (
      id, source_turn_id, contact_id, conversation_id, provider, request_idempotency_key,
      status, destination_phone_e164, consent_source_message_id, context_snapshot, context_hash, prompt_version
    ) VALUES (
      ${callId}::uuid, ${messages[0].id}::uuid, ${contacts[0].id}::uuid, ${conversations[0].id}::uuid,
      'telegram_sandbox', ${`voice-call:${callId}`}, 'requested', ${input.destinationPhone ?? null},
      ${messages[0].id}::uuid,
      ${db!.json(context)}, decode(${hashCallContext(context)}, 'hex'), 'agent-b-v1'
    )
  `;
  return { callId };
}

run('PostgresCallStore', () => {
  it('dispatches to the declared callable phone instead of the synthetic channel identity', async () => {
    const declaredPhone = '+5491112345678';
    const { callId } = await fixture({ declaredPhone });

    const claim = await new PostgresCallStore(db!).claimDispatch(callId, 'worker-declared-phone');

    expect(claim.outcome).toBe('claimed');
    if (claim.outcome !== 'claimed') throw new Error('EXPECTED_CLAIMED_CALL');
    expect(claim.call.phoneE164).toBe(declaredPhone);
  });

  it('dispatches to the frozen one-call destination even if the contact has another phone', async () => {
    const destinationPhone = '+5491125334541';
    const { callId } = await fixture({
      declaredPhone: '+5491125331554',
      destinationPhone,
    });

    const claim = await new PostgresCallStore(db!).claimDispatch(callId, 'worker-frozen-destination');

    expect(claim.outcome).toBe('claimed');
    if (claim.outcome !== 'claimed') throw new Error('EXPECTED_CLAIMED_CALL');
    expect(claim.call.phoneE164).toBe(destinationPhone);
  });

  it('fences concurrent dispatch claims and returns the accepted replay', async () => {
    const { callId } = await fixture();
    const clients = openIndependentLocalTestDatabases(2);
    try {
      const [first, second] = await Promise.all([
        new PostgresCallStore(clients[0]).claimDispatch(callId, 'worker-1'),
        new PostgresCallStore(clients[1]).claimDispatch(callId, 'worker-2'),
      ]);
      expect([first.outcome, second.outcome].sort()).toEqual(['busy', 'claimed']);
      const owner = first.outcome === 'claimed' ? new PostgresCallStore(clients[0]) : new PostgresCallStore(clients[1]);
      const providerCallId = `telegram:test:${randomUUID()}`;
      await owner.attachProviderCall(callId, providerCallId, '2026-08-16T12:00:00.000Z');
      await expect(new PostgresCallStore(clients[0]).claimDispatch(callId, 'worker-3'))
        .resolves.toEqual({ outcome: 'provider_accepted', providerCallId });
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
  });

  it('deduplicates an identical event and rejects a changed replay', async () => {
    const { callId } = await fixture();
    const store = new PostgresCallStore(db!);
    const event = {
      schema_version: 1 as const, event_id: `started:${randomUUID()}`, call_id: callId,
      event_type: 'started' as const, sequence: 1, occurred_at: '2026-08-16T12:00:00.000Z',
      provider: 'telegram_sandbox' as const,
      payload: { event_type: 'started' as const, started_at: '2026-08-16T12:00:00.000Z' },
    };
    await expect(store.appendEvent(event)).resolves.toBe('recorded');
    await expect(store.appendEvent(event)).resolves.toBe('duplicate');
    await expect(store.appendEvent({ ...event, sequence: 2 })).rejects.toThrow('CALL_EVENT_REPLAY_CONFLICT');
  });

  it('leaves a durable follow-up retry marker when a call reaches a terminal status (C-21)', async () => {
    const { callId } = await fixture();
    const store = new PostgresCallStore(db!);
    const base = { schema_version: 1 as const, call_id: callId, provider: 'telegram_sandbox' as const };
    await store.appendEvent({ ...base, event_id: `started:${randomUUID()}`, event_type: 'started', sequence: 1,
      occurred_at: '2026-08-16T12:00:00.000Z', payload: { event_type: 'started', started_at: '2026-08-16T12:00:00.000Z' } });
    const [before] = await db!`SELECT post_call_followup_next_at AS next_at FROM call_sessions WHERE id = ${callId}::uuid`;
    expect(before.next_at).toBeNull();
    await store.appendEvent({ ...base, event_id: `ended:${randomUUID()}`, event_type: 'ended', sequence: 2,
      occurred_at: '2026-08-16T12:01:00.000Z',
      payload: { event_type: 'ended', ended_at: '2026-08-16T12:01:00.000Z', duration_seconds: 60, disconnection_reason: 'agent_hangup' } });
    const [after] = await db!`SELECT status, post_call_followup_next_at > now() + interval '2 minutes' AS later,
      post_call_followup_next_at < now() + interval '4 minutes' AS soon FROM call_sessions WHERE id = ${callId}::uuid`;
    expect(after).toMatchObject({ status: 'completed', later: true, soon: true });
  });

  it('without provider lookup, any call_event blocks the expiry and silence closes it with its own code (C-14)', async () => {
    const { callId } = await fixture();
    const store = new PostgresCallStore(db!);
    await db!.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE call_sessions SET status = 'dispatch_ambiguous', error_code = 'AMBIGUOUS',
        updated_at = now() - interval '20 minutes' WHERE id = ${callId}::uuid`;
    });
    await store.appendEvent({ schema_version: 1, call_id: callId, provider: 'telegram_sandbox', event_id: `ev:${randomUUID()}`,
      event_type: 'started', sequence: 1, occurred_at: '2026-08-16T12:00:00.000Z',
      payload: { event_type: 'started', started_at: '2026-08-16T12:00:00.000Z' } });
    await db!.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE call_sessions SET status = 'dispatch_ambiguous', provider_call_id = NULL, completed_at = NULL,
        updated_at = now() - interval '20 minutes' WHERE id = ${callId}::uuid`;
    });
    await expect(store.expireAmbiguousDispatch(callId, 15, { requireNoEvents: true })).resolves.toBe(false);
    const quiet = (await fixture()).callId;
    await db!.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE call_sessions SET status = 'dispatch_ambiguous', error_code = 'AMBIGUOUS',
        updated_at = now() - interval '20 minutes' WHERE id = ${quiet}::uuid`;
    });
    await expect(store.expireAmbiguousDispatch(quiet, 15, { requireNoEvents: true })).resolves.toBe(true);
    const [row] = await db!`SELECT status, error_code FROM call_sessions WHERE id = ${quiet}::uuid`;
    expect(row).toEqual({ status: 'failed', error_code: 'AMBIGUOUS_NO_EVENTS_EXPIRED' });
  });

  it('expires a dispatch_ambiguous call with no provider id after N minutes and frees the chat (C-14)', async () => {
    const { callId } = await fixture();
    const store = new PostgresCallStore(db!);
    const ageAmbiguous = async (minutes: number) => db!.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`; // bypass the updated_at trigger to age the row
      await tx`UPDATE call_sessions SET status = 'dispatch_ambiguous', error_code = 'AMBIGUOUS',
        updated_at = now() - make_interval(mins => ${minutes}) WHERE id = ${callId}::uuid`;
    });
    await ageAmbiguous(5);
    await expect(store.expireAmbiguousDispatch(callId, 15)).resolves.toBe(false);
    await ageAmbiguous(16);
    await expect(store.expireAmbiguousDispatch(callId, 15)).resolves.toBe(true);
    const [row] = await db!`SELECT status, error_code, completed_at IS NOT NULL AS done FROM call_sessions WHERE id = ${callId}::uuid`;
    expect(row).toEqual({ status: 'failed', error_code: 'XENDRA_AMBIGUOUS_EXPIRED', done: true });
    // The next dispatch attempt resolves to terminal `failed`, so the chat job stops waiting.
    await expect(store.claimDispatch(callId, 'after-expiry')).resolves.toMatchObject({ outcome: 'failed' });
    // A late provider event is recorded but never reopens the call.
    await store.appendEvent({ schema_version: 1, call_id: callId, provider: 'telegram_sandbox', event_id: `late:${randomUUID()}`,
      event_type: 'started', sequence: 1, occurred_at: '2026-08-16T12:00:00.000Z',
      payload: { event_type: 'started', started_at: '2026-08-16T12:00:00.000Z' } });
    const [after] = await db!`SELECT status FROM call_sessions WHERE id = ${callId}::uuid`;
    expect(after.status).toBe('failed');
  });
});
