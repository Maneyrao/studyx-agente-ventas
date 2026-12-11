import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { RetellToolName, RetellToolTrace } from '../application/retell-tools';
import { logger } from '@/lib/observability/structured-log';

type Phase = 'received' | 'configuration' | 'authentication' | 'validation' | 'correlation' | 'execution';
interface Receipt {
  requestId: string;
  tool: RetellToolName;
  received: Date;
  phase: Phase;
  callId?: string;
  reportedCallHash?: string;
  deliveryId?: string;
  material?: string;
  status?: number;
  accepted?: boolean;
  error?: string;
  sendState?: 'submitted' | 'unconfirmed' | 'rejected';
}

export function writeRetellReceipt(db: postgres.Sql | postgres.TransactionSql, r: Receipt) {
  return db`SELECT studyx_private.record_retell_tool_request(
    ${r.requestId}::uuid, ${r.tool}, ${r.received}::timestamptz, ${r.phase},
    ${r.callId ?? null}::uuid, ${r.deliveryId ?? null}::uuid, ${r.material ?? null},
    ${r.status ?? null}::integer, ${r.accepted ?? null}::boolean, ${r.error ?? null}, ${r.sendState ?? null},
    ${r.reportedCallHash ?? null})`;
}

async function persist(r: Receipt) {
  if (!process.env.DATABASE_URL) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { sql } = await import('@/lib/db/orchestrator');
    const pending = writeRetellReceipt(sql, r);
    await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { pending.cancel(); } catch { /* A completed query cannot be cancelled. */ }
        reject(new Error('AUDIT_TIMEOUT'));
      }, 350);
    })]);
  } finally { clearTimeout(timer); }
}

export async function auditRetellTool(
  tool: RetellToolName, execute: (trace: RetellToolTrace) => Promise<Response>,
  write: (receipt: Receipt) => Promise<void> = persist,
): Promise<Response> {
  const row: Receipt = { requestId: randomUUID(), received: new Date(), tool, phase: 'received' };
  const save = async () => {
    try { await write({ ...row }); }
    catch { logger.warn({ event: 'retell.audit.unavailable', request_id: row.requestId, tool, phase: row.phase }); }
  };
  const trace: RetellToolTrace = {
    start: async () => { row.phase = 'received'; await save(); },
    reportedCall: id => {
      if (id) row.reportedCallHash = createHash('sha256').update(id).digest('hex');
    },
    phase: phase => { row.phase = phase; },
    correlated: async (callId, material) => {
      row.phase = 'execution';
      row.callId = callId;
      row.material = material;
      await save();
    },
    delivery: id => {
      if (id && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(id)) row.deliveryId = id;
    },
  };
  try {
    const response = await execute(trace);
    row.status = response.status;
    const result = await response.clone().json().catch(() => null);
    row.accepted = response.ok && result?.ok === true;
    if (!row.accepted) {
      const code = result?.error?.code;
      row.error = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code
        : result?.motivo === 'curso_promocional_invalido' ? 'PROMOTIONAL_COURSE_INVALID' : 'TOOL_UNAVAILABLE';
    }
    if (tool === 'enviar_link_pago' || tool === 'enviar_material') {
      row.sendState = result?.estado_envio === 'sin_confirmar' ? 'unconfirmed'
        : row.accepted && result?.enviado === true ? 'submitted' : 'rejected';
    }
    return response;
  } finally {
    if (row.accepted === undefined) {
      row.accepted = false;
      row.error = 'UNHANDLED_EXCEPTION';
    }
    await save();
  }
}
