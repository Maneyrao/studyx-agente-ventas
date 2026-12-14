import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { postSaleAccessTestConfig } from '../helpers/post-sale-config';
import { sql } from '@/lib/db/orchestrator';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { ingestDirectWhatsAppCapture } from '@/lib/services/ingestion.service';
import { PostgresChatFollowups } from '@/features/conversation/adapters/postgres-chat-followups';
import { PostgresCallAppointmentReminders } from '@/features/calls/adapters/postgres-call-appointments';
import { PostgresPostCallFollowupStore } from '@/features/calls/adapters/postgres-post-call-followup-store';
import { quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { dispatchNotifications } from '@/features/fulfillment/post-sale/service';
import { runEnrollmentWorker } from '@/features/fulfillment/central-carga/worker';
import { sweepStaleWhatsAppBatches } from '@/features/messaging/application/sweep-stale-whatsapp-batches';
import { createManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import { commitCommercialActionV1, dispatchDueCommercialFollowupsV1 } from '@/features/promotions/application/commercial-followup-service';
import { hashCallContext } from '@/features/calls/domain/call-context';
import { GET as retellRecovery } from '@/app/api/cron/retell-recovery/route';
import { isWhatsAppOperationalHold } from '@/features/messaging/application/whatsapp-operational-hold';

const followupCalls = vi.hoisted(() => [] as string[]);
vi.mock('@/features/calls/adapters/retell-recovery', () => ({ recoverRetellCalls: async () => ({}) }));
vi.mock('@/features/calls/application/post-call-followup', () => ({ runPostCallFollowup: async (input: { call_id: string }) => { followupCalls.push(input.call_id); } }));
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const EFFECTS = ['turn', 'message', 'media', 'call', 'payment', 'enrollment', 'post_sale', 'followup', 'projection'] as const;
const config = { accessTemplate: postSaleAccessTestConfig, enabled: true, environment: 'test' as const, paidAfter: new Date('2026-10-09T00:00:00Z') };

run('background workers only touch rows of their own WhatsApp line', () => {
  let db: ReturnType<typeof openLocalTestDatabase>;
  const slug = `line-scoped-${randomUUID()}`;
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
    vi.unstubAllEnvs(); vi.unstubAllGlobals();
    await db`UPDATE agent_a_chat_followups SET state='cancelled' WHERE workspace_id=${workspaceId}::uuid AND state IN ('scheduled','queued','offered')`;
    await db`UPDATE retell_followup_requests SET appointment_state='cancelled' WHERE workspace_id=${workspaceId}::uuid AND appointment_state IN ('planned','queued','reminded')`;
    await db`UPDATE course_bonus_followups SET status='cancelled' WHERE offer_id IN (SELECT id FROM promotion_offers WHERE workspace_id=${workspaceId}::uuid) AND status IN ('pending','processing')`;
    await db`UPDATE inbound_batches SET state='abandoned',completed_at=now() WHERE contact_id IN (SELECT contact_id FROM workspace_contacts WHERE workspace_id=${workspaceId}::uuid) AND state='claimed'`;
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

  /** A Meta line with one contact that already wrote in and was answered. */
  async function line() {
    const scope = { workspaceId, wabaId: String(randomInt(1e6, 1e7)), phoneNumberId: String(randomInt(1e6, 1e7)) };
    await new PostgresWhatsAppRouteStore(db).create(scope, 'meta');
    const sender = `1512${randomInt(1e8, 1e9)}`, id = `wamid.${randomUUID()}`;
    stubWhatsAppPilotFixture(scope, '+' + sender, EFFECTS);
    await captureWhatsAppWebhookBatch(slug, { businessAccountId: scope.wabaId, phoneNumberId: scope.phoneNumberId }, [
      { kind: 'message', message_id: id, status: '', occurred_at: new Date().toISOString(), payload: { message: { id, from: sender, type: 'text', text: { body: 'Hola' } } } }], db);
    const [capture] = await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`;
    const turn = await ingestDirectWhatsAppCapture(capture.id, scope, 1);
    const [c] = await db`SELECT contact_id,channel_thread_id FROM conversations WHERE id=${turn.conversationId}::uuid`;
    await db`UPDATE inbound_batches SET state='completed',completed_at=now(),updated_at=now() WHERE contact_id=${c.contact_id}::uuid AND state IN ('waiting','claimed')`;
    await db`INSERT INTO studyx_private.whatsapp_inbox_jobs(capture_id,chat_key,state) VALUES(${capture.id}::uuid,'answered','completed')
      ON CONFLICT(capture_id) DO UPDATE SET state='completed',lease_until=NULL,token=NULL`;
    return { scope, sender, turn, contactId: c.contact_id as string, threadId: c.channel_thread_id as string, conversationId: turn.conversationId as string };
  }
  type Line = Awaited<ReturnType<typeof line>>;
  /** Lines A and B of the same workspace; the deployment under test serves A. */
  async function twoLines() {
    const b = await line(), a = await line();
    selectLine(a);
    return { a, b };
  }
  function selectLine(l: Line) {
    stubWhatsAppPilotFixture(l.scope, '+' + l.sender, EFFECTS);
    vi.stubEnv('WHATSAPP_CLOUD_ACCESS_TOKEN', 'fixture'); vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', l.scope.phoneNumberId);
    vi.stubEnv('WHATSAPP_CLOUD_GRAPH_API_VERSION', 'v23.0'); vi.stubEnv('WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID', l.scope.wabaId);
  }
  /** A contact with no Meta route: a Botpress/legacy thread. */
  async function legacy() {
    const suffix = randomUUID();
    const [c] = await db`INSERT INTO contacts(phone,status,channel_origin,name) VALUES(${`+54911${randomInt(1e7, 1e8)}`},'prospecto','whatsapp','Legacy') RETURNING id`;
    await db`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspaceId}::uuid,${c.id}::uuid)`;
    const [t] = await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
      VALUES(${c.id}::uuid,'botpress','whatsapp','whatsapp',${suffix},${db.json({ botpress_conversation_id: suffix })}) RETURNING id`;
    const [v] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${c.id}::uuid,'whatsapp',${t.id}::uuid) RETURNING id`;
    return { contactId: c.id as string, threadId: t.id as string, conversationId: v.id as string };
  }
  const chatFollowup = async (l: { contactId: string; conversationId: string; threadId: string; turn?: { turnId: string } }, secondsAgo: number, state = 'scheduled') =>
    (await db`INSERT INTO agent_a_chat_followups(workspace_id,contact_id,conversation_id,thread_id,state,scheduled_at,topic,accepted_at,offer_message_id)
      VALUES(${workspaceId}::uuid,${l.contactId}::uuid,${l.conversationId}::uuid,${l.threadId}::uuid,${state},now()-make_interval(secs=>${secondsAgo}),'Retomar',now(),
      ${state === 'offered' ? l.turn!.turnId : null}::uuid) RETURNING id`)[0].id as string;
  const chatRow = async (id: string) => (await db`SELECT state,lease_until,pilot_quarantined_at FROM agent_a_chat_followups WHERE id=${id}::uuid`)[0];
  /** A completed call (older than any grace) plus its sales context. */
  async function call(l: Line, status = 'completed') {
    const callId = randomUUID(), course = 'course-' + callId;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspaceId}::uuid,${course},'Curso de prueba','course','active','Curso de prueba','fixed',360,'USD','one_time')`;
    await db`UPDATE contacts SET name='Sol Prueba',email=${`${callId}@example.test`} WHERE id=${l.contactId}::uuid`;
    await db`INSERT INTO conversation_sales_context_states_v1(workspace_id,conversation_id,contact_id,selected_offering_code,selected_payment_plan)
      VALUES(${workspaceId}::uuid,${l.conversationId}::uuid,${l.contactId}::uuid,${course},'one_time')
      ON CONFLICT(workspace_id,conversation_id) DO UPDATE SET selected_offering_code=excluded.selected_offering_code`;
    const context = { call_id: callId, nombre_lead: 'Sol', curso_interes: course, pais: '', email_lead: `${callId}@example.test`, resumen_whatsapp: 'Seguimiento', prompt_version: 'fixture' };
    await db`INSERT INTO call_sessions(id,source_turn_id,contact_id,conversation_id,workspace_id,provider,provider_call_id,request_idempotency_key,status,analysis_status,
      consent_source_message_id,context_snapshot,context_hash,prompt_version,completed_at)
      VALUES(${callId}::uuid,${l.turn.turnId}::uuid,${l.contactId}::uuid,${l.conversationId}::uuid,${workspaceId}::uuid,'retell',${'retell:' + callId},${'call:' + callId},${status},'completed',
      ${l.turn.turnId}::uuid,${db.json(context)},decode(${hashCallContext(context)},'hex'),'fixture',now()-interval '1 minute')`;
    return { callId, course };
  }
  const appointment = async (l: Line, secondsAgo: number) => {
    const { callId } = await call(l);
    const [r] = await db`INSERT INTO retell_followup_requests(workspace_id,contact_id,call_id,when_text,channel,reason,scheduled_at,needs_resolution,appointment_revision,appointment_state)
      VALUES(${workspaceId}::uuid,${l.contactId}::uuid,${callId}::uuid,'ahora','llamada','Cliente acordo',now()-make_interval(secs=>${secondsAgo}),false,1,'planned') RETURNING id`;
    return r.id as string;
  };
  const apptRow = async (id: string) => (await db`SELECT appointment_state,reminder_lease_until,pilot_quarantined_at FROM retell_followup_requests WHERE id=${id}::uuid`)[0];

  describe('chat follow-ups', () => {
    it('claims and expires only own-line rows and never quarantines the other line', async () => {
      const { a, b } = await twoLines();
      const dueA = await chatFollowup(a, 1), dueB = await chatFollowup(b, 1), staleA = await chatFollowup(a, 86_400, 'offered'), staleB = await chatFollowup(b, 86_400, 'offered');
      const store = new PostgresChatFollowups(db);
      await store.expire();
      expect((await chatRow(staleA)).state).toBe('expired');
      expect((await chatRow(staleB)).state).toBe('offered');
      const claimed = (await store.claimDue()).map(r => r.id);
      expect(claimed).toContain(dueA); expect(claimed).not.toContain(dueB);
      expect((await chatRow(dueA)).lease_until).not.toBeNull();
      expect(await chatRow(dueB)).toMatchObject({ state: 'scheduled', lease_until: null, pilot_quarantined_at: null });
      expect(await chatRow(staleB)).toMatchObject({ state: 'offered', pilot_quarantined_at: null });
    });
    it('without a configured line nothing is filtered', async () => {
      const { a, b } = await twoLines();
      vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '');
      const dueA = await chatFollowup(a, 1), dueB = await chatFollowup(b, 1), leg = await legacy(), dueL = await chatFollowup(leg, 1);
      const claimed = (await new PostgresChatFollowups(db).claimDue()).map(r => r.id);
      expect(claimed).toContain(dueA); expect(claimed).toContain(dueL); expect(claimed).not.toContain(dueB);
      // Unchanged single-line behavior: the pilot policy alone still quarantines the foreign line.
      expect((await chatRow(dueB)).pilot_quarantined_at).not.toBeNull();
    });
    it('STUDYX_LEGACY_ROUTES_OWNER decides who claims rows with no Meta route', async () => {
      const { a } = await twoLines();
      const leg = await legacy(), dueA = await chatFollowup(a, 1), dueL = await chatFollowup(leg, 1);
      vi.stubEnv('STUDYX_LEGACY_ROUTES_OWNER', 'false');
      const skipped = (await new PostgresChatFollowups(db).claimDue()).map(r => r.id);
      expect(skipped).toContain(dueA); expect(skipped).not.toContain(dueL);
      expect(await chatRow(dueL)).toMatchObject({ state: 'scheduled', lease_until: null });
      vi.stubEnv('STUDYX_LEGACY_ROUTES_OWNER', 'true');
      expect((await new PostgresChatFollowups(db).claimDue()).map(r => r.id)).toContain(dueL);
    });
  });

  describe('call appointments and post-call follow-ups', () => {
    it('claims and expires only own-line appointments', async () => {
      const { a, b } = await twoLines();
      const [expA, expB] = [await appointment(a, 86_400), await appointment(b, 86_400)];
      const reminders = new PostgresCallAppointmentReminders(db);
      await reminders.expire();
      expect((await apptRow(expA)).appointment_state).toBe('expired');
      expect((await apptRow(expB)).appointment_state).toBe('planned');
      const { a: a2, b: b2 } = await twoLines();
      const [dueA, dueB] = [await appointment(a2, 1), await appointment(b2, 1)];
      const claimed = (await reminders.claimDue()).map(r => r.id);
      expect(claimed).toContain(dueA); expect(claimed).not.toContain(dueB);
      expect(await apptRow(dueB)).toMatchObject({ appointment_state: 'planned', reminder_lease_until: null, pilot_quarantined_at: null });
    });
    it('lists only own-line terminal calls and leaves the other line unquarantined', async () => {
      const { a, b } = await twoLines();
      const ca = await call(a, 'no_answer'), cb = await call(b, 'no_answer');
      const listed = (await new PostgresPostCallFollowupStore(db).listPendingFollowups({ limit: 100, grace_seconds: 0 })).map(r => r.call_id);
      expect(listed).toContain(ca.callId); expect(listed).not.toContain(cb.callId);
      expect((await db`SELECT pilot_quarantined_at FROM call_sessions WHERE id=${cb.callId}::uuid`)[0].pilot_quarantined_at).toBeNull();
    });
  });

  describe('followup quarantine', () => {
    it('never quarantines another line, and a deployment without a line keeps today\'s behavior', async () => {
      const { a, b } = await twoLines();
      const ap = await appointment(b, 1), cb = await chatFollowup(b, 1), ca = await chatFollowup(a, 1), sessionB = (await db`SELECT call_id FROM retell_followup_requests WHERE id=${ap}::uuid`)[0].call_id as string;
      await quarantinePilotEffectQueue(db, 'followup');
      expect((await apptRow(ap)).pilot_quarantined_at).toBeNull();
      expect((await chatRow(cb)).pilot_quarantined_at).toBeNull();
      expect((await chatRow(ca)).pilot_quarantined_at).toBeNull();
      expect((await db`SELECT pilot_quarantined_at FROM call_sessions WHERE id=${sessionB}::uuid`)[0].pilot_quarantined_at).toBeNull();
      vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '');
      await quarantinePilotEffectQueue(db, 'followup');
      expect((await chatRow(cb)).pilot_quarantined_at).not.toBeNull();
    });
  });

  describe('post-sale and enrollment', () => {
    /** A paid payment with a pending enrollment job and a pending payment_received notification on this line. */
    async function paid(l: Line) {
      const code = 'OFF-' + randomUUID().slice(0, 8), key = randomUUID();
      const [o] = await db`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval)
        VALUES(${workspaceId}::uuid,${code},'Curso Prueba','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
      const [p] = await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,provider_session_id,
        plan_code,registration_email,registration_name,source_conversation_id)
        VALUES(${workspaceId}::uuid,${l.contactId}::uuid,${o.id}::uuid,'360.00','USD','pending','stripe','test','payment',${key},${'cs_test_' + key},'one_time','ana@example.com','Ana Prueba',${l.conversationId}::uuid) RETURNING id`;
      await db`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}::uuid`;
      await db`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES(${p.id}::uuid,${workspaceId}::uuid)`;
      const [n] = await db`SELECT id FROM post_sale_notifications WHERE payment_id=${p.id}::uuid AND kind='payment_received'`;
      return { paymentId: p.id as string, notificationId: n.id as string };
    }
    const note = async (id: string) => (await db`SELECT status,dispatch_attempts,pilot_quarantined_at FROM post_sale_notifications WHERE id=${id}::uuid`)[0];
    const job = async (paymentId: string) => (await db`SELECT status,attempt_count,pilot_quarantined_at FROM fulfillment_jobs WHERE payment_id=${paymentId}::uuid`)[0];

    it('dispatches only own-line notifications and never quarantines or attempts the other line', async () => {
      const { a, b } = await twoLines();
      const pa = await paid(a), pb = await paid(b);
      const deps = { db, config, fetchImpl: vi.fn() as unknown as typeof fetch, sender: vi.fn() };
      await dispatchNotifications(pb.paymentId, deps);
      expect(await note(pb.notificationId)).toMatchObject({ status: 'pending', dispatch_attempts: 0, pilot_quarantined_at: null });
      expect(await job(pb.paymentId)).toMatchObject({ status: 'pending', pilot_quarantined_at: null });
      await dispatchNotifications(pa.paymentId, deps);
      expect((await note(pa.notificationId)).dispatch_attempts).toBeGreaterThan(0);
      expect(deps.sender).not.toHaveBeenCalledWith(expect.objectContaining({ contactId: b.contactId }));
    });
    it('the enrollment worker claims only own-line jobs', async () => {
      const { a, b } = await twoLines();
      const pa = await paid(a), pb = await paid(b);
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
      const deps = { sql: db, fetchImpl, config: { enabled: true, baseUrl: 'https://central.test', signingSecret: 'synthetic-secret-long', environment: 'test' as const, paidAfter: config.paidAfter, allowSandboxContacts: true } };
      expect((await runEnrollmentWorker({ scoped: true, payment_id: pb.paymentId, limit: 1 }, deps)).claimed).toBe(0);
      expect(await job(pb.paymentId)).toMatchObject({ status: 'pending', attempt_count: 0, pilot_quarantined_at: null });
      expect((await runEnrollmentWorker({ scoped: true, payment_id: pa.paymentId, limit: 1 }, deps)).claimed).toBe(1);
    });
    it('claim_central_enrollment_jobs honors the line parameters', async () => {
      const { a, b } = await twoLines();
      const pa = await paid(a), pb = await paid(b);
      const claim = (payment: string, phone: string | null, legacyOwner: boolean) => db`SELECT id FROM claim_central_enrollment_jobs('w','test',${config.paidAfter},${payment}::uuid,120,${phone}::text,${legacyOwner}::boolean)`;
      expect(await claim(pb.paymentId, a.scope.phoneNumberId, true)).toHaveLength(0);
      expect(await claim(pb.paymentId, a.scope.phoneNumberId, false)).toHaveLength(0);
      expect(await claim(pa.paymentId, a.scope.phoneNumberId, false)).toHaveLength(1);
      expect(await claim(pb.paymentId, null, true)).toHaveLength(1);
    });
  });

  describe('sheet projection', () => {
    it('claim_sheet_projection_rows only leases rows of the given line', async () => {
      const { a, b } = await twoLines();
      const leg = await legacy();
      const insert = async (contactId: string) => (await db`INSERT INTO sheet_projection_rows(projection_key,workspace_id,projection_type,spreadsheet_id,tab_name,row_number,payload,payload_hash)
        VALUES(${`lead:${workspaceId}:${contactId}`},${workspaceId}::uuid,'lead',${'sheet-' + contactId},'Leads',2,'{}'::jsonb,${'a'.repeat(64)}) RETURNING id`)[0].id as string;
      const [ra, rb, rl] = [await insert(a.contactId), await insert(b.contactId), await insert(leg.contactId)];
      const claim = async (phone: string | null, legacyOwner: boolean) => (await db`SELECT id FROM claim_sheet_projection_rows('w',100,120,${phone}::text,${legacyOwner}::boolean)`).map(r => r.id as string);
      const noLegacy = await claim(a.scope.phoneNumberId, false);
      expect(noLegacy).toContain(ra); expect(noLegacy).not.toContain(rb); expect(noLegacy).not.toContain(rl);
      await db`UPDATE sheet_projection_rows SET state='pending',lease_until=NULL,attempt_count=0 WHERE id=ANY(${[ra, rb, rl]}::uuid[])`;
      const withLegacy = await claim(a.scope.phoneNumberId, true);
      expect(withLegacy).toContain(ra); expect(withLegacy).toContain(rl); expect(withLegacy).not.toContain(rb);
      await db`UPDATE sheet_projection_rows SET state='pending',lease_until=NULL,attempt_count=0 WHERE id=ANY(${[ra, rb, rl]}::uuid[])`;
      expect(await claim(null, true)).toEqual(expect.arrayContaining([ra, rb, rl]));
    });
  });

  describe('stale batch sweep', () => {
    it('only sweeps batches of the own line', async () => {
      const { a, b } = await twoLines();
      for (const l of [a, b]) await db`UPDATE inbound_batches SET state='claimed',completed_at=NULL,claim_token=gen_random_uuid(),claimed_by='w',claimed_at=now(),lease_until=now()-interval '1 minute' WHERE conversation_id=${l.conversationId}::uuid`;
      expect(await sweepStaleWhatsAppBatches({ workspaceId, db })).toEqual({ completed: 0, abandoned: 0, stuck: 1 });
      vi.stubEnv('WHATSAPP_CLOUD_PHONE_NUMBER_ID', '');
      expect(await sweepStaleWhatsAppBatches({ workspaceId, db })).toEqual({ completed: 0, abandoned: 0, stuck: 2 });
    });
  });

  describe('commercial follow-up reservation', () => {
    it('reserves only own-line follow-ups', async () => {
      const { a, b } = await twoLines();
      vi.stubEnv('CENTRAL_CARGA_BONUS_ENABLED', 'true');
      const followup = async (l: Line) => {
        const { course } = await call(l), bonusCode = 'bonus-' + randomUUID();
        await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
          VALUES(${workspaceId}::uuid,${bonusCode},'Complemento','course','active','Complemento','fixed',360,'USD','one_time')`;
        const [out] = await db`INSERT INTO messages(conversation_id,contact_id,direction,content,in_reply_to) VALUES(${l.conversationId}::uuid,${l.contactId}::uuid,'outbound','Reviso.',${l.turn.turnId}::uuid) RETURNING id`;
        const committed = await db.begin(tx => commitCommercialActionV1(tx, { workspace_id: workspaceId, contact_id: l.contactId, conversation_id: l.conversationId,
          paid_offering_code: course, source_turn_id: l.turn.turnId, source_outbound_message_id: out.id, now: new Date(Date.now() - 120000),
          action: { type: 'request_promotion_review', reason: 'persistent_price_objection', bonus_offering_code: bonusCode } }));
        return committed.followup!.id as string;
      };
      const [fa, fb] = [await followup(a), await followup(b)];
      const schedule = vi.fn(async () => ({ scheduled: false, provider_event_id: null }));
      const result = await dispatchDueCommercialFollowupsV1({ lookahead_seconds: 0, scope_followup_ids: [fa, fb] }, { db, schedule });
      expect(result.reserved).toBe(1);
      expect((await db`SELECT schedule_attempt_count FROM course_bonus_followups WHERE id=${fb}::uuid`)[0].schedule_attempt_count).toBe(0);
      expect((await db`SELECT schedule_attempt_count FROM course_bonus_followups WHERE id=${fa}::uuid`)[0].schedule_attempt_count).toBeGreaterThan(0);
    });
  });

  describe('legacy sender', () => {
    it('refuses to send from this line to a contact that lives on another Meta line', async () => {
      const { a, b } = await twoLines();
      await db`UPDATE conversations SET status='closed' WHERE id=${b.conversationId}::uuid`;
      await db`UPDATE channel_threads SET metadata=metadata-'bot_phone_number_id' WHERE id=${b.threadId}::uuid`;
      void a;
      const sender = createManagedOutboundSender(db, undefined, undefined, true);
      const result = await sender({ workspaceId, contactId: b.contactId, conversationId: b.conversationId, text: 'hola', authorizedEgress: null,
        idempotencyKey: `line-test:${randomUUID()}`, purpose: 'transactional' } as Parameters<typeof sender>[0]);
      expect(result).toMatchObject({ outcome: 'rejected_by_policy', reason: 'WHATSAPP_OTHER_LINE' });
    });
  });

  describe('whatsapp_line_owns', () => {
    it('applies the Meta-line / legacy / unset rule', async () => {
      const { a, b } = await twoLines();
      const leg = await legacy();
      const owns = async (l: { contactId: string; conversationId: string }, phone: string | null, legacyOwner: boolean) =>
        (await db`SELECT studyx_private.whatsapp_line_owns(${workspaceId}::uuid,${l.contactId}::uuid,${l.conversationId}::uuid,${phone}::text,${legacyOwner}::boolean) AS v`)[0].v as boolean;
      expect(await owns(a, a.scope.phoneNumberId, false)).toBe(true);
      expect(await owns(b, a.scope.phoneNumberId, true)).toBe(false);
      expect(await owns(leg, a.scope.phoneNumberId, true)).toBe(true);
      expect(await owns(leg, a.scope.phoneNumberId, false)).toBe(false);
      expect(await owns(b, null, false)).toBe(true);
    });
  });
  describe('ambiguity, legacy conversations and the retell recovery cron', () => {
    it('a contact on another line with a legacy conversation is not held; WHATSAPP_OTHER_LINE is an operational hold', async () => {
      const { b } = await twoLines();
      await db`UPDATE conversations SET status='closed' WHERE id=${b.conversationId}::uuid`;
      const [thread] = await db`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
        VALUES(${b.contactId}::uuid,'botpress','whatsapp','whatsapp',${randomUUID()},'{}'::jsonb) RETURNING id`;
      const [conv] = await db`INSERT INTO conversations(contact_id,channel,channel_thread_id) VALUES(${b.contactId}::uuid,'whatsapp',${thread.id}::uuid) RETURNING id`;
      const sender = createManagedOutboundSender(db, undefined, undefined, true);
      const input = (conversationId: string | undefined) => ({ workspaceId, contactId: b.contactId, conversationId, text: 'hola', authorizedEgress: null,
        idempotencyKey: `line-test:${randomUUID()}`, purpose: 'transactional' }) as Parameters<typeof sender>[0];
      expect((await sender(input(conv.id as string))).reason).not.toBe('WHATSAPP_OTHER_LINE');
      expect(isWhatsAppOperationalHold('WHATSAPP_OTHER_LINE')).toBe(true);
    });
    it('a row without conversation whose contact lives on several lines goes to the legacy owner only', async () => {
      const { a, b } = await twoLines();
      await db`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
        VALUES(${workspaceId}::uuid,${b.scope.wabaId},${b.scope.phoneNumberId},${a.sender},${a.contactId}::uuid,${a.threadId}::uuid)`;
      const owns = async (conversation: string | null, legacyOwner: boolean) =>
        (await db`SELECT studyx_private.whatsapp_line_owns(${workspaceId}::uuid,${a.contactId}::uuid,${conversation}::uuid,${a.scope.phoneNumberId}::text,${legacyOwner}::boolean) AS v`)[0].v as boolean;
      expect(await owns(null, true)).toBe(true);
      expect(await owns(null, false)).toBe(false);
      // With a conversation, the thread still resolves ownership precisely (here the thread has both lines).
      expect(await owns(a.conversationId, false)).toBe(true);
    });
    it('malformed projection keys cannot abort the claim', async () => {
      const { a } = await twoLines();
      await db`INSERT INTO sheet_projection_rows(projection_key,workspace_id,projection_type,spreadsheet_id,tab_name,row_number,payload,payload_hash)
        VALUES(${`lead:${workspaceId}:not-a-uuid`},${workspaceId}::uuid,'lead',${'bad-' + randomUUID()},'Leads',2,'{}'::jsonb,${'b'.repeat(64)}),
        (${`payment:${workspaceId}:also-bad`},${workspaceId}::uuid,'payment',${'bad2-' + randomUUID()},'Pagos',2,'{}'::jsonb,${'c'.repeat(64)})`;
      await expect(db`SELECT id FROM claim_sheet_projection_rows('w',100,120,${a.scope.phoneNumberId}::text,${true}::boolean)`).resolves.toBeDefined();
      await expect(quarantinePilotEffectQueue(db, 'projection')).resolves.toBeUndefined();
    });
    it('the retell recovery cron retries only own-line calls', async () => {
      const { a, b } = await twoLines();
      vi.stubEnv('CRON_SECRET', 'secret'); vi.stubEnv('RETELL_API_KEY', 'fixture-key');
      const ca = await call(a), cb = await call(b);
      await db`UPDATE call_sessions SET retell_recovered_at=now() WHERE id=ANY(${[ca.callId, cb.callId]}::uuid[])`;
      followupCalls.length = 0;
      const response = await retellRecovery(new Request('http://localhost/api/cron/retell-recovery', { headers: { authorization: 'Bearer secret' } }));
      expect(response.status).toBe(200);
      expect(followupCalls).toContain(ca.callId); expect(followupCalls).not.toContain(cb.callId);
    });
  });

  describe('single Meta line: behavior stays identical to origin/main', () => {
    /** One Meta line (A) serves the deployment; legacy, Telegram-like, NULL-conversation and stale-identity rows must all stay processable. */
    it('keeps processing legacy, stale-identity and NULL-conversation rows', async () => {
      const a = await line();
      selectLine(a);
      const legacyContact = await legacy();
      // Stale identity: a scoped identity whose route is not Meta-owned.
      const stale = await legacy();
      const staleScope = { workspaceId, wabaId: String(randomInt(1e6, 1e7)), phoneNumberId: String(randomInt(1e6, 1e7)) };
      await new PostgresWhatsAppRouteStore(db).create(staleScope, 'botpress');
      await db`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id,waba_id,phone_number_id,sender_id,contact_id,canonical_thread_id)
        VALUES(${workspaceId}::uuid,${staleScope.wabaId},${staleScope.phoneNumberId},${'1999' + randomInt(1e7, 1e8)},${stale.contactId}::uuid,${stale.threadId}::uuid)`;
      const owns = async (c: { contactId: string }, conversation: string | null) =>
        (await db`SELECT studyx_private.whatsapp_line_owns(${workspaceId}::uuid,${c.contactId}::uuid,${conversation}::uuid,${a.scope.phoneNumberId}::text,true) AS v`)[0].v as boolean;
      expect(await owns(a, a.conversationId)).toBe(true);
      expect(await owns(a, null)).toBe(true);
      expect(await owns(legacyContact, legacyContact.conversationId)).toBe(true);
      expect(await owns(legacyContact, null)).toBe(true);
      expect(await owns(stale, stale.conversationId)).toBe(true);
      // The workers still claim every one of them.
      const rows = [await chatFollowup(a, 1), await chatFollowup(legacyContact, 1), await chatFollowup(stale, 1)];
      const claimed = (await new PostgresChatFollowups(db).claimDue()).map(r => r.id);
      for (const id of rows) expect(claimed).toContain(id);
      // Payments without a source conversation (enrollment) from the Meta contact and from a legacy contact.
      const payment = async (contactId: string) => {
        const key = randomUUID(), code = 'OFF-' + key.slice(0, 8);
        const [o] = await db`INSERT INTO offerings(workspace_id,code,display_name,status,description,price_type,price_amount,currency,billing_interval)
          VALUES(${workspaceId}::uuid,${code},'Curso','active','Prueba','fixed',360,'USD','one_time') RETURNING id`;
        const [p] = await db`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,idempotency_key,provider_session_id,plan_code,registration_email,registration_name)
          VALUES(${workspaceId}::uuid,${contactId}::uuid,${o.id}::uuid,'360.00','USD','pending','stripe','test','payment',${key},${'cs_test_' + key},'one_time','ana@example.com','Ana') RETURNING id`;
        await db`UPDATE payments SET status='paid',paid_at=now() WHERE id=${p.id}::uuid`;
        await db`INSERT INTO fulfillment_jobs(payment_id,workspace_id) VALUES(${p.id}::uuid,${workspaceId}::uuid)`;
        return p.id as string;
      };
      for (const contactId of [a.contactId, legacyContact.contactId, stale.contactId]) {
        const id = await payment(contactId);
        const got = await db`SELECT id FROM claim_central_enrollment_jobs('w','test','2026-10-09T00:00:00Z'::timestamptz,${id}::uuid,120,${a.scope.phoneNumberId}::text,${true}::boolean)`;
        expect(got).toHaveLength(1);
      }
    });
  });
});
