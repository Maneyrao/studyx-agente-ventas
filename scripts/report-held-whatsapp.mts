/**
 * READ ONLY report of customer WhatsApp messages left unanswered by the old "newer inbound" rule
 * (jobs `held` with reason WHATSAPP_NEWER_INBOUND / NEWER_INBOUND whose batch never got a reply and that no later
 * replied turn could have included).
 *
 * Nothing is written, reprocessed or sent. Whether to answer a message from days ago is a human decision.
 * No message text, phone or name is selected: only capture/batch ids and dates.
 *
 * "Could have been included" mirrors agent_intervention_inbound_v1: a later non-suppressed decision in the same
 * conversation, created within 30 minutes after the held message arrived (its walk back never goes further).
 *
 * Usage: PGOPTIONS=default_transaction_read_only=on REPORT_DATABASE_URL=postgres://... \
 *        npx tsx scripts/report-held-whatsapp.mts [--days 30]
 * Without PGOPTIONS the script still runs inside `BEGIN READ ONLY` and refuses to continue if the server does not
 * report transaction_read_only=on.
 */
import postgres from 'postgres';

const daysIdx = process.argv.indexOf('--days');
const days = daysIdx > -1 ? Number(process.argv[daysIdx + 1]) : 30;
if (!Number.isFinite(days) || days <= 0) throw new Error('REPORT_INVALID_DAYS');
if (!process.env.REPORT_DATABASE_URL) throw new Error('REPORT_EXPLICIT_DATABASE_REQUIRED');

const db = postgres(process.env.REPORT_DATABASE_URL, { max: 1, connect_timeout: 5,
  connection: { application_name: 'studyx-readonly-held-whatsapp-report' } });
try {
  const rows = await db.begin('READ ONLY', async (tx) => {
    const [mode] = await tx<Array<{ transaction_read_only: string }>>`SHOW transaction_read_only`;
    if (mode?.transaction_read_only !== 'on') throw new Error('REPORT_NOT_READ_ONLY');
    return tx`
      WITH held AS (
        SELECT j.capture_id, j.last_reason_code, e.direct_batch_id, e.received_at, e.occurred_at
        FROM studyx_private.whatsapp_inbox_jobs j
        JOIN studyx_private.whatsapp_webhook_inbox e ON e.id = j.capture_id AND e.kind = 'message'
        WHERE j.state = 'held' AND j.last_reason_code IN ('WHATSAPP_NEWER_INBOUND', 'NEWER_INBOUND')
          AND e.received_at > now() - make_interval(days => ${days})
      ), located AS (
        SELECT h.*, (SELECT m.id FROM public.messages m WHERE m.batch_id = h.direct_batch_id
            AND m.direction = 'inbound' ORDER BY m.conversation_seq LIMIT 1) AS first_message_id
        FROM held h
      )
      SELECT l.capture_id, l.direct_batch_id AS batch_id, l.last_reason_code AS reason,
        l.occurred_at AS typed_at, l.received_at, m.created_at AS persisted_at
      FROM located l
      LEFT JOIN public.messages m ON m.id = l.first_message_id
      WHERE NOT EXISTS (  -- the batch itself was answered
          SELECT 1 FROM public.agent_decisions d JOIN public.messages dm ON dm.id = d.turn_id
          WHERE dm.batch_id = l.direct_batch_id AND NOT (d.decision_kind = 'suppress' AND d.reason_code = 'SUPERSEDED_BY_NEWER_INBOUND'))
        AND NOT EXISTS (  -- a later replied turn within the intervention's 30-minute reach
          SELECT 1 FROM public.agent_decisions d JOIN public.messages dm ON dm.id = d.turn_id
          WHERE m.id IS NOT NULL AND dm.conversation_id = m.conversation_id AND dm.direction = 'inbound'
            AND dm.created_at > m.created_at AND dm.created_at <= m.created_at + interval '30 minutes'
            AND d.decision_kind <> 'suppress')
      ORDER BY l.received_at`;
  });
  console.log(JSON.stringify({ unanswered_held_messages: rows.length, rows }, null, 2));
} catch (error) {
  console.error(error instanceof Error && error.message === 'REPORT_NOT_READ_ONLY' ? 'REPORT_NOT_READ_ONLY' : 'REPORT_FAILED');
  process.exitCode = 1;
} finally {
  await db.end({ timeout: 3 });
}
