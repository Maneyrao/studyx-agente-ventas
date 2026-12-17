import { tester7602 } from '../domain/pilot-7602-commerce';
import { createHash } from 'node:crypto';
import { DEFAULT_GEMINI_MULTIMODAL_MODEL } from '../../../../botpress-agent/src/lib/gemini-provider';

/** Media is retrieved by signed webhook ID, never a URL supplied by a sender. */
export type VerifiedWhatsAppMedia = { id: string; mime: string; sha256?: string };
export type WhatsAppMediaPorts = {
  verifyMediaIdentity: (captureId: string) => Promise<VerifiedWhatsAppMedia | null>;
  /** Wire the existing transcribeAudio service; this adapter adds no transcription behavior. */
  transcribeAudio?: (bytes: Buffer, mime: string) => Promise<string>;
  /** Wire the existing Gemini image service with its existing prompt/permissions. */
  analyzeImage?: (bytes: Buffer, mime: string) => Promise<string>;
};
/** Buffer's decoders are permissive; validate canonical encoding before decoding. */
function decodeSha256(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  if (/^[0-9a-fA-F]{64}$/u.test(value)) return Buffer.from(value, 'hex');
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value ? bytes : null;
}
const PERMANENT_MEDIA_ERRORS = new Set([
  'WHATSAPP_MEDIA_NOT_AUTHORIZED', 'WHATSAPP_MEDIA_METADATA_MISMATCH',
  'WHATSAPP_MEDIA_HOST_REJECTED', 'WHATSAPP_MEDIA_TOO_LARGE',
  'WHATSAPP_MEDIA_SIZE_MISMATCH', 'WHATSAPP_MEDIA_MIME_MISMATCH',
  'WHATSAPP_MEDIA_HASH_MISMATCH', 'WHATSAPP_MEDIA_EXPIRED',
]);
/** Applies only after capture/route authorization, never to a capture authorization failure. */
export function isPermanentWhatsAppMediaError(error: unknown): boolean {
  return error instanceof Error && PERMANENT_MEDIA_ERRORS.has(error.message);
}
const ALLOWED_MIME = new Set(['audio/ogg','audio/mpeg','audio/mp4','audio/aac','audio/amr','image/jpeg','image/png','image/webp','application/pdf']);
export async function downloadVerifiedWhatsAppMedia(captureId: string, options: {
  accessToken: string; graphApiVersion: string; maxBytes?: number; timeoutMs?: number; fetchImpl?: typeof fetch; ports: WhatsAppMediaPorts;
}): Promise<{ bytes: Buffer; mime: string }> {
  if (!options.accessToken.trim()) throw new Error('WHATSAPP_MEDIA_CONFIG');
  const media = await options.ports.verifyMediaIdentity(captureId);
  if (!media || !/^\d{1,128}$/u.test(media.id) || !ALLOWED_MIME.has(media.mime)) throw new Error('WHATSAPP_MEDIA_NOT_AUTHORIZED');
  const max = Math.min(options.maxBytes ?? 16 * 1024 * 1024, 16 * 1024 * 1024);
  if (!Number.isSafeInteger(max) || max < 1 || !/^v\d{1,2}\.\d{1,2}$/u.test(options.graphApiVersion)) throw new Error('WHATSAPP_MEDIA_CONFIG');
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  const request = options.fetchImpl ?? fetch;
  const init = { headers: { authorization: `Bearer ${options.accessToken}` }, signal: controller.signal, redirect: 'error' as const };
  try {
    const metadata = await request(`https://graph.facebook.com/${options.graphApiVersion}/${media.id}`, init);
    if ([404,410].includes(metadata.status)) throw new Error('WHATSAPP_MEDIA_EXPIRED');
    if (!metadata.ok) throw new Error('WHATSAPP_MEDIA_LOOKUP_FAILED');
    const info = await metadata.json() as { id?: string; url?: string; mime_type?: string; file_size?: number; sha256?: string };
    if (info.id !== media.id || info.mime_type !== media.mime || !info.url || !Number.isSafeInteger(info.file_size) || info.file_size! < 1 || info.file_size! > max)
      throw new Error('WHATSAPP_MEDIA_METADATA_MISMATCH');
    const signedDigest = decodeSha256(media.sha256), metadataDigest = decodeSha256(info.sha256);
    if (!signedDigest || !metadataDigest || !signedDigest.equals(metadataDigest)) throw new Error('WHATSAPP_MEDIA_HASH_MISMATCH');
    let url: URL;
    try { url = new URL(info.url); } catch { throw new Error('WHATSAPP_MEDIA_HOST_REJECTED'); }
    // Meta's retrieval endpoint. No wildcard hosts, redirects, embedded credentials or ports.
    if (url.protocol !== 'https:' || url.hostname !== 'lookaside.fbsbx.com' || url.port || url.username || url.password)
      throw new Error('WHATSAPP_MEDIA_HOST_REJECTED');
    const response = await request(url, init);
    if ([404,410].includes(response.status)) throw new Error('WHATSAPP_MEDIA_EXPIRED');
    if (!response.ok || !response.body) throw new Error('WHATSAPP_MEDIA_DOWNLOAD_FAILED');
    if (response.headers.get('content-type')?.split(';')[0].trim() !== media.mime) throw new Error('WHATSAPP_MEDIA_MIME_MISMATCH');
    const length = response.headers.get('content-length');
    if (length && (!/^\d+$/u.test(length) || Number(length) > max)) throw new Error('WHATSAPP_MEDIA_TOO_LARGE');
    if (length && Number(length) !== info.file_size) throw new Error('WHATSAPP_MEDIA_SIZE_MISMATCH');
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try { while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > max) throw new Error('WHATSAPP_MEDIA_TOO_LARGE'); chunks.push(value);
    } } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== info.file_size) throw new Error('WHATSAPP_MEDIA_SIZE_MISMATCH');
    const signature = bytes.subarray(0, 16);
    const matchesMime = media.mime === 'audio/ogg' ? signature.subarray(0,4).toString() === 'OggS'
      : media.mime === 'audio/mpeg' ? signature.subarray(0,3).toString() === 'ID3' || (signature[0] === 0xff && (signature[1] & 0xe0) === 0xe0)
      : media.mime === 'audio/mp4' ? signature.subarray(4,8).toString() === 'ftyp'
      : media.mime === 'audio/aac' ? signature[0] === 0xff && (signature[1] & 0xf6) === 0xf0
      : media.mime === 'audio/amr' ? signature.subarray(0,5).toString() === '#!AMR'
      : media.mime === 'image/jpeg' ? signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
      : media.mime === 'image/png' ? signature.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : media.mime === 'image/webp' ? signature.subarray(0,4).toString() === 'RIFF' && signature.subarray(8,12).toString() === 'WEBP'
      : signature.subarray(0,5).toString() === '%PDF-';
    if (!matchesMime) throw new Error('WHATSAPP_MEDIA_MIME_MISMATCH');
    const digest = createHash('sha256').update(bytes).digest();
    if (!digest.equals(signedDigest) || !digest.equals(metadataDigest)) throw new Error('WHATSAPP_MEDIA_HASH_MISMATCH');
    return { bytes, mime: media.mime };
  } catch (error) {
    // Never include provider URLs, bearer tokens, bytes or raw network errors in logs/errors.
    if (error instanceof Error && /^WHATSAPP_MEDIA_[A-Z_]+$/u.test(error.message)) throw error;
    throw new Error('WHATSAPP_MEDIA_UNAVAILABLE');
  } finally { clearTimeout(timer); }
}
export async function interpretVerifiedWhatsAppMedia(captureId: string, options: Parameters<typeof downloadVerifiedWhatsAppMedia>[1]): Promise<string> {
  const { bytes, mime } = await downloadVerifiedWhatsAppMedia(captureId, options);
  const interpreter = mime.startsWith('audio/') ? options.ports.transcribeAudio : mime.startsWith('image/') ? options.ports.analyzeImage : undefined;
  if (interpreter) {
    try {
      const text = await interpreter(bytes, mime);
      if (typeof text === 'string' && text.trim()) return text;
    } catch (error) {
      if (error instanceof Error && error.message === 'WHATSAPP_JOB_DEADLINE') throw error;
      // A provider error is not evidence of what the customer said or sent.
    }
    return mime.startsWith('audio/') ? '[audio_no_transcrito]' : '[imagen_no_interpretada]';
  }
  // Video/PDF interpretation has no current permission-preserving port. It remains unavailable.
  throw new Error('WHATSAPP_MEDIA_INTERPRETER_UNAVAILABLE');
}

/** Same provider chain and Gemini image instruction as Botpress actions, without runtime imports. */
export function configuredWhatsAppMediaPorts(verifyMediaIdentity: WhatsAppMediaPorts['verifyMediaIdentity'],
  env: Readonly<Record<string,string | undefined>> = process.env,options:{deadlineAt?:number}={}): WhatsAppMediaPorts {
  const timeout=()=>{const remaining=(options.deadlineAt??Infinity)-Date.now();if(remaining<=0)throw new Error('WHATSAPP_JOB_DEADLINE');return Math.min(30_000,remaining);};
  return {
    verifyMediaIdentity,
    transcribeAudio: async (bytes,mime) => {
      const { transcribeWithProviderChain } = await import('../../../../botpress-agent/src/lib/transcription/provider-chain');
      const { DEFAULT_GROQ_TRANSCRIPTION_MODEL } = await import('../../../../botpress-agent/src/lib/transcription/groq');
      const providers = [env.AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER,env.AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER]
        .filter((p): p is 'groq'|'gemini' => p === 'groq' || p === 'gemini')
        .map(provider => ({provider,api_key: provider === 'groq' ? env.GROQ_API_KEY : env.GEMINI_API_KEY,
          model: provider === 'groq' ? env.GROQ_TRANSCRIPTION_MODEL || DEFAULT_GROQ_TRANSCRIPTION_MODEL : env.GEMINI_TRANSCRIPTION_MODEL?.trim() || DEFAULT_GEMINI_MULTIMODAL_MODEL }));
      const {transcribeWithGroq}=await import('../../../../botpress-agent/src/lib/transcription/groq');
      const {transcribeWithGemini}=await import('../../../../botpress-agent/src/lib/transcription/gemini');
      const result = await transcribeWithProviderChain({audio_bytes:bytes,mime_type:mime,providers,adapters:{
        groq:input=>transcribeWithGroq({...input,timeout_ms:timeout()}),gemini:input=>transcribeWithGemini({...input,timeout_ms:timeout()}),
      }});
      return result.status === 'ok' ? result.text : '[audio_no_transcrito]';
    },
    analyzeImage: async (bytes,mime) => {
      if (!env.GEMINI_API_KEY?.trim()) {
        if (!tester7602(env) || !env.GROQ_API_KEY?.trim()) return '[imagen_no_interpretada]';
        const { describePilotImage } = await import('./pilot-7602-vision');
        return describePilotImage(bytes,mime,env.GROQ_API_KEY,timeout());
      }
      const { describeImageWithGemini } = await import('../../../../botpress-agent/src/lib/transcription/gemini');
      const result = await describeImageWithGemini({image_bytes:bytes,mime_type:mime,api_key:env.GEMINI_API_KEY,model:env.GEMINI_IMAGE_MODEL,timeout_ms:timeout()});
      return result.status === 'ok' ? result.text : '[imagen_no_interpretada]';
    },
  };
}
