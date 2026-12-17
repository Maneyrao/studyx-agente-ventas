/**
 * Piloto 7602 — normaliza los importes de workspaces.metadata.payment_options
 * al contrato de readStudyxPaymentOptions (cadenas decimales exactas).
 *
 * Sólo el Supabase propio del piloto (ref ewahsiuyrzsyatqaemer, usuario dueño).
 * Por defecto simula: valida, calcula el valor nuevo, comprueba que el lector real
 * devuelve los tres planes y revierte. Con --apply confirma en una transacción
 * con bloqueo de fila y comparación exacta del valor previo (concurrencia).
 * Con --restore <respaldo.json> vuelve al valor anterior sólo si el actual es el
 * que escribió este script.
 *
 * Nunca imprime enlaces: sólo códigos, importes y huellas sha256.
 *
 *   PILOT7602_OWNER_DATABASE_URL=… PILOT7602_DB_CA=/ruta/supabase.crt \
 *   PILOT7602_EXPECTED_LINKS=/ruta/aplicables.json \
 *   npx tsx scripts/piloto-7602/normalize-payment-options.ts [--apply | --restore archivo] --backup-dir DIR
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { readStudyxPaymentOptions } from '../../src/features/orchestration/domain/business-context';

const PILOT_REF = 'ewahsiuyrzsyatqaemer';
const PILOT_HOST = 'aws-2-us-east-1.pooler.supabase.com';
const WORKSPACE_ID = 'b0000000-0000-4000-8000-000000000001';
const EXPECTED = {
  monthly_12: { installments: 12, installment_amount: '30.00', link_env: 'PAYMENT_LINK_SANDBOX_12M' },
  monthly_6: { installments: 6, installment_amount: '60.00', link_env: 'PAYMENT_LINK_SANDBOX_6M' },
  one_time: { installments: 1, installment_amount: '360.00', link_env: 'PAYMENT_LINK_SANDBOX_CONTADO' },
} as const;
const TOTAL = '360.00';
const TEST_LINK = /^https:\/\/buy\.stripe\.com\/test_[A-Za-z0-9]+$/;

type Option = Record<string, unknown>;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** Mismo valor monetario, como número o como cadena decimal exacta. */
function sameAmount(raw: unknown, expected: string): boolean {
  if (typeof raw === 'string') return raw === expected;
  // Igualdad exacta: 30.004 no es 30.00 (nunca redondear).
  return typeof raw === 'number' && Number.isFinite(raw) && raw === Number(expected);
}

export function normalizePaymentOptions(current: unknown, expectedLinks?: Record<string, string>): Option[] {
  if (!Array.isArray(current) || current.length !== 3) throw new Error('PAYMENT_OPTIONS_SHAPE');
  const codes = new Set<string>();
  const links = new Set<string>();
  return current.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('PAYMENT_OPTION_NOT_OBJECT');
    const option = entry as Option;
    const code = option.code as keyof typeof EXPECTED;
    const spec = EXPECTED[code];
    if (!spec || codes.has(code)) throw new Error(`PAYMENT_OPTION_CODE:${String(code)}`);
    codes.add(code);
    if (option.currency !== 'USD') throw new Error(`PAYMENT_OPTION_CURRENCY:${code}`);
    if (option.installments !== spec.installments) throw new Error(`PAYMENT_OPTION_INSTALLMENTS:${code}`);
    if (!sameAmount(option.installment_amount, spec.installment_amount)) throw new Error(`PAYMENT_OPTION_INSTALLMENT_AMOUNT:${code}`);
    if (!sameAmount(option.total_amount, TOTAL)) throw new Error(`PAYMENT_OPTION_TOTAL:${code}`);
    const link = option.payment_link;
    if (typeof link !== 'string' || !TEST_LINK.test(link) || links.has(link)) throw new Error(`PAYMENT_OPTION_LINK:${code}`);
    if (expectedLinks && expectedLinks[spec.link_env] !== link) throw new Error(`PAYMENT_OPTION_LINK_RESOLVER_MISMATCH:${code}`);
    links.add(link);
    // Conserva cada campo y su orden; sólo cambia la representación de los importes.
    return { ...option, installment_amount: spec.installment_amount, total_amount: TOTAL };
  });
}

function connect() {
  const raw = process.env.PILOT7602_OWNER_DATABASE_URL;
  const ca = process.env.PILOT7602_DB_CA;
  if (!raw || !ca) throw new Error('PILOT7602_OWNER_DATABASE_URL y PILOT7602_DB_CA son obligatorias');
  const url = new URL(raw);
  if (url.hostname !== PILOT_HOST || url.username !== `postgres.${PILOT_REF}` || url.pathname !== '/postgres') {
    throw new Error('DESTINO_NO_ES_EL_PILOTO_7602');
  }
  return postgres(url.href, {
    max: 1, prepare: false, connect_timeout: 12, onnotice: () => undefined,
    ssl: { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true },
    connection: { application_name: 'pilot7602-normalize-payment-options' },
  });
}

async function main() {
  const apply = process.argv.includes('--apply');
  const restoreFile = arg('--restore');
  const backupDir = arg('--backup-dir');
  if ((apply || restoreFile) && !backupDir) throw new Error('--backup-dir es obligatorio para escribir');
  const expectedLinksFile = process.env.PILOT7602_EXPECTED_LINKS;
  const expectedLinks = expectedLinksFile ? JSON.parse(readFileSync(expectedLinksFile, 'utf8')) : undefined;
  const sql = connect();
  try {
    await sql.begin(async (tx) => {
      const [row] = await tx`
        select metadata->'payment_options' as options from public.workspaces
        where id = ${WORKSPACE_ID} and slug = 'studyx' and status = 'active' for update`;
      if (!row) throw new Error('WORKSPACE_NOT_FOUND');
      const current = row.options as unknown;

      let next: unknown;
      if (restoreFile) {
        const backup = JSON.parse(readFileSync(restoreFile, 'utf8'));
        if (sha(current) !== backup.written_sha) throw new Error('RESTORE_CONFLICT: el valor actual no es el escrito por este script');
        next = backup.previous;
      } else {
        next = normalizePaymentOptions(current, expectedLinks);
        const readable = readStudyxPaymentOptions({ payment_options: next });
        if (readable.length !== 3) throw new Error('READER_STILL_REJECTS');
        console.log('reader', readable.map((o) => `${o.code}:${o.installments}x${o.installment_amount}`).join(' '));
        if (sha(current) === sha(next)) {
          console.log('NO_CHANGE: ya cumple el contrato', sha(current));
          return;
        }
      }

      const updated = await tx`
        update public.workspaces
        set metadata = jsonb_set(metadata, '{payment_options}', ${tx.json(next as never)})
        where id = ${WORKSPACE_ID} and metadata->'payment_options' = ${tx.json(current as never)}
        returning metadata->'payment_options' as options`;
      if (updated.length !== 1) throw new Error('CONCURRENT_CHANGE');
      console.log('previous', sha(current), '→ written', sha(updated[0].options));

      if (!apply && !restoreFile) throw new Error('DRY_RUN_ROLLBACK');
      mkdirSync(backupDir!, { recursive: true, mode: 0o700 });
      const file = join(backupDir!, `payment-options-${Date.now()}.json`);
      writeFileSync(file, JSON.stringify({ previous: current, written_sha: sha(updated[0].options) }), { mode: 0o600 });
      console.log('backup', file);
    });
  } catch (error) {
    if ((error as Error).message === 'DRY_RUN_ROLLBACK') {
      console.log('dry-run OK: transacción revertida, sin cambios');
      return;
    }
    throw error;
  } finally {
    await sql.end();
  }
}

if (process.argv[1]?.endsWith('normalize-payment-options.ts')) {
  main().catch((error) => {
    console.error('ERROR', String((error as Error).message).replace(/https:\/\/\S+/g, '[link]').slice(0, 200));
    process.exitCode = 1;
  });
}
