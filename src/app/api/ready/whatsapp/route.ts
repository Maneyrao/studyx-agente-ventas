import {NextRequest,NextResponse} from 'next/server';
import {sql} from '@/lib/db/orchestrator';
import {inspectWhatsAppDirectReadiness} from '@/features/observability/adapters/whatsapp-direct-readiness';
export const dynamic='force-dynamic';
/** Ops-only channel readiness. Liveness and the public readiness contract remain separate. */
export async function GET(request:NextRequest) {
 if(!process.env.CRON_SECRET||request.headers.get('authorization')!==`Bearer ${process.env.CRON_SECRET}`)
  return NextResponse.json({error:'UNAUTHORIZED'},{status:401});
 const report=await inspectWhatsAppDirectReadiness(sql);
 return NextResponse.json(report,{status:report.ready?200:503});
}
