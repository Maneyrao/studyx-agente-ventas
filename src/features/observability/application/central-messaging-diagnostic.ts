import type {DbClient} from '@/lib/db/types';
import {loadWhatsAppPilotScope} from '@/features/messaging/domain/whatsapp-pilot-policy';
/** A scoped payment proves its original route. With no payment, inspect only the configured line. Never sends. */
export async function centralMessagingDiagnostic(db:DbClient,paymentId?:string,env=process.env) {
 const scope=loadWhatsAppPilotScope(env);
 if(!scope)return {provider:'legacy' as const,ready:false,reason:'NO_SCOPED_META_LINE'};
 const [route]=await db<{owner:string;revision:number|string;phone_number_id:string}[]>`SELECT r.owner,r.revision,r.phone_number_id
   FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=${scope.workspaceId}::uuid AND r.waba_id=${scope.wabaId}
     AND r.phone_number_id=${scope.phoneNumberId}
     AND (${paymentId??null}::uuid IS NULL OR EXISTS(SELECT 1 FROM payments p
       JOIN conversations c ON c.id=p.source_conversation_id AND c.contact_id=p.contact_id
       JOIN studyx_private.whatsapp_scoped_identities si ON si.canonical_thread_id=c.channel_thread_id AND si.contact_id=p.contact_id
       WHERE p.id=${paymentId??null}::uuid AND p.workspace_id=r.workspace_id AND si.workspace_id=r.workspace_id
         AND si.waba_id=r.waba_id AND si.phone_number_id=r.phone_number_id))`;
 if(!route)return {provider:'hold' as const,ready:false,reason:'PAYMENT_OR_ROUTE_SCOPE_UNPROVEN'};
 if(route.owner!=='meta')return {provider:route.owner==='botpress'?'botpress' as const:'hold' as const,ready:route.owner==='botpress',reason:route.owner==='botpress'?null:'ROUTE_PAUSED'};
 const ready=env.STUDYX_WHATSAPP_DIRECT_ENABLED==='true'&&env.WHATSAPP_CLOUD_PHONE_NUMBER_ID===route.phone_number_id&&!!env.WHATSAPP_CLOUD_ACCESS_TOKEN?.trim();
 return {provider:'whatsapp_cloud' as const,ready,reason:ready?null:'META_MESSAGING_CONFIGURATION_MISSING',revision:Number(route.revision)};
}
