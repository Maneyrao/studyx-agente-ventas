/**
 * Per-contact timeline: capture -> turn job -> batch -> delivery attempt. READ ONLY, no .env loading, no message bodies.
 *   DIAGNOSE_DATABASE_URL=<explicit url> node --import tsx scripts/diagnose-whatsapp-contact.mts --phone 15555550123 [--hours 24]
 * Never falls back to DATABASE_URL: the operator must point it at a database on purpose.
 */
import postgres from 'postgres';
const args = process.argv.slice(2), pairs = new Map<string, string>();
for (let i = 0; i < args.length; i += 2) {
  if (!args[i].startsWith('--') || args[i + 1] === undefined || pairs.has(args[i])) throw new Error('DIAGNOSTIC_INVALID_ARGUMENTS');
  pairs.set(args[i], args[i + 1]);
}
if ([...pairs.keys()].some(key => !['--phone', '--hours'].includes(key))) throw new Error('DIAGNOSTIC_READ_ONLY_ARGUMENTS_REQUIRED');
const phone = (pairs.get('--phone') ?? '').replace(/^\+/u, '');
if (!/^[1-9][0-9]{7,14}$/u.test(phone)) throw new Error('DIAGNOSTIC_PHONE_REQUIRED');
const hours = Number(pairs.get('--hours') ?? 24);
if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('DIAGNOSTIC_HOURS_MUST_BE_1_TO_168');
const url = process.env.DIAGNOSE_DATABASE_URL;
if (!url) throw new Error('DIAGNOSE_DATABASE_URL_REQUIRED');
const db = postgres(url, { max: 1, connect_timeout: 3, connection: { application_name: 'studyx-readonly-contact-diagnostic' } });
try {
  const timeline = await db.begin(async tx => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    await tx`SET LOCAL statement_timeout='3000ms'`;
    const captures = await tx`SELECT i.id AS capture_id,i.received_at,i.pilot_eligible_at,i.pilot_quarantined_at,i.pilot_quarantine_reason,
      j.state AS job_state,j.settlement_kind,j.attempts,j.failure_count,j.last_reason_code,b.id AS batch_id,b.state AS batch_state,b.last_error_code AS batch_error
      FROM studyx_private.whatsapp_webhook_inbox i
      LEFT JOIN studyx_private.whatsapp_inbox_jobs j ON j.capture_id=i.id
      LEFT JOIN public.inbound_batches b ON b.id=i.direct_batch_id
      WHERE i.kind='message' AND i.payload#>>'{message,from}'=${phone} AND i.received_at>=clock_timestamp()-make_interval(hours=>${hours})
      ORDER BY i.received_at`;
    const attempts = await tx`SELECT a.outbound_id,a.attempt,a.started_at,a.accepted_at,a.sent_at,a.delivered_at,a.read_at,a.failed_at,a.error_code,a.request_count
      FROM studyx_private.whatsapp_direct_attempts a
      WHERE a.destination IN (${phone},${'+' + phone}) AND a.started_at>=clock_timestamp()-make_interval(hours=>${hours}) ORDER BY a.started_at`;
    return { mode: 'read_only', hours, captures, attempts };
  });
  console.log(JSON.stringify(timeline, null, 2));
} catch { console.error('DIAGNOSTIC_FAILED'); process.exitCode = 1; }
finally { await db.end({ timeout: 3 }); }
