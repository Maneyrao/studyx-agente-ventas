import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { inspectLocalTestDatabaseUrl, openLocalTestDatabase } from '../helpers/db';

describe.skipIf(!inspectLocalTestDatabaseUrl(process.env.TEST_DATABASE_URL).allowed)('review SQL boundary', () => {
  it('reads only verified StudyX chats, masks passwords and only inserts isolated notes', async () => {
    const db = openLocalTestDatabase();
    const rollback = new Error('ROLLBACK_REVIEW_FIXTURE');
    try {
      await expect(db.begin(async (tx) => {
        const [studyx] = await tx`INSERT INTO workspaces (slug, display_name) VALUES ('studyx', 'StudyX')
          ON CONFLICT (slug) DO UPDATE SET slug = excluded.slug RETURNING id`;
        const [other] = await tx`INSERT INTO workspaces (slug, display_name)
          VALUES (${`review-fixture-${randomUUID()}`}, 'Another business') RETURNING id`;
        const [contact] = await tx`INSERT INTO contacts (phone, name, channel_origin)
          VALUES (${`+99${randomUUID().replace(/[^0-9]/gu, '').slice(0, 12)}`}, 'Contacto de prueba', 'whatsapp') RETURNING id`;
        await tx`INSERT INTO workspace_contacts (workspace_id, contact_id)
          VALUES (${studyx.id}, ${contact.id}), (${other.id}, ${contact.id})`;
        const good = randomUUID(), unrelated = randomUUID(), ambiguous = randomUUID(), unbound = randomUUID();
        await tx`INSERT INTO conversations (id, contact_id, channel, status) VALUES
          (${good}, ${contact.id}, 'whatsapp', 'closed'), (${unrelated}, ${contact.id}, 'whatsapp', 'closed'),
          (${ambiguous}, ${contact.id}, 'whatsapp', 'closed'), (${unbound}, ${contact.id}, 'whatsapp', 'closed')`;
        await tx`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id) VALUES
          (${studyx.id}, ${good}, ${contact.id}), (${other.id}, ${unrelated}, ${contact.id}),
          (${studyx.id}, ${ambiguous}, ${contact.id}), (${other.id}, ${ambiguous}, ${contact.id})`;
        const safe = randomUUID(), secret = randomUUID(), inaccessible = randomUUID(), author = randomUUID();
        await tx`INSERT INTO messages (id, conversation_id, contact_id, direction, content) VALUES
          (${safe}, ${good}, ${contact.id}, 'inbound', 'Quiero información.'),
          (${secret}, ${good}, ${contact.id}, 'outbound', '📌 CONTRASEÑA: no-exponer'),
          (${inaccessible}, ${unrelated}, ${contact.id}, 'inbound', 'Otro negocio.')`;
        await tx`SET LOCAL ROLE studyx_review_role`;
        const chats = await tx`SELECT id FROM studyx_review.conversations
          WHERE id IN (${good}, ${unrelated}, ${ambiguous}, ${unbound})`;
        expect(chats).toEqual([{ id: good }]);
        const messages = await tx`SELECT id, content FROM studyx_review.messages WHERE conversation_id = ${good}`;
        expect(messages).toEqual(expect.arrayContaining([
          { id: safe, content: 'Quiero información.' },
          { id: secret, content: '[Mensaje reservado por contener datos de acceso]' },
        ]));
        await expect(tx.savepoint(sp => sp`SELECT content FROM public.messages`)).rejects.toMatchObject({ code: '42501' });
        const note = randomUUID();
        const insert = (id: string, workspace: string, chat: string, message: string) => tx.savepoint(sp => sp`
          INSERT INTO studyx_review.notes (id, workspace_id, conversation_id, message_id, author_id, author_name, body)
          VALUES (${id}, ${workspace}, ${chat}, ${message}, ${author}, 'Gabi', 'Revisar este mensaje.')
        `);
        await expect(insert(randomUUID(), other.id, unrelated, inaccessible)).rejects.toMatchObject({ code: '42501' });
        await expect(insert(randomUUID(), studyx.id, good, inaccessible)).rejects.toMatchObject({ code: '42501' });
        await insert(note, studyx.id, good, safe);
        expect(await tx`SELECT id, author_id, message_id FROM studyx_review.notes WHERE id = ${note}`)
          .toEqual([{ id: note, author_id: author, message_id: safe }]);
        await expect(tx.savepoint(sp => sp`DELETE FROM studyx_review.notes WHERE id = ${note}`))
          .rejects.toMatchObject({ code: '42501' });
        await tx`RESET ROLE`;
        expect(await tx`SELECT count(*)::int AS count FROM messages WHERE conversation_id = ${good}`)
          .toEqual([{ count: 2 }]);
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      await db.end();
    }
  });

  it('keeps team ratings separate from confirmed live purchases in the exact chat', async () => {
    const db = openLocalTestDatabase();
    const rollback = new Error('ROLLBACK_REVIEW_RATINGS');
    try {
      await expect(db.begin(async (tx) => {
        const [studyx] = await tx`INSERT INTO workspaces (slug, display_name) VALUES ('studyx', 'StudyX')
          ON CONFLICT (slug) DO UPDATE SET slug = excluded.slug RETURNING id`;
        const [contact] = await tx`INSERT INTO contacts (phone, channel_origin)
          VALUES (${`+99${randomUUID().replace(/[^0-9]/gu, '').slice(0, 12)}`}, 'whatsapp') RETURNING id`;
        await tx`INSERT INTO workspace_contacts (workspace_id, contact_id) VALUES (${studyx.id}, ${contact.id})`;
        const [offering] = await tx`INSERT INTO offerings (workspace_id, code, display_name, description, price_amount, currency)
          VALUES (${studyx.id}, ${`review-fixture-${randomUUID()}`}, 'Sample course', 'Test only', 360, 'USD') RETURNING id`;
        const paid = randomUUID(), sandbox = randomUUID(), refunded = randomUUID(), reserved = randomUUID();
        const verification = randomUUID(), superseded = randomUUID(), unrelated = randomUUID();
        for (const id of [paid, sandbox, refunded, reserved, verification, superseded, unrelated]) {
          await tx`INSERT INTO conversations (id, contact_id, channel, status)
            VALUES (${id}, ${contact.id}, 'whatsapp', 'closed')`;
          if (id !== unrelated) await tx`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
            VALUES (${studyx.id}, ${id}, ${contact.id})`;
        }
        for (const [chat, status, environment, amount] of [
          [paid, 'paid', 'live', 360], [sandbox, 'paid', 'test', 360], [refunded, 'refunded', 'live', 360],
          [reserved, 'reserved', 'live', 360], [verification, 'paid', 'live', 0.5],
          [superseded, 'pending', 'live', 360],
        ] as const) {
          await tx`INSERT INTO payments (workspace_id, contact_id, offering_id, source_conversation_id,
              amount, currency, status, paid_at, provider, environment, checkout_mode, idempotency_key)
            VALUES (${studyx.id}, ${contact.id}, ${offering.id}, ${chat}, ${amount}, 'USD', ${status},
              CASE WHEN ${status} IN ('paid', 'refunded') THEN now() END, 'stripe', ${environment}, 'payment', ${randomUUID()})`;
        }
        const [turn] = await tx`INSERT INTO messages (conversation_id, contact_id, direction, content)
          VALUES (${superseded}, ${contact.id}, 'inbound', 'Cambié de curso.') RETURNING id`;
        await tx`INSERT INTO payment_intent_supersessions (payment_id, workspace_id, contact_id, conversation_id,
          original_offering_id, source_turn_id)
          SELECT id, workspace_id, contact_id, source_conversation_id, offering_id, ${turn.id}
          FROM payments WHERE source_conversation_id = ${superseded}`;
        await tx`UPDATE payments SET status = 'paid', paid_at = now() WHERE source_conversation_id = ${superseded}`;
        await tx`SET LOCAL ROLE studyx_review_role`;
        const ratedBy = randomUUID();
        const rate = (chat: string, value: string) => tx.savepoint(sp => sp`
          INSERT INTO studyx_review.ratings (id, workspace_id, conversation_id, rating, author_id, author_name)
          VALUES (${randomUUID()}, ${studyx.id}, ${chat}, ${value}, ${ratedBy}, 'Gabi')
        `);
        await expect(rate(unrelated, 'positive')).rejects.toMatchObject({ code: '42501' });
        await expect(rate(paid, 'paid')).rejects.toMatchObject({ code: '23514' });
        await rate(paid, 'negative');
        await rate(sandbox, 'positive');
        await rate(refunded, 'neutral');
        await rate(refunded, 'unrated');
        const actual = await tx`SELECT id, purchased, rating, rated_by FROM studyx_review.conversation_index
          WHERE id IN (${paid}, ${sandbox}, ${refunded}, ${reserved}, ${verification}, ${superseded}, ${unrelated})`;
        expect(actual).toHaveLength(6);
        expect(actual).toEqual(expect.arrayContaining([
          { id: paid, purchased: true, rating: 'negative', rated_by: 'Gabi' },
          { id: sandbox, purchased: false, rating: 'positive', rated_by: 'Gabi' },
          { id: refunded, purchased: false, rating: null, rated_by: null },
          { id: reserved, purchased: false, rating: null, rated_by: null },
          { id: verification, purchased: false, rating: null, rated_by: null },
          { id: superseded, purchased: false, rating: null, rated_by: null },
        ]));
        expect(await tx`SELECT count(*)::int AS count FROM studyx_review.ratings WHERE conversation_id = ${refunded}`)
          .toEqual([{ count: 2 }]);
        await expect(tx.savepoint(sp => sp`SELECT status FROM public.payments`)).rejects.toMatchObject({ code: '42501' });
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      await db.end();
    }
  });

  it('derives the conversation outcome from payments and message silence', async () => {
    const db = openLocalTestDatabase();
    const rollback = new Error('ROLLBACK_REVIEW_OUTCOME');
    try {
      await expect(db.begin(async (tx) => {
        const [studyx] = await tx`INSERT INTO workspaces (slug, display_name) VALUES ('studyx', 'StudyX')
          ON CONFLICT (slug) DO UPDATE SET slug = excluded.slug RETURNING id`;
        const [contact] = await tx`INSERT INTO contacts (phone, channel_origin)
          VALUES (${`+99${randomUUID().replace(/[^0-9]/gu, '').slice(0, 12)}`}, 'whatsapp') RETURNING id`;
        await tx`INSERT INTO workspace_contacts (workspace_id, contact_id) VALUES (${studyx.id}, ${contact.id})`;
        const [offering] = await tx`INSERT INTO offerings (workspace_id, code, display_name, description, price_amount, currency)
          VALUES (${studyx.id}, ${`review-fixture-${randomUUID()}`}, 'Sample course', 'Test only', 360, 'USD') RETURNING id`;
        const chat = async () => {
          const id = randomUUID();
          await tx`INSERT INTO conversations (id, contact_id, channel, status) VALUES (${id}, ${contact.id}, 'whatsapp', 'closed')`;
          await tx`INSERT INTO conversation_sales_context_states_v1 (workspace_id, conversation_id, contact_id)
            VALUES (${studyx.id}, ${id}, ${contact.id})`;
          return id;
        };
        const message = (id: string, direction: string, ago: string) => tx`
          INSERT INTO messages (conversation_id, contact_id, direction, content, created_at)
          VALUES (${id}, ${contact.id}, ${direction}, 'texto', now() - ${ago}::interval)`;
        const payment = (id: string, status: string, ago: string, expired = false) => tx`
          INSERT INTO payments (workspace_id, contact_id, offering_id, source_conversation_id, amount, currency, status,
            paid_at, checkout_expires_at, created_at, provider, environment, checkout_mode, idempotency_key)
          VALUES (${studyx.id}, ${contact.id}, ${offering.id}, ${id}, 360, 'USD', ${status},
            CASE WHEN ${status} IN ('paid', 'refunded') THEN now() END,
            now() + ${expired ? '-1 day' : '1 day'}::interval, now() - ${ago}::interval,
            'stripe', 'live', 'payment', ${randomUUID()})`;
        const bought = await chat(), expiredLink = await chat(), silent = await chat(), active = await chat();
        const retried = await chat(), neverAnswered = await chat();
        await message(bought, 'inbound', '6 days');
        await payment(bought, 'paid', '5 days');
        await message(expiredLink, 'inbound', '6 days');
        await payment(expiredLink, 'pending', '5 days', true);
        await message(silent, 'inbound', '5 days');
        await message(silent, 'outbound', '4 days');
        await message(active, 'inbound', '1 hour');
        // A failed attempt followed by a new pending one is still in progress, not a lost sale.
        await message(retried, 'inbound', '1 hour');
        await payment(retried, 'failed', '3 hours');
        await payment(retried, 'pending', '1 hour');
        await message(neverAnswered, 'outbound', '4 days');
        await tx`SET LOCAL ROLE studyx_review_role`;
        const rows = await tx`SELECT id, outcome, outcome_detail FROM studyx_review.conversation_index
          WHERE id IN (${bought}, ${expiredLink}, ${silent}, ${active}, ${retried}, ${neverAnswered})`;
        expect(rows).toHaveLength(6);
        expect(rows).toEqual(expect.arrayContaining([
          { id: bought, outcome: 'compro', outcome_detail: null },
          { id: expiredLink, outcome: 'venta_caida', outcome_detail: 'link_vencido' },
          { id: silent, outcome: 'sin_respuesta', outcome_detail: null },
          { id: active, outcome: 'en_curso', outcome_detail: null },
          { id: retried, outcome: 'en_curso', outcome_detail: null },
          { id: neverAnswered, outcome: 'sin_respuesta', outcome_detail: null },
        ]));
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      await db.end();
    }
  });
});
