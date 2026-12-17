import { createHmac, timingSafeEqual } from 'node:crypto';
import { private7602, tester7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import { isPilotDatabase } from '@/features/messaging/domain/pilot-7602-database';

const routes = ['/api/cron/whatsapp-recovery','/api/cron/call-appointments'] as const;
type Path = typeof routes[number];
type Env = Readonly<Record<string,string | undefined>>;

// Only short-lived, single-use proofs cross the Supabase HTTP queue.
export function verifyTick(request: Request, path: Path, env: Env = process.env, now = Date.now()) {
  const url = new URL(request.url);
  const id = request.headers.get('x-studyx-tick') ?? '';
  const timestamp = request.headers.get('x-studyx-time') ?? '';
  const signature = request.headers.get('x-studyx-proof') ?? '';
  if (!private7602(env) || !tester7602(env) || !isPilotDatabase(env.DATABASE_URL ?? '')
      || !env.CRON_SECRET || !routes.includes(path) || request.method !== 'GET'
      || url.origin !== 'https://studyx-emma-piloto-7602.vercel.app' || url.pathname !== path || url.search
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
      || !/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)
      || Math.abs(now-Number(timestamp)*1000)>30_000) return null;
  const key = createHmac('sha256',env.CRON_SECRET).update('studyx-7602-scheduler-v1').digest('hex');
  const message = [env.VERCEL_PROJECT_ID,'GET',path,timestamp,id].join('\n');
  const expected = createHmac('sha256',key).update(message).digest();
  return timingSafeEqual(expected,Buffer.from(signature,'hex')) ? id : null;
}

export async function consumePilotTick(request: Request,path: Path):Promise<boolean> {
  const id=verifyTick(request,path);
  if (!id) return false;
  const {sql}=await import('@/lib/db/orchestrator');
  const [r]=await sql`SELECT studyx_pilot_ops.consume_tick(${path},${id}::uuid) AS claimed`;
  return r?.claimed===true;
}
