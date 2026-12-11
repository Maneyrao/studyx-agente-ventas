import { sql } from '@/lib/db/orchestrator';
import { backups } from '../fixture';
export async function GET() {
  const [row] = await sql`SELECT current_user AS role`;
  return Response.json({ role: row.role, backups: backups().length });
}
export async function POST() {
  // Model t=125s without replacing Next after() or manually invoking its task.
  const pending = backups().splice(0);
  if (pending.length) await sql`UPDATE call_sessions SET completed_at = least(completed_at, now() - interval '126 seconds')
    WHERE id = ANY(${pending.map(gate => gate.callId)}::uuid[]) AND status IN ('completed', 'failed', 'no_answer', 'timed_out')`;
  for (const gate of pending) gate.release();
  return Response.json({ advanced_ms: 125_000, released: pending.length });
}
