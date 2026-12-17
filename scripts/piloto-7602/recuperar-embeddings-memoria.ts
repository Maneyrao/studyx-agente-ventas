/**
 * Piloto 7602 — devuelve a reintento SOLO los recuerdos seleccionados que
 * quedaron en dead_letter por GEMINI_EMBED_API_KEY_MISSING, para un workspace
 * y un contacto. Por defecto simula (lista ids, no escribe). Con --apply
 * confirma; con --revert deshace lo que este script revivió y todavía no se
 * procesó. Mensajes y demás colas no se tocan.
 *
 * Sólo contra una base local aprobada (127.0.0.1:55432-55435) o contra el
 * Supabase propio del piloto (ref ewahsiuyrzsyatqaemer). Nunca producción.
 *
 *   RECOVERY_DATABASE_URL=… npx tsx scripts/piloto-7602/recuperar-embeddings-memoria.ts \
 *     --workspace <uuid> --contact <uuid> [--apply] [--revert] [--limit 50]
 */
import postgres from 'postgres';
import {
  reviveConfigDeadLetterMemoryEmbeddings,
  revertRevivedMemoryEmbeddings,
} from '../../src/lib/services/selected-memory-embedding-recovery.service';

const PILOT_REF = 'ewahsiuyrzsyatqaemer';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const arg = (name: string) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};

export function assertApprovedTarget(rawUrl: string | undefined): string {
  if (!rawUrl) throw new Error('RECOVERY_DATABASE_URL_MISSING');
  const url = new URL(rawUrl);
  const local = url.hostname === '127.0.0.1' && ['55432', '55433', '55434', '55435', '54322'].includes(url.port);
  const pilot = url.hostname.endsWith('.supabase.com') && decodeURIComponent(url.username).includes(PILOT_REF);
  if (!local && !pilot) throw new Error('RECOVERY_TARGET_NOT_APPROVED');
  return rawUrl;
}

async function main() {
  const workspaceId = arg('--workspace');
  const contactId = arg('--contact');
  if (!workspaceId || !contactId || !UUID.test(workspaceId) || !UUID.test(contactId)) throw new Error('SCOPE_REQUIRED');
  const db = postgres(assertApprovedTarget(process.env.RECOVERY_DATABASE_URL), { max: 1 });
  try {
    const scope = { workspaceId, contactId, dryRun: !process.argv.includes('--apply'), limit: Number(arg('--limit') ?? 50) };
    const result = process.argv.includes('--revert')
      ? await revertRevivedMemoryEmbeddings(db, scope)
      : await reviveConfigDeadLetterMemoryEmbeddings(db, scope);
    console.log(JSON.stringify({ action: process.argv.includes('--revert') ? 'revert' : 'revive',
      mode: result.mode, count: result.memory_ids.length, memory_ids: result.memory_ids }));
  } finally {
    await db.end();
  }
}

if (process.argv[1]?.endsWith('recuperar-embeddings-memoria.ts')) main().catch((error) => { console.error(String(error)); process.exit(1); });
