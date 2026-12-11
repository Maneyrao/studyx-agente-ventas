import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from '@/lib/db/orchestrator';
import { runPostCallFollowup } from '@/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import type { SendOutboundMessageInput, SendOutboundMessageResult } from '@/features/messaging/application/send-outbound-message';
import { seedTerminalCall } from '../helpers/post-call-http-seed';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const store = new PostgresPostCallFollowupStore(sql);
afterAll(async () => { await sql.end(); });

async function activity(fixture: Awaited<ReturnType<typeof seedTerminalCall>>, change: 'inbound' | 'new_call' | 'dnc' | 'opt_out') {
  if (change === 'dnc') {
    await sql`UPDATE call_sessions SET result='no_contactar' WHERE id=${fixture.callId}::uuid`;
    return;
  }
  if (change === 'opt_out') {
    await sql`SELECT * FROM record_contact_permission_event(${'fixture-opt-out:' + randomUUID()},
      ${fixture.contactId}::uuid,'whatsapp','revoked','test_setup',NULL,'{}'::jsonb,now())`;
    return;
  }
  const [message] = await sql`INSERT INTO messages(conversation_id,contact_id,direction,content)
    VALUES(${fixture.conversationId}::uuid,${fixture.contactId}::uuid,'inbound','Consulta nueva.') RETURNING id`;
  if (change === 'new_call') {
    await sql`UPDATE messages SET created_at = now()-interval '20 minutes' WHERE id=${message.id}::uuid`;
    await sql`INSERT INTO call_sessions(source_turn_id,contact_id,conversation_id,provider,request_idempotency_key,status,
      consent_source_message_id,workspace_id,context_snapshot,context_hash,prompt_version,requested_at)
      SELECT ${message.id}::uuid,contact_id,conversation_id,provider,${'new-call:' + randomUUID()},'requested',
        ${message.id}::uuid,workspace_id,context_snapshot,context_hash,prompt_version,now()
      FROM call_sessions WHERE id=${fixture.callId}::uuid`;
  }
}

run('post-call concurrent state in real PostgreSQL', () => {
  it.each(['inbound', 'new_call'] as const)('excludes normal calls after %s, including a list snapshot already returned', async change => {
    const fixture = await seedTerminalCall({ status: 'failed' });
    expect(await store.listPendingFollowups({ call_id: fixture.callId, limit: 1, grace_seconds: 0 })).toHaveLength(1);
    await activity(fixture, change);
    expect(await store.listPendingFollowups({ call_id: fixture.callId, limit: 1, grace_seconds: 0 })).toHaveLength(0);
    expect(await store.revalidateFollowup({ call_id: fixture.callId, trace_id: randomUUID() })).toMatchObject({ conversation_resumed: true });
    expect(await store.explainFollowupExclusion(fixture.callId, 0)).toBe(change === 'inbound' ? 'NEW_INBOUND' : 'NEW_CALL');
  });

  it.each([
    ['inbound', 'composition'], ['inbound', 'physical'], ['new_call', 'composition'], ['new_call', 'physical'],
    ['dnc', 'composition'], ['dnc', 'physical'], ['opt_out', 'composition'], ['opt_out', 'physical'],
  ] as const)('prevents a physical message after %s at %s', async (change, phase) => {
    const fixture = await seedTerminalCall({ status: 'failed' });
    let physical = 0;
    const result = await runPostCallFollowup({ call_id: fixture.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store, composeFollowup: async () => {
        if (phase === 'composition') await activity(fixture, change);
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: async input => {
        await activity(fixture, change);
        if (!await input.beforeSend?.()) return { outcome: 'rejected_by_policy', channel: 'whatsapp', deliveryId: null, providerMessageId: null, reason: 'OUTBOUND_SUPERSEDED' };
        physical++;
        throw new Error('UNEXPECTED_PHYSICAL_SEND');
      },
    });
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: change === 'dnc' ? 'DO_NOT_CONTACT'
      : change === 'opt_out' ? 'CONTACT_BLOCKED' : 'CONVERSATION_ALREADY_RESUMED' }));
    expect(physical).toBe(0);
  });

  it.each(['composition', 'physical'] as const)('omits newly stale paid copy at %s and on a later sweep with the same identity', async phase => {
    const fixture = await seedTerminalCall({ status: 'completed', result: 'link_enviado_sin_pago' });
    const [offering] = await sql`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency)
      VALUES(${fixture.workspaceId}::uuid,${'course-' + fixture.callId},'Synthetic Course','course','active','Fixture','fixed',360,'USD') RETURNING id`;
    let changed = false;
    const pay = async () => {
      if (changed) return;
      changed = true;
      await sql`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,paid_at)
        VALUES(${fixture.workspaceId}::uuid,${fixture.contactId}::uuid,${offering.id}::uuid,360,'USD','paid','fake','test','payment',${'fixture:' + fixture.callId},now())`;
    };
    let physical = 0;
    const send = async (input: SendOutboundMessageInput): Promise<SendOutboundMessageResult> => {
      if (phase === 'physical') await pay();
      if (!await input.beforeSend?.()) return { outcome: 'rejected_by_policy', channel: 'whatsapp', deliveryId: null, providerMessageId: null, reason: 'OUTBOUND_SUPERSEDED' };
      physical++;
      return { outcome: 'sent', channel: 'whatsapp', deliveryId: null, providerMessageId: 'synthetic', reason: null };
    };
    const sweep = () => runPostCallFollowup({ call_id: fixture.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store, composeFollowup: async () => {
        if (phase === 'composition') await pay();
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: send,
    });
    expect((await sweep()).findings).toContainEqual(expect.objectContaining({ reason: 'PAYMENT_STATE_CHANGED' }));
    expect((await sweep()).findings).toEqual([]);
    expect(await store.explainFollowupExclusion(fixture.callId, 0)).toBe('NARRATIVE_REVIEW_REQUIRED');
    expect(physical).toBe(0);
    const [draft] = await sql`SELECT m.metadata->'post_call_followup_narrative_v1'->>'payment_verified' paid
      FROM call_sessions cs JOIN messages m ON m.id=cs.source_turn_id WHERE cs.id=${fixture.callId}::uuid`;
    expect(draft.paid).toBe('false');
  });

  it.each(['composition', 'physical'] as const)('revalidates workspace route membership at %s', async phase => {
    const fixture = await seedTerminalCall({ status: 'failed' });
    const change = () => sql`UPDATE workspace_contacts SET lifecycle_status='inactive' WHERE workspace_id=${fixture.workspaceId}::uuid AND contact_id=${fixture.contactId}::uuid`;
    let physical = 0;
    const result = await runPostCallFollowup({ call_id: fixture.callId, trace_id: randomUUID(), grace_seconds: 0 }, {
      store, composeFollowup: async () => {
        if (phase === 'composition') await change();
        return 'Podemos continuar por aquí con tu consulta.';
      }, sendOutbound: async input => {
        await change();
        if (!await input.beforeSend?.()) return { outcome: 'rejected_by_policy', channel: 'whatsapp', deliveryId: null, providerMessageId: null, reason: 'OUTBOUND_SUPERSEDED' };
        physical++;
        throw new Error('UNEXPECTED_PHYSICAL_SEND');
      },
    });
    expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'FOLLOWUP_ROUTE_CHANGED' }));
    expect(physical).toBe(0);
  });
});

run('post-call durable financial omissions', () => {
  it('drains more than one limit of legacy/stale drafts so a newer eligible call cannot starve', async () => {
    const calls: Awaited<ReturnType<typeof seedTerminalCall>>[] = [];
    let physical = 0;
    try {
      for (let index = 0; index < 51; index++) {
        const fixture = await seedTerminalCall({ status: 'failed' });
        calls.push(fixture);
        await sql`UPDATE call_sessions SET completed_at='1970-01-01'::timestamptz WHERE id=${fixture.callId}::uuid`;
        const [candidate] = await store.listPendingFollowups({ call_id: fixture.callId, limit: 1, grace_seconds: 0 });
        await store.commitFollowupNarrative(candidate, 'Borrador antiguo de prueba.', undefined, index % 2 === 0 ? undefined : true);
      }
      const fresh = await seedTerminalCall({ status: 'failed' });
      calls.push(fresh);
      await sql`UPDATE call_sessions SET completed_at='1971-01-01'::timestamptz WHERE id=${fresh.callId}::uuid`;
      const boundedStore = Object.create(store) as PostgresPostCallFollowupStore;
      boundedStore.listPendingFollowups = async input => (await store.listPendingFollowups(input))
        .filter(candidate => calls.some(call => call.callId === candidate.call_id));
      const sweep = () => runPostCallFollowup({ trace_id: randomUUID(), limit: 50, grace_seconds: 0 }, {
        store: boundedStore, composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.',
        sendOutbound: async () => { physical++; return { outcome: 'sent', channel: 'whatsapp', deliveryId: null, providerMessageId: 'synthetic', reason: null }; },
      });
      expect((await sweep()).sent).toBe(0);
      const second = await sweep();
      expect(second.findings).toContainEqual(expect.objectContaining({ call_id: fresh.callId, action: 'send' }));
      expect(physical).toBe(1);
      await sweep();
      expect(physical).toBe(1);
      const [dispositions] = await sql`SELECT count(*)::int n FROM call_sessions cs JOIN messages m ON m.id=cs.source_turn_id
        WHERE cs.id=ANY(${calls.slice(0,51).map(call=>call.callId)}::uuid[]) AND m.metadata->'post_call_followup_disposition_v1'->>'state'='review_required'`;
      expect(dispositions.n).toBe(51);
      const [falseMarkers] = await sql`SELECT count(*)::int n FROM channel_events WHERE external_event_id=ANY(${calls.slice(0,51).map(call=>'system:call_result:'+call.callId)}::text[])`;
      expect(falseMarkers.n).toBe(0);
    } finally {
      if (calls.length) await sql`UPDATE call_sessions SET completed_at='2100-01-01'::timestamptz WHERE id=ANY(${calls.map(call=>call.callId)}::uuid[])`;
    }
  });
});
