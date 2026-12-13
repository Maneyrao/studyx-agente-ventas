import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { PostgresCallAppointmentReminders } from '@/features/calls/adapters/postgres-call-appointments';
import { sendCallAppointmentReminders } from '@/features/calls/application/send-call-appointment-reminders';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { appointmentReminderKey } from '@/features/calls/domain/call-appointments';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { systemJobHandlers, systemJobSettlers } from '@/features/messaging/application/run-whatsapp-system-job';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('call appointment reminders on the per-chat WhatsApp system lane', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `appointment-lane-${randomUUID()}`;
  let workspaceId: string;
  beforeAll(async () => {
    db = openLocalTestDatabase();
    const [w] = await db`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Studyx') RETURNING id`; workspaceId = w.id;
  });
  beforeEach(() => {
    vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug); vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    vi.stubEnv('BOTPRESS_API_TOKEN', ''); vi.stubEnv('BOTPRESS_BOT_ID', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db`UPDATE retell_followup_requests SET appointment_state='cancelled' WHERE workspace_id=${workspaceId}::uuid AND appointment_state IN ('planned','queued')`;
    await db`UPDATE studyx_private.whatsapp_system_jobs SET state='dead',lease_until=NULL,token=NULL WHERE workspace_id=${workspaceId}::uuid AND state IN ('pending','leased')`;
    vi.unstubAllGlobals();
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  /** A contact with an answered turn, a completed Retell call and an appointment due one second ago. */
  async function fixture() {
    vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED', 'true');
    const scope = { workspaceId, wabaId: String(randomInt(1e6, 1e7)), phoneNumberId: String(randomInt(1e6, 1e7)) };
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    const sender = `1512${randomInt(1e8, 1e9)}`, id = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+' + sender, ['turn', 'message', 'media', 'payment', 'followup', 'projection']);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'message', message_id: id, status: '', occurred_at: new Date().toISOString(), payload: { message: { id, from: sender, type: 'text', text: { body: 'Llamame mas tarde' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    const turn = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [c] = await db`SELECT contact_id FROM conversations WHERE id=${turn.conversationId}::uuid`;
    const contactId = c.contact_id as string;
    await db`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${contactId}::uuid AND state IN ('waiting','claimed')`;
    // The captured inbound was answered: its turn job must not run again in the drain.
    await db`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${capture.id}::uuid,'answered','completed')
      ON CONFLICT(capture_id) DO UPDATE SET state='completed',lease_until=NULL,token=NULL`;
    const callId = randomUUID(), course = 'course-' + callId;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,${course},'Curso de prueba','course','active','Curso de prueba','fixed',360,'USD','one_time')`;
    await db`UPDATE contacts SET name='Sol Prueba',email='sol@example.test' WHERE id=${contactId}::uuid`;
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan)
      VALUES(${workspaceId}::uuid,${turn.conversationId}::uuid,${contactId}::uuid,${course},'one_time')`;
    const context = { call_id: callId, nombre_lead: 'Sol', curso_interes: course, pais: '', email_lead: 'sol@example.test', resumen_whatsapp: 'Seguimiento', prompt_version: 'fixture' };
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,workspace_id,provider,provider_call_id,request_idempotency_key,status,analysis_status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,completed_at)
      VALUES(${callId}::uuid,${turn.turnId}::uuid,${contactId}::uuid,${turn.conversationId}::uuid,${workspaceId}::uuid,'retell',${'retell:' + callId},${'call:' + callId},'completed','completed',
      ${turn.turnId}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'fixture',now()-interval '1 minute')`;
    const [appointment] = await db`INSERT INTO retell_followup_requests(workspace_id,contact_id,call_id,when_text,channel,reason,scheduled_at,needs_resolution,appointment_revision,appointment_state)
      VALUES(${workspaceId}::uuid,${contactId}::uuid,${callId}::uuid,'ahora','llamada','Cliente acordo',now()-interval '1 second',false,1,'planned') RETURNING id`;
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN', 'fixture'); vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION', 'v23.0'); vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', scope.wabaId);
    return { scope, sender, contactId, callId, id: appointment.id as string, conversationId: turn.conversationId as string };
  }
  const cron = () => sendCallAppointmentReminders({ store: new PostgresCallAppointmentReminders(db),
    compose: vi.fn(async () => 'Puedes atender ahora? Si prefieres, seguimos por chat.'),
    sender: (to: string) => createManagedOutboundSender(db, to, undefined, false, undefined, true) });
  const ledger = async (id: string) => (await db`SELECT appointment_state,appointment_reason,reminder_delivery_id,reminder_lease_until,reminder_text FROM retell_followup_requests WHERE id=${id}::uuid`)[0];
  const systemJobs = (id: string) => db`SELECT * FROM studyx_private.whatsapp_system_jobs WHERE ledger_id=${id}::uuid`;
  const okFetch = () => { const f = vi.fn<typeof fetch>(async () => Response.json({ messages: [{ id: 'wamid.' + randomUUID() }] })); vi.stubGlobal('fetch', f); return f; };
  const jobs = (f: Awaited<ReturnType<typeof fixture>>) => new PostgresWhatsAppInboxJobs(db, f.scope);
  const drain = (f: Awaited<ReturnType<typeof fixture>>) => drainWhatsAppInbox({ enabled: true, jobs: jobs(f), workerId: 'lane' });
  const claim = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const claimed = await jobs(f).claimWork('manual', 60_000);
    if (!claimed || !('systemJobId' in claimed)) throw new Error('expected a system job');
    return claimed;
  };

  it('queues a due reminder instead of sending, then the drain sends once and completes the ledger', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    expect(await cron()).toEqual({ sent: 0, blocked: 0, retryable: 0, queued: 1 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'queued', reminder_lease_until: null });
    const [job] = await systemJobs(f.id);
    expect(job).toMatchObject({ kind: 'appointment_reminder', idempotency_key: appointmentReminderKey(f.id, 1), state: 'pending', quiet_policy: 'none' });
    expect(job.not_after).not.toBeNull();
    // The cron does not re-claim a queued row.
    expect(await cron()).toEqual({ sent: 0, blocked: 0, retryable: 0, queued: 0 });
    expect(await systemJobs(f.id)).toHaveLength(1);
    await drain(f);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).to).toBe(f.sender);
    const done = await ledger(f.id);
    expect(done).toMatchObject({ appointment_state: 'reminded', appointment_reason: null }); expect(done.reminder_delivery_id).not.toBeNull();
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed' });
    await drain(f); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('marks the ledger handled without sending when the contact wrote after the reminder was composed', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET composed_after=now()-interval '1 hour' WHERE ledger_id=${f.id}::uuid`;
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'cancelled', appointment_reason: 'SYSTEM_JOB_SUPERSEDED' });
  });

  it('sends once when the handler and the settler both run twice (crash re-run)', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await claim(f);
    const first = await systemJobHandlers.appointment_reminder!(claimed), second = await systemJobHandlers.appointment_reminder!(claimed);
    expect(first).toEqual({ outcome: 'sent', reason: null }); expect(second).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const settlement = { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' } as const;
    await systemJobSettlers.appointment_reminder!(claimed, settlement); await systemJobSettlers.appointment_reminder!(claimed, settlement);
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'reminded' });
  });

  it('creates no job when the ledger compare-and-set fails', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture();
    // No lease was taken by a cron: the guarded update matches nothing.
    const queued = await new PostgresCallAppointmentReminders(db).enqueue(
      { id: f.id, revision: 1, call_id: f.callId, workspace_id: workspaceId, contact_id: f.contactId, conversation_id: f.conversationId,
        destination: f.sender, academy_name: 'x', contact_name: null, reminder_text: null, use_template: false, user_phone: '+' + f.sender, bot_phone_number_id: f.scope.phoneNumberId },
      { wabaId: f.scope.wabaId, phoneNumberId: f.scope.phoneNumberId, revision: 1, composedAfter: new Date(), notAfter: new Date(Date.now() + 600_000),
        payload: { destination: f.sender, text: 'x', authorizedEgress: {} as never, workspaceId, contactId: f.contactId, conversationId: f.conversationId,
          revision: 1, useTemplate: false, userPhone: '+' + f.sender, botPhoneNumberId: f.scope.phoneNumberId } });
    expect(queued).toBe(false);
    expect(await systemJobs(f.id)).toHaveLength(0);
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'planned' });
  });

  it('closes the lane job and never sends when a queued appointment is cancelled', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE retell_followup_requests SET appointment_state='cancelled',appointment_reason='REPLACED_WITHOUT_AUTOMATION' WHERE id=${f.id}::uuid`;
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'cancelled' });
  });

  it('closes the lane job when a queued appointment is rescheduled to a new revision, and plans the new one separately', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    // What the orchestration store does for a different time: revision + 1, back to planned, text cleared.
    await db`UPDATE retell_followup_requests SET appointment_revision=2,appointment_state='planned',reminder_text=NULL,scheduled_at=now()+interval '1 hour' WHERE id=${f.id}::uuid`;
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'superseded' });
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'planned' });
  });

  it('does not send a rescheduled appointment whose job was already leased', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await claim(f);
    await db`UPDATE retell_followup_requests SET appointment_revision=2,appointment_state='planned',reminder_text=NULL WHERE id=${f.id}::uuid`;
    expect(await systemJobHandlers.appointment_reminder!(claimed)).toMatchObject({ outcome: 'rejected_by_policy' });
    expect(fetcher).not.toHaveBeenCalled();
    // The stale job cannot touch the new revision's ledger either.
    await systemJobSettlers.appointment_reminder!(claimed, { state: 'dead', reason: 'CALL_APPOINTMENT_NO_LONGER_QUEUED', classification: 'failed_final' });
    await systemJobSettlers.appointment_reminder!(claimed, { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' });
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'planned' });
  });

  it('does not send a queued reminder once a newer call exists for the contact', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await claim(f);
    const newerId = randomUUID(), context = { call_id: newerId, nombre_lead: 'Sol', curso_interes: 'x', pais: '', email_lead: '', resumen_whatsapp: 'Otra', prompt_version: 'fixture' };
    const [turn] = await db`INSERT INTO messages(conversation_id,contact_id,direction,content,conversation_seq)
      VALUES(${f.conversationId}::uuid,${f.contactId}::uuid,'inbound','Llamame otra vez',(SELECT coalesce(max(conversation_seq),0)+1 FROM messages WHERE conversation_id=${f.conversationId}::uuid)) RETURNING id`;
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,workspace_id,provider,provider_call_id,request_idempotency_key,status,analysis_status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,completed_at,requested_at)
      VALUES(${newerId}::uuid,${turn.id}::uuid,${f.contactId}::uuid,${f.conversationId}::uuid,${workspaceId}::uuid,'retell',${'retell:' + newerId},${'call:' + newerId},'completed','completed',
      ${turn.id}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'fixture',now(),now()+interval '1 minute')`;
    expect(await systemJobHandlers.appointment_reminder!(claimed)).toMatchObject({ outcome: 'rejected_by_policy' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('closes the lane job when a queued appointment expires', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE retell_followup_requests SET scheduled_at=now()-interval '3 days' WHERE id=${f.id}::uuid`;
    await new PostgresCallAppointmentReminders(db).expire();
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'expired' });
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'expired' });
    await drain(f); expect(fetcher).not.toHaveBeenCalled();
  });

  it('expires without sending when the reminder is past its deadline', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    await db`UPDATE studyx_private.whatsapp_system_jobs SET not_after=now()-interval '1 second' WHERE ledger_id=${f.id}::uuid`;
    await drain(f);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await systemJobs(f.id))[0]).toMatchObject({ state: 'completed', settlement_kind: 'expired' });
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'expired', appointment_reason: 'WINDOW_EXPIRED' });
  });

  it('does not send a quarantined queued reminder, even when its job is already leased, and closes a pending one', async () => {
    vi.stubEnv('STUDYX_LANE_APPOINTMENT_REMINDER', 'true');
    const f = await fixture(), fetcher = okFetch();
    await cron();
    const claimed = await claim(f);
    await db`UPDATE retell_followup_requests SET pilot_quarantined_at=now(),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${f.id}::uuid`;
    expect(await systemJobHandlers.appointment_reminder!(claimed)).toMatchObject({ reason: 'CALL_APPOINTMENT_NO_LONGER_QUEUED' });
    expect(fetcher).not.toHaveBeenCalled();
    await systemJobSettlers.appointment_reminder!(claimed, { state: 'completed', reason: 'SYSTEM_JOB_SENT', classification: 'completed' });
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'queued' });
    // A job that has not started is closed by the quarantine itself.
    const g = await fixture(); await cron();
    await db`UPDATE retell_followup_requests SET pilot_quarantined_at=now(),pilot_quarantine_reason='PILOT_SCOPE_DENIED' WHERE id=${g.id}::uuid`;
    expect((await systemJobs(g.id))[0]).toMatchObject({ state: 'completed', last_reason_code: 'PILOT_SCOPE_DENIED' });
  });

  it('keeps the old direct path when the flag is off', async () => {
    const f = await fixture(), fetcher = okFetch();
    expect(await cron()).toEqual({ sent: 1, blocked: 0, retryable: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await systemJobs(f.id)).toHaveLength(0);
    expect(await ledger(f.id)).toMatchObject({ appointment_state: 'reminded' });
  });
});
