import { NextRequest,NextResponse } from 'next/server';
import { dispatchScopedWhatsAppFollowups } from '@/features/promotions/application/dispatch-scoped-whatsapp-followups';
import { logger } from '@/lib/observability/structured-log';
export const maxDuration=60;

/** A new direct-channel schedule must never release legacy Botpress work on rollback. */
export async function GET(request:NextRequest){
  if(!process.env.CRON_SECRET||request.headers.get('authorization')!==`Bearer ${process.env.CRON_SECRET}`)
    return NextResponse.json({error:'UNAUTHORIZED'},{status:401});
  try{return NextResponse.json(await dispatchScopedWhatsAppFollowups());}
  catch{logger.error({event:'whatsapp.commercial_followups.failed'});return NextResponse.json({error:'WHATSAPP_COMMERCIAL_FOLLOWUPS_FAILED'},{status:500});}
}
