import type postgres from 'postgres';
import { PostgresCallStore } from './postgres-call-store';
import { mapRetellLifecycleEvent, RetellLifecycleWebhookSchema } from './retell-lifecycle';

type Candidate = {
  id: string; provider_call_id: string; workspace_id: string;
  contact_id: string; conversation_id: string; requested_at: Date;
};

async function claim(db: postgres.Sql, slug: string) {
  return db<Candidate[]>`
    WITH due AS (
      SELECT cs.id FROM call_sessions cs
      JOIN workspaces w ON w.id = cs.workspace_id AND w.slug = ${slug} AND w.status = 'active'
      JOIN workspace_contacts wc ON wc.workspace_id = cs.workspace_id AND wc.contact_id = cs.contact_id
        AND wc.lifecycle_status = 'active'
      WHERE cs.provider = 'retell' AND cs.provider_call_id ~ '^call_[A-Za-z0-9_-]{1,200}$'
        AND cs.pilot_quarantined_at IS NULL
        AND (cs.retell_recheck_at IS NULL OR cs.retell_recheck_at <= now())
        AND (
          (cs.status IN ('provider_accepted','in_progress')
            AND coalesce(cs.started_at,cs.provider_accepted_at,cs.requested_at) < now() - interval '2 minutes')
          OR (cs.status IN ('completed','failed','no_answer','timed_out')
            AND EXISTS (SELECT 1 FROM call_events e WHERE e.call_id = cs.id AND e.event_type = 'ended'
              AND e.recorded_at > now() - interval '15 minutes')
            AND NOT EXISTS (SELECT 1 FROM call_events e WHERE e.call_id = cs.id
              AND e.event_id = 'retell:webhook:call_analyzed:' || cs.provider_call_id))
        )
      ORDER BY coalesce(cs.retell_recheck_at,cs.requested_at), cs.id
      LIMIT 6 FOR UPDATE OF cs SKIP LOCKED
    )
    UPDATE call_sessions cs SET retell_recheck_at = now() + interval '90 seconds'
    FROM due WHERE cs.id = due.id
    RETURNING cs.id, cs.provider_call_id, cs.workspace_id, cs.contact_id, cs.conversation_id, cs.requested_at
  `;
}

async function reconcile(db: postgres.Sql, row: Candidate, raw: unknown) {
  const status = (raw as {call_status?: unknown} | null)?.call_status;
  const online = status === 'ongoing';
  if (status === 'registered' && (raw as {call_id?: unknown}).call_id === row.provider_call_id) return 'active';
  if (!online && status !== 'ended' && status !== 'error' && status !== 'not_connected') return 'invalid';
  const parsed = RetellLifecycleWebhookSchema.safeParse({ event: online ? 'call_started' : 'call_ended', call: raw });
  if (!parsed.success || parsed.data.event === 'call_analyzed') return 'invalid';
  const { call } = parsed.data;
  const meta = call.metadata;
  const contact = meta?.lead_id ?? meta?.contact_id;
  if (call.call_id !== row.provider_call_id ||
      (meta?.internal_call_id && meta.internal_call_id !== row.id) ||
      (contact && contact !== row.contact_id) ||
      (meta?.conversation_id && meta.conversation_id !== row.conversation_id)) return 'invalid';
  const end = parsed.data.event === 'call_ended' ? parsed.data.call.end_timestamp : undefined;
  const time = end ?? call.start_timestamp!;
  if (time > Date.now() + 30_000 || (call.start_timestamp ?? time) < +row.requested_at - 30_000 ||
      (call.start_timestamp !== undefined && call.start_timestamp > time)) return 'invalid';
  const analysis = RetellLifecycleWebhookSchema.safeParse({ event: 'call_analyzed', call: raw });
  const store = new PostgresCallStore(db);
  return db.begin(async tx => {
    // A real webhook may have won the race while the GET was in flight.
    const [current] = await tx`
      SELECT cs.status, cs.started_at FROM call_sessions cs
      JOIN workspaces w ON w.id = cs.workspace_id AND w.status = 'active'
      JOIN workspace_contacts wc ON wc.workspace_id = cs.workspace_id AND wc.contact_id = cs.contact_id
        AND wc.lifecycle_status = 'active'
      WHERE cs.id = ${row.id} AND cs.provider = 'retell' AND cs.provider_call_id = ${row.provider_call_id}
        AND cs.contact_id = ${row.contact_id} AND cs.workspace_id = ${row.workspace_id}
        AND cs.conversation_id = ${row.conversation_id} AND cs.pilot_quarantined_at IS NULL
      FOR UPDATE OF cs
    `;
    if (!current || current.status === 'cancelled') return 'skipped';
    const events = await tx`SELECT event_id, event_type, occurred_at FROM call_events WHERE call_id = ${row.id}`;
    const ended = events.find(e => e.event_type === 'ended');
    const open = ['provider_accepted', 'in_progress'].includes(current.status);
    if (online && (!open || ended || current.status === 'in_progress')) return 'active';
    if (!open && !ended) return 'skipped';
    if (ended && +ended.occurred_at !== end) return 'invalid';
    const append = (event: string) => store.appendEventInTransaction(tx,
      mapRetellLifecycleEvent({ event, call: raw }, row.id, row.contact_id));
    if (online) {
      await append('call_started');
      await tx`UPDATE call_sessions SET started_at = ${new Date(time)} WHERE id = ${row.id}`;
      return 'started';
    }
    if (!ended) await append('call_ended');
    const analyzed = events.some(e => e.event_id === 'retell:webhook:call_analyzed:' + row.provider_call_id);
    if (!ended || !analyzed) {
      await tx`UPDATE call_sessions SET completed_at = ${new Date(time)}, retell_recovered_at = coalesce(retell_recovered_at,now()),
        started_at = ${call.start_timestamp === undefined ? current.started_at : new Date(call.start_timestamp)}
        WHERE id = ${row.id}`;
    }
    if (analysis.success && analysis.data.event === 'call_analyzed'
        && analysis.data.call.call_analysis.custom_analysis_data.resultado
        && !analyzed) {
      await append('call_analyzed');
      return 'analyzed';
    }
    return ended ? 'pending' : 'closed';
  });
}

export async function recoverRetellCalls(db: postgres.Sql, slug: string, key: string, get = fetch) {
  const counts = { active: 0, started: 0, closed: 0, analyzed: 0, pending: 0, skipped: 0,
    invalid: 0, errors: 0, providerStatus: 0 };
  if (!key.trim()) return counts;
  for (const row of await claim(db, slug)) {
    try {
      const response = await get('https://api.retellai.com/v2/get-call/' + row.provider_call_id, {
        method: 'GET', headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        counts.providerStatus = response.status;
        counts.errors++;
        await response.body?.cancel();
        await db`UPDATE call_sessions SET retell_recheck_at = now() + interval '5 minutes' WHERE id = ${row.id}`;
        if ([401,403,429].includes(response.status) || response.status >= 500) break;
        continue;
      }
      const result = await reconcile(db, row, await response.json());
      counts[result]++;
    } catch {
      counts.errors++;
    }
  }
  return counts;
}
