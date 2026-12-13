import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { readOpenPurchasesV1 } from '@/features/payments/application/read-open-purchases';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });
beforeEach(() => { vi.stubEnv('PAYMENT_LINK_ENVIRONMENT', 'test'); });
afterEach(() => vi.unstubAllEnvs());

/** Contact with a canonical conversation, one verified source linked to it, and an unrelated conversation. */
async function fixture() {
  const slug = `open-purchases-${randomUUID()}`;
  const [w] = await db!`INSERT INTO workspaces(slug,display_name) VALUES (${slug},'Compras abiertas') RETURNING id`;
  const ws = w.id as string;
  const [c] = await db!`INSERT INTO contacts(phone,email,name,channel_origin,status) VALUES
    (${'+' + String(Math.floor(100000000000 + Math.random() * 800000000000))},'prueba@example.com','Alumno Prueba','whatsapp','prospecto') RETURNING id`;
  const contact = c.id as string;
  await db!`INSERT INTO workspace_contacts(workspace_id,contact_id,source_channel) VALUES (${ws}::uuid,${contact}::uuid,'whatsapp')`;
  const offerings: Record<string, string> = {};
  for (const [code, name] of [['excel_integral', 'Excel Integral'], ['ingles_1', 'Inglés 1'], ['redes', 'Redes']]) {
    const [o] = await db!`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval)
      VALUES (${ws}::uuid,${code},${name},'course','active','Curso','fixed',360,'USD','annual') RETURNING id`;
    offerings[code] = o.id as string;
  }
  const bot = `acct-${randomUUID()}`, integration = `int-${randomUUID()}`;
  const thread = async () => (await db!`INSERT INTO channel_threads(contact_id,provider,integration_id,channel,external_conversation_id,metadata)
    VALUES (${contact}::uuid,'botpress',${integration},'whatsapp',${randomUUID()},${db!.json({ bot_phone_number_id: bot })}) RETURNING id`)[0].id as string;
  const conversation = async (threadId?: string) => (await db!`INSERT INTO conversations(contact_id,channel,channel_thread_id)
    VALUES (${contact}::uuid,'whatsapp',${threadId ?? null}::uuid) RETURNING id`)[0].id as string;
  const sourceThread = await thread(), canonThread = await thread();
  const source = await conversation(sourceThread);
  await db!`UPDATE conversations SET status='closed' WHERE id=${source}::uuid`;
  const unrelated = await conversation(await thread());
  await db!`UPDATE conversations SET status='closed' WHERE id=${unrelated}::uuid`;
  const canonical = await conversation(canonThread);
  await db!`INSERT INTO channel_account_thread_bindings(workspace_id,contact_id,provider,integration_id,channel,bot_phone_number_id,canonical_thread_id,reason)
    VALUES (${ws}::uuid,${contact}::uuid,'botpress',${integration},'whatsapp',${bot},${canonThread}::uuid,'test')`;
  await db!`INSERT INTO channel_thread_aliases(provider,integration_id,external_conversation_id,workspace_id,contact_id,channel,bot_phone_number_id,canonical_thread_id)
    SELECT 'botpress',${integration},external_conversation_id,${ws}::uuid,${contact}::uuid,'whatsapp',${bot},${canonThread}::uuid
    FROM channel_threads WHERE id=${sourceThread}::uuid`;
  for (const id of [source, canonical]) {
    await db!`INSERT INTO conversation_sales_context_states_v1(workspace_id,contact_id,conversation_id) VALUES (${ws}::uuid,${contact}::uuid,${id}::uuid)`;
  }
  await db!`INSERT INTO conversation_history_recovery_links(workspace_id,contact_id,channel,canonical_conversation_id,source_conversation_id,reason)
    VALUES (${ws}::uuid,${contact}::uuid,'whatsapp',${canonical}::uuid,${source}::uuid,'TEST_CONTINUITY')`;
  async function payment(input: { offering: string; conversation: string | null; plan?: string | null; status?: string;
    environment?: string; amount?: string; contact_id?: string; createdAt?: string }) {
    const key = randomUUID();
    const paid = input.status === 'paid';
    const [p] = await db!`INSERT INTO payments(workspace_id,contact_id,offering_id,amount,currency,status,provider,environment,checkout_mode,
        idempotency_key,provider_session_id,plan_code,source_conversation_id,checkout_url,paid_at,created_at)
      VALUES (${ws}::uuid,${input.contact_id ?? contact}::uuid,${offerings[input.offering]}::uuid,${input.amount ?? '360.00'},'USD',${input.status ?? 'reserved'},
        'stripe',${input.environment ?? 'test'},'payment',${key},${paid || ['pending'].includes(input.status ?? '') ? `cs_test_${key}` : null},
        ${input.plan === undefined ? 'one_time' : input.plan},${input.conversation}::uuid,${`https://buy.stripe.com/test_${key}`},
        ${paid ? new Date().toISOString() : null},${input.createdAt ?? new Date().toISOString()}) RETURNING id`;
    return p.id as string;
  }
  const read = (conversation = canonical) => readOpenPurchasesV1({ workspace_slug: slug, contact_id: contact, conversation_id: conversation }, db!);
  return { ws, contact, offerings, source, canonical, unrelated, payment, read };
}

run('readOpenPurchasesV1', () => {
  it('returns an unpaid purchase of the current conversation without any checkout URL', async () => {
    const f = await fixture();
    await f.payment({ offering: 'excel_integral', conversation: f.canonical });
    const purchases = await f.read();
    expect(purchases).toEqual([{ offering_code: 'excel_integral', offering_name: 'Excel Integral', plan_code: 'one_time',
      status: 'reserved', environment: 'test', link_delivered_at: null, paid_at: null }]);
    expect(JSON.stringify(purchases)).not.toMatch(/https?:|buy\.stripe/u);
  });

  it('includes a purchase made in a verified linked source conversation', async () => {
    const f = await fixture();
    await f.payment({ offering: 'excel_integral', conversation: f.source });
    expect((await f.read()).map(p => p.offering_code)).toEqual(['excel_integral']);
  });

  it('excludes a purchase from a conversation outside the sale family', async () => {
    const f = await fixture();
    await f.payment({ offering: 'ingles_1', conversation: f.unrelated });
    await f.payment({ offering: 'redes', conversation: null });
    expect(await f.read()).toEqual([]);
  });

  it('excludes another environment, other contacts and the verification link', async () => {
    const f = await fixture();
    await f.payment({ offering: 'ingles_1', conversation: f.canonical, environment: 'live' });
    const [other] = await db!`INSERT INTO contacts(phone,email,name,channel_origin,status) VALUES
      (${'+' + String(Math.floor(100000000000 + Math.random() * 800000000000))},'otro@example.com','Otro','whatsapp','prospecto') RETURNING id`;
    await f.payment({ offering: 'redes', conversation: f.canonical, contact_id: other.id });
    await f.payment({ offering: 'redes', conversation: f.canonical, plan: null, amount: '0.50' });
    expect(await f.read()).toEqual([]);
  });

  it('does not filter by environment when none is configured', async () => {
    const f = await fixture();
    vi.stubEnv('PAYMENT_LINK_ENVIRONMENT', '');
    delete process.env.PAYMENT_LINK_ENVIRONMENT;
    await f.payment({ offering: 'ingles_1', conversation: f.canonical, environment: 'live' });
    expect((await f.read()).map(p => p.environment)).toEqual(['live']);
  });

  it('keeps only open statuses and shows the paid one with its paid_at', async () => {
    const f = await fixture();
    await f.payment({ offering: 'ingles_1', conversation: f.canonical, status: 'pending', plan: 'monthly_12' });
    await f.payment({ offering: 'redes', conversation: f.canonical, status: 'paid', plan: 'monthly_6' });
    const purchases = await f.read();
    expect(purchases.map(p => [p.offering_code, p.status]).sort()).toEqual([['ingles_1', 'pending'], ['redes', 'paid']]);
    expect(purchases.find(p => p.status === 'paid')!.paid_at).toEqual(expect.any(String));
    expect(purchases.find(p => p.status === 'pending')!.plan_code).toBe('monthly_12');
  });

  it('excludes a superseded purchase', async () => {
    const f = await fixture();
    const id = await f.payment({ offering: 'excel_integral', conversation: f.canonical });
    const [turn] = await db!`INSERT INTO messages(conversation_id,contact_id,direction,content)
      VALUES (${f.canonical}::uuid,${f.contact}::uuid,'inbound','mejor otro curso') RETURNING id`;
    await db!`INSERT INTO payment_intent_supersessions(payment_id,workspace_id,contact_id,conversation_id,original_offering_id,replacement_offering_id,source_turn_id,reason)
      VALUES (${id}::uuid,${f.ws}::uuid,${f.contact}::uuid,${f.canonical}::uuid,${f.offerings.excel_integral}::uuid,NULL,${turn.id}::uuid,'COURSE_CHANGED')`;
    expect(await f.read()).toEqual([]);
  });

  it('is bounded to the three most recent purchases, newest first', async () => {
    const f = await fixture();
    const day = (n: number) => new Date(Date.UTC(2026, 11, n)).toISOString();
    for (let n = 1; n <= 4; n++) await f.payment({ offering: n % 2 ? 'ingles_1' : 'redes', conversation: f.canonical, plan: 'monthly_6',
      status: n === 3 ? 'pending' : 'reserved', createdAt: day(n) });
    const purchases = await f.read();
    expect(purchases).toHaveLength(3);
    expect(purchases.map(p => p.status)).toEqual(['reserved', 'pending', 'reserved']);
  });
});
