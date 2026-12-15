import { ensureAgentOwnedContactProfileV1 } from '@/lib/repositories/contact-profile.repository';
import { randomInt, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportAbortError, exportConversationsReadOnly } from '../../scripts/lib/conversation-export';
import { inspectLocalTestDatabaseUrl } from '../helpers/db';

const database = inspectLocalTestDatabaseUrl(process.env.TEST_DATABASE_URL);
const run = database.allowed ? describe : describe.skip;

run('read-only conversation export (synthetic data, local cluster only)', () => {
  let db: postgres.Sql;
  const tag = randomUUID().slice(0, 6);
  const base = String(randomInt(1000, 9999)); // unique per run: contacts.phone is UNIQUE
  const phones = { a: `+1555${base}6472`, b: `+1555${base}4497`, c: `+1555${base}9439` };
  const ids: Record<string, string> = {};

  async function seed(key: 'a' | 'b' | 'c', provider: string, rows: [string, string, string][]) {
    const [contact] = await db`INSERT INTO contacts(phone, channel_origin, name) VALUES(${phones[key]}, 'whatsapp', 'María Testperfil') RETURNING id`;
    await ensureAgentOwnedContactProfileV1(contact.id, db);
    await db`UPDATE contacts SET contact_profile_v1=jsonb_set(contact_profile_v1,'{fields,apellido,value}',to_jsonb('Galván'::text)) WHERE id=${contact.id}`;
    const [thread] = await db`INSERT INTO channel_threads(contact_id, provider, integration_id, channel, external_conversation_id)
      VALUES(${contact.id}, ${provider}, ${`int-${tag}-${key}`}, 'whatsapp', ${`ext-${tag}-${key}`}) RETURNING id`;
    const [conversation] = await db`INSERT INTO conversations(contact_id, channel, channel_thread_id)
      VALUES(${contact.id}, 'whatsapp', ${thread.id}) RETURNING id`;
    ids[key] = conversation.id;
    for (const [direction, content, at] of rows) {
      await db`INSERT INTO messages(conversation_id, contact_id, direction, content, created_at)
        VALUES(${conversation.id}, ${contact.id}, ${direction}, ${content}, ${at}::timestamptz)`;
    }
  }

  const counts = async () => {
    const [r] = await db`SELECT (SELECT count(*) FROM messages) AS m, (SELECT count(*) FROM conversations) AS c, (SELECT count(*) FROM contacts) AS k`;
    return `${r.m}/${r.c}/${r.k}`;
  };

  beforeAll(async () => {
    db = postgres((database as { url: string }).url, { max: 2 });
    await seed('a', 'whatsapp_cloud', [
      ['inbound', `export-${tag}: Soy María Testperfil Galván, mi cel es +1 (305) 555-0199 y mi mail ana@example.com`, '2026-12-11T15:00:00Z'],
      ['outbound', 'Escribinos al +17869164378 o a info@studyxacademia.com', '2026-12-11T15:01:00Z'],
      ['outbound', 'Tu contraseña es SecretoQueNoSale!', '2026-12-11T15:02:00Z'],
      ['inbound', 'fuera de ventana', '2026-12-14T15:00:00Z'],
    ]);
    await seed('b', 'whatsapp_cloud', [['inbound', 'telefono de prueba', '2026-12-12T15:00:00Z']]);
    await seed('c', 'botpress', [['inbound', 'otro canal', '2026-12-12T15:00:00Z']]);
  });
  afterAll(async () => { await db?.end(); });

  it('exports only direct-channel conversations in the window, masks PII, excludes test phones, writes nothing', async () => {
    const before = await counts();
    const fixture = await exportConversationsReadOnly(db, {
      excludePhoneSuffixes: ['4497'], now: () => new Date('2026-12-15T00:00:00Z'),
    });
    expect(await counts()).toBe(before);
    // The cluster may hold rows from earlier runs: look only at this run's conversations.
    const mine = fixture.conversations.filter(c => c.messages.some(message => message.text.includes(`export-${tag}`)));
    expect(mine).toHaveLength(1);
    expect(mine[0].id).not.toContain(ids.a.slice(0, 8));
    expect(fixture).toMatchObject({ source: 'real_export', privacy_review: 'required' });
    const [conversation] = mine;
    expect(conversation.telefono_final).toBeUndefined();
    expect(conversation.messages.map((m) => m.direction)).toEqual(['inbound', 'outbound', 'outbound']);
    const [inbound, outbound] = conversation.messages;
    expect(inbound.text).toContain('[TEL]');
    expect(inbound.text).toContain('[EMAIL]');
    expect(inbound.text).not.toMatch(/555-0199|ana@example|María|Testperfil|Galván/u);
    expect(JSON.stringify(conversation)).not.toContain('SecretoQueNoSale');
    expect(conversation.messages[2].text).toBe('[CREDENTIAL_CONTENT_REDACTED]');
    expect(outbound.text).toContain('+17869164378');
    expect(outbound.text).toContain('info@studyxacademia.com');
    expect(inbound.message_type).toBe('text');
  });

  it('refuses to write inside the export transaction', async () => {
    await expect(db.begin('read only', async (tx) => {
      await tx`INSERT INTO contacts(phone, channel_origin) VALUES('+15559990000', 'whatsapp')`;
    })).rejects.toThrow(/read-only/iu);
  });

  it('aborts before any SELECT when the server does not confirm read-only', async () => {
    const seen: string[] = [];
    const fake = {
      begin: async (_mode: string, fn: (tx: unknown) => Promise<unknown>) => {
        const tx = async (strings: TemplateStringsArray) => {
          const text = strings.join('?');
          seen.push(text);
          if (/SHOW transaction_read_only/u.test(text)) return [{ transaction_read_only: 'off' }];
          return [];
        };
        return fn(tx);
      },
    } as unknown as postgres.Sql;
    await expect(exportConversationsReadOnly(fake, { excludePhoneSuffixes: [] })).rejects.toThrow(ExportAbortError);
    expect(seen.some((q) => /FROM conversations|SELECT c\.id/u.test(q))).toBe(false);
  });
});
