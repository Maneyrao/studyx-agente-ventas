/**
 * Exports the real 11-13 Dec conversations (direct WhatsApp channel) to .eval/fixtures.
 *
 *   EXPORT_DATABASE_URL=... npx tsx scripts/export-conversations-readonly.mts \
 *     --exclude-phone-suffix 4497 [--out .eval/fixtures/charlas-11-13dic.json]
 *
 * Only EXPORT_DATABASE_URL is read (never DATABASE_URL, never .env files). The URL is never printed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import postgres from 'postgres';
import { exportConversationsReadOnly } from './lib/conversation-export';

function parse(argv: string[]) {
  const excludePhoneSuffixes: string[] = [];
  let out = '.eval/fixtures/charlas-11-13dic.json';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--exclude-phone-suffix') excludePhoneSuffixes.push(argv[++i] ?? '');
    else if (argv[i] === '--out') out = argv[++i] ?? out;
    else throw new Error(`Argumento desconocido: ${argv[i]}`);
  }
  return { excludePhoneSuffixes, out };
}

async function main() {
  const url = process.env.EXPORT_DATABASE_URL?.trim();
  if (!url) throw new Error('EXPORT_DATABASE_URL es obligatoria (no se usa DATABASE_URL ni .env).');
  const { excludePhoneSuffixes, out } = parse(process.argv.slice(2));
  const target = resolve(out);
  if (!target.startsWith(`${resolve('.eval')}/`)) throw new Error('EXPORT_OUTPUT_MUST_STAY_IN_EVAL');
  const sql = postgres(url, { max: 1, connect_timeout: 15, idle_timeout: 5 });
  try {
    const fixture = await exportConversationsReadOnly(sql, { excludePhoneSuffixes });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);
    const messages = fixture.conversations.reduce((n, c) => n + c.messages.length, 0);
    console.info(`Exportadas ${fixture.conversations.length} conversaciones, ${messages} mensajes -> ${target}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `EXPORT_FAILED:${error.name}` : 'EXPORT_FAILED');
  process.exit(1);
});
