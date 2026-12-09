import { hasCurrentDeferredMediaProof } from './whatsapp-transient-media-recovery';
import { isExplicitOptOut } from '@/lib/heuristics/opt-out';
import { isPilotCaptureAllowed } from './postgres-whatsapp-pilot-policy';
import { createHash } from 'node:crypto';
import type { DbClient } from '@/lib/db/types';
import { sql } from '@/lib/db/orchestrator';
import type { WhatsAppScope } from '../ports/whatsapp-route';
import { configuredWhatsAppMediaPorts,interpretVerifiedWhatsAppMedia,isPermanentWhatsAppMediaError,type WhatsAppMediaPorts } from './whatsapp-direct-media';
const verified = new WeakSet<object>();
export type VerifiedNormalizedWhatsAppMedia = Readonly<{ captureId:string;scope:WhatsAppScope;payloadHash:string;text:string;kind:'audio'|'image'|'unsupported' }>;
const hash=(payload:unknown)=>createHash('sha256').update(JSON.stringify(payload)).digest('hex');
/** Internal handoff bound to exact persisted signed capture; callers cannot manufacture authorization. */
export function verifiesNormalizedWhatsAppMedia(value:VerifiedNormalizedWhatsAppMedia,scope:WhatsAppScope,captureId:string,payload:unknown):boolean {
  return verified.has(value) && value.captureId===captureId && value.scope.workspaceId===scope.workspaceId
    && value.scope.wabaId===scope.wabaId && value.scope.phoneNumberId===scope.phoneNumberId && value.payloadHash===hash(payload);
}
/** All media network and model work happens BEFORE the canonical ingestion transaction. */
export async function normalizeDirectWhatsAppMediaCapture(scope:WhatsAppScope,captureId:string,revision:number,deps:{
  db?:DbClient;fetchImpl?:typeof fetch;ports?:WhatsAppMediaPorts;deadlineAt?:number;
}={}):Promise<VerifiedNormalizedWhatsAppMedia|null> {
  if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') throw new Error('WHATSAPP_MEDIA_NOT_AUTHORIZED');
  const remaining=()=>{const ms=(deps.deadlineAt??Infinity)-Date.now();if(ms<1000)throw new Error('WHATSAPP_JOB_DEADLINE');return ms;};
  remaining();
  const db=deps.db??sql;
  if(!await isPilotCaptureAllowed(db,scope,captureId,'turn')) throw new Error('WHATSAPP_MEDIA_NOT_AUTHORIZED');
  const [capture]=await db<{payload:{message?:{id?:string;type?:string;audio?:{id?:string;mime_type?:string;sha256?:string};image?:{id?:string;mime_type?:string;sha256?:string;caption?:string};video?:{caption?:string};document?:{caption?:string}}};message_id:string}[]>`
    SELECT i.payload,i.message_id FROM studyx_private.whatsapp_webhook_inbox i
    JOIN studyx_private.whatsapp_routes r ON r.workspace_id=i.workspace_id AND r.waba_id=i.business_account_id AND r.phone_number_id=i.phone_number_id
    WHERE i.id=${captureId}::uuid AND i.workspace_id=${scope.workspaceId}::uuid AND i.business_account_id=${scope.wabaId}
      AND i.phone_number_id=${scope.phoneNumberId} AND i.kind='message' AND r.owner='meta' AND r.revision=${revision}`;
  const message=capture?.payload.message;
  if (!message || ['text','button','interactive'].includes(message.type ?? '')) return null;
  if (message.id!==capture.message_id || typeof message.type !== 'string') throw new Error('WHATSAPP_MEDIA_NOT_AUTHORIZED');
  const captionMedia = message.type === 'image' ? message.image : message.type === 'video' ? message.video : message.type === 'document' ? message.document : undefined;
  const caption = typeof captionMedia?.caption === 'string' && captionMedia.caption.length <= 1024 ? captionMedia.caption.trim() : '';
  if(caption&&isExplicitOptOut(caption)){
    const result=Object.freeze({captureId,scope:Object.freeze({...scope}),payloadHash:hash(capture.payload),text:caption,kind:'unsupported' as const});
    verified.add(result);return result;
  }
  const withCaption = (text: string) => caption ? `${caption}\n${text}` : text;
  if (!['audio','image'].includes(message.type)) {
    // Same canonical markers as channels/whatsapp.channel.ts; no media download or interpretation.
    const mediaTypes = new Set(['file','video','document','sticker']);
    const text = mediaTypes.has(message.type) ? '[whatsapp_media_no_soportado]' : '[whatsapp_tipo_no_soportado]';
    const result=Object.freeze({captureId,scope:Object.freeze({...scope}),payloadHash:hash(capture.payload),text:withCaption(text),kind:'unsupported' as const});
    verified.add(result);return result;
  }
  if(await hasCurrentDeferredMediaProof(db,scope,captureId,revision)) {
    const kind=message.type as 'audio'|'image';
    const unavailable=kind==='audio'?'[audio_no_transcrito]':'[imagen_no_interpretada]';
    const result=Object.freeze({captureId,scope:Object.freeze({...scope}),payloadHash:hash(capture.payload),text:withCaption(unavailable),kind});
    verified.add(result);return result;
  }
  if(!await isPilotCaptureAllowed(db,scope,captureId,'media'))throw new Error('WHATSAPP_MEDIA_NOT_AUTHORIZED');
  const kind=message.type as 'audio'|'image', media=message[kind];
  const unavailable = kind === 'audio' ? '[audio_no_transcrito]' : '[imagen_no_interpretada]';
  if (!media?.id || !media.mime_type || !media.mime_type.startsWith(`${kind}/`)) {
    const result=Object.freeze({captureId,scope:Object.freeze({...scope}),payloadHash:hash(capture.payload),text:withCaption(unavailable),kind});
    verified.add(result);return result;
  }
  const ports=deps.ports??configuredWhatsAppMediaPorts(async id=>id===captureId?{id:media.id!,mime:media.mime_type!.split(';')[0].trim(),sha256:media.sha256}:null,process.env,{deadlineAt:deps.deadlineAt});
  let text: string;
  try { text=await interpretVerifiedWhatsAppMedia(captureId,{ports,fetchImpl:deps.fetchImpl,accessToken:process.env.WHATSAPP_CLOUD_ACCESS_TOKEN??'',
    graphApiVersion:process.env.WHATSAPP_CLOUD_GRAPH_API_VERSION??'',timeoutMs:Math.min(10_000,remaining())});
  } catch (error) {
    if (!isPermanentWhatsAppMediaError(error)) throw error;
    text=unavailable;
  }
  remaining();
  // Never truncate a transcript: losing a trailing refusal can reverse its meaning.
  // Keep the signed caption and an unavailable marker when the total cannot enter the canonical text contract.
  const rendered=withCaption(text);
  const result=Object.freeze({captureId,scope:Object.freeze({...scope}),payloadHash:hash(capture.payload),
    text:rendered.length<=4096?rendered:withCaption(unavailable),kind});verified.add(result);return result;
}
