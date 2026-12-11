import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { sql } from '../../src/lib/db/orchestrator';
import { dispatchCall } from '../../src/features/calls/application/dispatch-call';
import { PostgresCallStore } from '../../src/features/calls/adapters/postgres-call-store';
import { runPostCallFollowup } from '../../src/features/calls/application/post-call-followup';
import { PostgresPostCallFollowupStore } from '../../src/features/calls/adapters/postgres-post-call-followup-store';
import { createManagedOutboundSender } from '../../src/features/messaging/adapters/managed-outbound';
import { inspectLocalTestDatabaseUrl } from '../helpers/db';

if (!inspectLocalTestDatabaseUrl(process.env.TEST_DATABASE_URL).allowed
  || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) throw new Error('LOCAL_DATABASE_REQUIRED');
const mode = process.env.EMMA_TEST_MODE;
const callId = process.env.EMMA_TEST_CALL_ID!;
const logPath = process.env.EMMA_TEST_PROVIDER_LOG!;
if (!['dispatch', 'followup'].includes(mode ?? '') || !/^[0-9a-f-]{36}$/.test(callId)
  || !logPath.startsWith('/private/tmp/emma-process-')) throw new Error('SYNTHETIC_FIXTURE_REQUIRED');

// No provider can be reached from either child process.
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== 'graph.facebook.com' || !url.pathname.endsWith('/messages')) throw new Error('EXTERNAL_TRANSPORT_DENIED');
  appendFileSync(logPath, JSON.stringify({ kind: 'whatsapp', pid: process.pid }) + '\n');
  return Response.json({ messages: [{ id: 'wamid.synthetic.' + randomUUID() }] });
};
const lines = createInterface({ input: process.stdin });
const go = new Promise<void>(resolve => lines.once('line', () => resolve()));
process.stdout.write(JSON.stringify({ event: 'emma.worker.ready', pid: process.pid }) + '\n');
await go;
try {
  const result = mode === 'dispatch' ? await dispatchCall({ callId, workerId: 'process-' + process.pid }, {
    store: new PostgresCallStore(sql), provider: {
      placeCall: async () => {
        appendFileSync(logPath, JSON.stringify({ kind: 'voice', pid: process.pid }) + '\n');
        return { providerCallId: 'synthetic-' + callId, acceptedAt: new Date().toISOString() };
      }, findCallByInternalId: async () => null, cancelCall: async () => {},
    },
  }) : await runPostCallFollowup({ call_id: callId, trace_id: randomUUID(), grace_seconds: 0 }, {
    store: new PostgresPostCallFollowupStore(sql), composeFollowup: async () => 'Podemos continuar por aquí con tu consulta.',
    sendOutbound: createManagedOutboundSender(sql),
  });
  process.stdout.write(JSON.stringify({ event: 'emma.worker.result', pid: process.pid, result }) + '\n');
} finally {
  lines.close();
  await sql.end();
}
