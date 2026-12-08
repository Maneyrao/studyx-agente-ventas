import type {DbClient} from '@/lib/db/types';
import {jsonbParam} from '@/lib/db/json';
import {loadWhatsAppStabilizationScope} from '../domain/whatsapp-stabilization-policy';
import type {WhatsAppScope} from '../ports/whatsapp-route';
function policyFor(scope:WhatsAppScope) {
 if(process.env.STUDYX_WHATSAPP_DIRECT_ENABLED!=='true')return null;
 const policy=loadWhatsAppStabilizationScope();
 return policy&&policy.blocks.includes('media_recovery')&&policy.workspaceId===scope.workspaceId
   &&policy.wabaId===scope.wabaId&&policy.phoneNumberId===scope.phoneNumberId?policy:null;
}
/** The same queue head is made due exactly once. SQL locks/revalidates route, job and exact successor proof. */
export async function prepareTransientWhatsAppMediaRecovery(db:DbClient,scope:WhatsAppScope):Promise<number> {
 const policy=policyFor(scope);if(!policy)return 0;
 const [changed]=await db<{count:number}[]>`SELECT studyx_private.whatsapp_defer_transient_media(
   ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},r.revision,${jsonbParam(db,policy)}) AS count
   FROM studyx_private.whatsapp_routes r WHERE r.workspace_id=${scope.workspaceId}::uuid
     AND r.waba_id=${scope.wabaId} AND r.phone_number_id=${scope.phoneNumberId} AND r.owner='meta'`;
 return changed?.count??0;
}
/** This grants only an unavailable-media marker bound by the normalizer to this exact signed capture. */
export async function hasCurrentDeferredMediaProof(db:DbClient,scope:WhatsAppScope,captureId:string,revision:number):Promise<boolean> {
 const policy=policyFor(scope);if(!policy)return false;
 const [proof]=await db<{allowed:boolean}[]>`SELECT studyx_private.whatsapp_deferred_media_current(
   ${captureId}::uuid,${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${revision},${jsonbParam(db,policy)}) AS allowed`;
 return proof?.allowed===true;
}
