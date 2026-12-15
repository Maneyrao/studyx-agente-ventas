import { loadWhatsAppPilotScope } from '@/features/messaging/domain/whatsapp-pilot-policy';
import type postgres from 'postgres';
import { sql } from '@/lib/db/orchestrator';
import { loadWhatsAppStabilizationScope } from '@/features/messaging/domain/whatsapp-stabilization-policy';
import { dispatchDueCommercialFollowupsV1 } from './commercial-followup-service';

/** No historical rows or legacy events are released when opening the direct scheduler. */
export async function dispatchScopedWhatsAppFollowups(deps:{db?:postgres.Sql;schedule?:(id:string,delayMs:number)=>Promise<{scheduled:boolean;provider_event_id:string|null}>}={}){
  const config=loadWhatsAppStabilizationScope();
  const empty={reserved:0,scheduled:0,failed:0,ambiguous:0};
  if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true'||!config?.blocks.includes('post_turn'))return empty;
  const publicLine='mode' in config;
  if(publicLine&&!loadWhatsAppPilotScope()?.allowedEffects.includes('followup'))return empty;
  const db=deps.db??sql;
  const rows=await db<{id:string}[]>`SELECT followup.id FROM course_bonus_followups followup
    JOIN promotion_offers offer ON offer.id=followup.offer_id AND offer.workspace_id=${config.workspaceId}::uuid
    JOIN conversations conversation ON conversation.id=offer.conversation_id AND conversation.contact_id=offer.contact_id
    JOIN studyx_private.whatsapp_scoped_identities identity ON identity.canonical_thread_id=conversation.channel_thread_id
      AND identity.contact_id=offer.contact_id AND identity.workspace_id=offer.workspace_id
      AND identity.waba_id=${config.wabaId} AND identity.phone_number_id=${config.phoneNumberId}
      AND (${publicLine} OR '+'||identity.sender_id=${publicLine?null:config.participantPhoneE164}::text)
      AND identity.sender_id ~ '^[1-9][0-9]{7,14}$' AND identity.sender_id NOT LIKE '999%'
    JOIN studyx_private.whatsapp_routes route ON route.workspace_id=identity.workspace_id AND route.waba_id=identity.waba_id
      AND route.phone_number_id=identity.phone_number_id AND route.owner='meta'
    WHERE followup.created_at>=${config.enabledAt}::timestamptz AND followup.pilot_quarantined_at IS NULL
      AND followup.whatsapp_route->>'owner'='meta' AND followup.whatsapp_route->>'revision'=route.revision::text
      AND studyx_private.followup_route_current(offer.conversation_id,followup.whatsapp_route)
      AND followup.status IN ('pending','processing') AND followup.due_at<=now()
      AND NOT EXISTS (SELECT 1 FROM contact_support_holds hold WHERE hold.contact_id=offer.contact_id AND hold.status='open')
    ORDER BY followup.due_at,followup.id LIMIT 2`;
  if(!rows.length)return empty;
  return dispatchDueCommercialFollowupsV1({limit:2,lookahead_seconds:0,scope_followup_ids:rows.map(row=>row.id)},deps);
}
