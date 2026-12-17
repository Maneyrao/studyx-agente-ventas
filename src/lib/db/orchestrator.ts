import postgres from 'postgres';
import { isPilotDatabase } from '@/features/messaging/domain/pilot-7602-database';
import { pilotSupabaseCa } from './pilot-supabase-ca';
import { createResilientPostgresRuntime } from './resilient-postgres';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set');
}

// A warm Vercel instance shares this pool across concurrent requests. Keep
// its size configurable and give DB work a bounded lifetime;
// increasing connections without measuring contention can hide a lock defect.
// Connects as orchestrator_role via Supavisor (transaction mode, port 6543).
// This role has INSERT, UPDATE, SELECT on business tables but NO access to audit_log.
// prepare: false — named prepared statements are not guaranteed to survive
// transaction-mode pooling (Supabase's documented requirement for this port).
const poolMax = Number.parseInt(process.env.DB_POOL_MAX ?? '1', 10) || 1;
export function createOrchestratorSql(databaseUrl: string, max = poolMax) {
  const pilotDb = isPilotDatabase(databaseUrl);
  if (!pilotDb && (process.env.VERCEL_PROJECT_ID === 'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD'
      || process.env.STUDYX_7602_GUARD === '7602')) {
    throw new Error('PILOT_DATABASE_IDENTITY_MISMATCH');
  }
  return postgres(databaseUrl, {
    ...(pilotDb ? { ssl: { ca: pilotSupabaseCa, rejectUnauthorized: true } } : {}),
    max,
    prepare: false,
    connect_timeout: 5,
    max_lifetime: 30,
    keep_alive: 5,
    // Vercel Fluid Compute may suspend a warm instance longer than the
    // Supavisor socket remains usable. Retire an actually idle connection
    // before that socket can be reused by the next customer turn. This is a
    // native pool lifecycle rule only: it never retries an ambiguous write.
    idle_timeout: 20,
    // Query/lock deadlines belong to orchestrator_role (migration), because
    // session settings are not portable through Supavisor transaction pooling.
    connection: { application_name: 'studyx-orchestrator' },
  });
}

const runtime = createResilientPostgresRuntime({
  createClient: () => createOrchestratorSql(process.env.DATABASE_URL!),
  ...(isPilotDatabase(process.env.DATABASE_URL) ? { preflightTimeoutMs: 3_000, retireWithoutProbeCancel: true } : {}),
});
const sql = runtime.sql;

export { sql };
