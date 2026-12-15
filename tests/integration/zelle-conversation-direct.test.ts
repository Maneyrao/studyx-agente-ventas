import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { stubWhatsAppPilotFixture } from '../helpers/whatsapp-pilot-fixture';
import { sql } from '@/lib/db/orchestrator';
import { drainWhatsAppInbox } from '@/features/messaging/application/drain-whatsapp-inbox';
import { processCapture, processStatus } from '@/features/messaging/application/run-whatsapp-direct-job';
import { PostgresWhatsAppInboxJobs } from '@/features/messaging/adapters/postgres-whatsapp-inbox-jobs';
import { PostgresWhatsAppRouteStore } from '@/features/messaging/adapters/postgres-whatsapp-route-store';
import { captureWhatsAppWebhookBatch } from '@/features/messaging/adapters/postgres-whatsapp-webhook-inbox';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await db?.end(); await sql.end(); });

run('Zelle conversation through real capture, drain and decision commit', () => {
  it('delivers fixed instructions once, resends the same payment and records a receipt as unverified evidence', async () => {
    await db!`UPDATE zelle_payment_claims SET notified_at=now() WHERE notified_at IS NULL`;
    const slug = `zelle-direct-${randomUUID()}`;
    const account = { businessAccountId: String(randomInt(100000,999999)), phoneNumberId: String(randomInt(100000,999999)) };
    const sender = `1512${randomInt(10000000,99999999)}`;
    const [workspace] = await db!`INSERT INTO workspaces(slug,display_name,metadata) VALUES(${slug},'Zelle direct',
      ${db!.json({ payment_options: [{code:'monthly_12',currency:'USD',total_amount:'360.00',installments:12,installment_amount:'30.00',payment_link:'https://buy.stripe.com/test_12'},
        {code:'monthly_6',currency:'USD',total_amount:'360.00',installments:6,installment_amount:'60.00',payment_link:'https://buy.stripe.com/test_6'},
        { code: 'one_time',currency:'USD',total_amount:'360.00',installments:1,installment_amount:'360.00',payment_link:'https://buy.stripe.com/test_local' }] })}) RETURNING id`;
    for (const [key,value] of Object.entries({ BUSINESS_WORKSPACE_SLUG:slug, STUDYX_WHATSAPP_DIRECT_ENABLED:'true',
      AGENT_A_BRAIN_V1_ENABLED:'true', AGENT_A_BRAIN_V1_SHADOW:'false', AGENT_A_PLANNERLESS_V2:'true',
      AGENT_A_ADVISOR_NAME:'Emma', ORCHESTRATOR_API_KEY:'fixture', ORCHESTRATOR_KEY_ID:'fixture', STUDYX_SIGNING_SECRET:'fixture',
      CRON_SECRET:'fixture', DEEPSEEK_API_KEY:'fixture', WHATSAPP_CLOUD_ACCESS_TOKEN:'fixture', WHATSAPP_CLOUD_GRAPH_API_VERSION:'v22.0',
      WHATSAPP_CLOUD_PHONE_NUMBER_ID:account.phoneNumberId, WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:account.businessAccountId,
      PAYMENT_LINK_12M:'https://buy.stripe.com/test_local12', PAYMENT_LINK_6M:'https://buy.stripe.com/test_local6',
      PAYMENT_LINK_ENVIRONMENT:'test', PAYMENT_LINK_CONTADO:'https://buy.stripe.com/test_local',
      STUDYX_ZELLE_ENABLED:'true', ZELLE_CONFIRM_SECRET:'local-only', RESEND_API_KEY:'local-only',
      ZELLE_NOTIFY_EMAIL:'ops@example.test', ZELLE_NOTIFY_FROM:'zelle@example.test', ZELLE_CONFIRM_BASE_URL:'https://confirm.example.test' })) vi.stubEnv(key,value);
    vi.stubEnv('GEMINI_API_KEY',undefined);
    await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES(${workspace.id}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','annual')`;
    const scope = { workspaceId:workspace.id as string,wabaId:account.businessAccountId,phoneNumberId:account.phoneNumberId };
    await new PostgresWhatsAppRouteStore(db!).create(scope,'meta');
    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','payment','projection']);
    let selectionId = '';
    let text = 'Soy Ana Paz y mi correo es ana@example.test';
    const sends: string[] = [];
    let emailCount = 0;
    vi.stubGlobal('fetch',vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (url.href === 'https://api.deepseek.com/responses') {
        const [current] = await db!`SELECT m.id,m.contact_id,m.conversation_id FROM messages m JOIN contacts c ON c.id=m.contact_id WHERE c.phone=${'+'+sender} AND m.direction='inbound' ORDER BY m.created_at DESC LIMIT 1`;
        if (text === 'Quiero pagar por Zelle') selectionId = current.id;
        const intakeTurn = text.startsWith('Soy');
        const proposal = { schema_version:1,
          move:{schema_version:1,move:intakeTurn?'provide_contact_details':text.startsWith('Ya')?'report_payment':'request_payment_link',secondary_moves:[],vetoes:[],confidence:1},
          response:{messages:[intakeTurn?'Confirma si tus datos son correctos: Ana Paz, ana@example.test.':text.startsWith('Ya')?'Gracias por avisar. El pago queda pendiente de verificación.':'Te comparto las instrucciones por este chat.'],call_offer:null},
          proposed_action:intakeTurn || text.startsWith('Ya')?{type:'none'}:{type:'send_zelle_instructions',offering_code:'ingles_1',payment_plan:'one_time',channel_selection:{source_message_id:selectionId,source_quote:'Quiero pagar por Zelle'}},
          course_mentions:[],profile_updates:intakeTurn?[{field:'nombre',value:'Ana',operation:'set',source_message_id:current.id,source_quote:'Ana'},
            {field:'apellido',value:'Paz',operation:'set',source_message_id:current.id,source_quote:'Paz'},
            {field:'correo',value:'ana@example.test',operation:'set',source_message_id:current.id,source_quote:'ana@example.test'}]:[],profile_requests:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],repair_of:null };
        return Response.json({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(proposal)}]}]});
      }
      if (url.hostname === 'graph.facebook.com' && url.pathname.endsWith('/messages')) {
        const body = JSON.parse(String(init?.body));
        if (body.typing_indicator) return Response.json({success:true});
        sends.push(body.text?.body ?? '');
        return Response.json({messages:[{id:`wamid.local.${randomUUID()}`}]});
      }
      if (url.hostname === 'api.resend.com') { emailCount++; return Response.json({id:'local-email'}); }
      throw new Error(`UNEXPECTED_EXTERNAL_TRANSPORT:${url.hostname}`);
    }));
    async function capture(body: string) {
      const messageId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(slug,account,[{kind:'message',message_id:messageId,status:'',occurred_at:new Date().toISOString(),
        payload:{message:{id:messageId,from:sender,type:'text',text:{body}}}}],db!);
      const [row] = await db!`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${messageId}`;
      return row.id as string;
    }
    const drain = () => drainWhatsAppInbox({enabled:true,jobs:new PostgresWhatsAppInboxJobs(db!,scope),workerId:'zelle-local',deadlineMs:45000,processCapture,processStatus});
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    const [intake] = await db!`SELECT c.id AS contact_id,m.conversation_id FROM contacts c JOIN messages m ON m.contact_id=c.id
      WHERE c.phone=${'+'+sender} AND m.direction='inbound' ORDER BY m.created_at DESC LIMIT 1`;
    await db!`UPDATE conversation_sales_context_states_v1 SET selected_offering_code='ingles_1',selected_payment_plan='one_time',stage='plan_selected',awaiting_reply='payment_confirmation'
      WHERE workspace_id=${workspace.id}::uuid AND contact_id=${intake.contact_id}::uuid AND conversation_id=${intake.conversation_id}::uuid`;
    text = 'Quiero pagar por Zelle';
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    const [payment] = await db!`SELECT id,status,provider,amount::text FROM payments WHERE contact_id=${intake.contact_id}::uuid`;
    expect(payment).toMatchObject({provider:'zelle',status:'reserved',amount:'360.00'});
    expect(sends.join('\n')).toContain('info@studyxacademia.com');
    expect(sends.join('\n')).toContain('USD 360');
    expect(sends.join('\n')).not.toContain('buy.stripe.com');
    text = 'Reenvíame las instrucciones para pagar';
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    expect(await db!`SELECT id FROM payments WHERE contact_id=${intake.contact_id}::uuid`).toHaveLength(1);
    text = 'Ya envié la transferencia por Zelle';
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    const [claim] = await db!`SELECT status,audit FROM zelle_payment_claims WHERE payment_id=${payment.id}::uuid`;
    expect(claim.status).toBe('customer_reported');
    expect(claim.audit.some((entry: {source_message_id?: string}) => entry.source_message_id)).toBe(true);
    expect((await db!`SELECT status FROM payments WHERE id=${payment.id}::uuid`)[0].status).toBe('reserved');
    expect(await db!`SELECT id FROM fulfillment_jobs WHERE payment_id=${payment.id}::uuid`).toHaveLength(0);
    expect(emailCount).toBe(1);
    const instructionsBeforeRevocation = sends.filter(message => message.includes('info@studyxacademia.com')).length;
    text = 'No prefiero Zelle';
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    expect(sends.filter(message => message.includes('info@studyxacademia.com'))).toHaveLength(instructionsBeforeRevocation);
    expect(await db!`SELECT id FROM payments WHERE contact_id=${intake.contact_id}::uuid`).toHaveLength(1);
    expect(sends.join('\n')).not.toContain('buy.stripe.com');

    stubWhatsAppPilotFixture(scope,'+'+sender,['turn','message','projection']);
    text = 'Quiero pagar por Zelle';
    await capture(text);
    expect(await drain()).toMatchObject({failed:0});
    expect(sends.filter(message => message.includes('info@studyxacademia.com'))).toHaveLength(instructionsBeforeRevocation);
  },120000);
});
