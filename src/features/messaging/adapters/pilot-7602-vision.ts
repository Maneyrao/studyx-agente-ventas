import { IMAGE_DESCRIPTION_INSTRUCTION } from '../../../../botpress-agent/src/lib/transcription/gemini';

// Only the verified pilot uses the same provider as its voice-note transcription.
// Never fall through to a second service with the contents of a private photo.
export async function describePilotImage(bytes:Buffer, mime:string, key:string, timeoutMs:number) {
  const failure = '[imagen_no_interpretada]';
  if (!key.trim() || !['image/png','image/jpeg','image/webp'].includes(mime) || !bytes.length) return failure;
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions',{
      method:'POST', redirect:'error', signal:AbortSignal.timeout(timeoutMs),
      headers:{'content-type':'application/json', authorization:'Bearer '+key},
      body:JSON.stringify({
        model:'qwen/qwen3.8-27b',temperature:0,reasoning_effort:'none',max_completion_tokens:1024,
        messages:[
          {role:'system',content:IMAGE_DESCRIPTION_INSTRUCTION},
          {role:'user',content:[{type:'image_url',image_url:{url:'data:'+mime+';base64,'+bytes.toString('base64')}}]},
        ],
      }),
    });
    if (!r.ok) {
      console.warn(JSON.stringify({event:'groq.vision.http_error',status:r.status}));
      return failure;
    }
    const content:unknown=(await r.json())?.choices?.[0]?.message?.content;
    const text=typeof content==='string' ? content.trim() : '';
    return text && text!=='[imagen_ininteligible]' ? text.slice(0,4096) : failure;
  } catch { return failure; }
}
