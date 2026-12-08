export const WHATSAPP_PREVIEW_DATABASE_NAME = 'studyx_whatsapp_preview';

export function requireLocalWhatsAppPreviewDatabase(raw: string | undefined): string {
  if (raw) {
    try {
      const url = new URL(raw);
      if (['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === '127.0.0.1'
        && url.pathname === `/${WHATSAPP_PREVIEW_DATABASE_NAME}` && !url.search && !url.hash) return raw;
    } catch { /* A malformed URL is not an authorized local database. */ }
  }
  throw new Error('WHATSAPP_PREVIEW_REQUIRES_LOCAL_DATABASE');
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function normalizeCapturedWhatsAppText(payload: unknown): {
  phone: string; text: string; replyToId: string | null; attribution: Record<string, string>;
} | { held: 'MESSAGE_NOT_TEXT' | 'SENDER_PHONE_NOT_VERIFIED' | 'INVALID_TEXT' } {
  const message = record(record(payload)?.message);
  if (!message || !['text', 'button', 'interactive'].includes(String(message.type))) return { held: 'MESSAGE_NOT_TEXT' };
  // This slice uses the sender proof, not a profile or a declared phone.
  // BSUID-only events remain in the inbox until there is a verified alias.
  const from = message.from;
  if (typeof from !== 'string' || !/^[1-9][0-9]{7,14}$/u.test(from) || from.startsWith('999')) {
    return { held: 'SENDER_PHONE_NOT_VERIFIED' };
  }
  // Only the selected label is customer text. IDs, descriptions, headers and reactions never grant consent.
  const interactive = record(message.interactive);
  const text = message.type === 'text' ? record(message.text)?.body
    : message.type === 'button' ? record(message.button)?.text
    : interactive?.type === 'button_reply' ? record(interactive.button_reply)?.title
    : interactive?.type === 'list_reply' ? record(interactive.list_reply)?.title
    : undefined;
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) return { held: 'INVALID_TEXT' };
  const contextId = record(message.context)?.id;
  const replyToId = typeof contextId === 'string' && contextId.length <= 512 && contextId.startsWith('wamid.')
    ? contextId : null;
  const referral = record(message.referral);
  const attribution: Record<string, string> = {};
  for (const key of ['source_url', 'source_id', 'source_type', 'headline', 'body', 'ctwa_clid',
    'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name']) {
    const value = referral?.[key];
    if (typeof value === 'string' && value.trim()) attribution[`meta_${key}`] = value.trim().slice(0, 512);
  }
  const sourceUrl=referral?.source_url;
  if(typeof sourceUrl==='string'&&sourceUrl.length<=8192){
    try{
      const url=new URL(sourceUrl);
      if(['https:','http:'].includes(url.protocol)){
        for(const key of ['utm_campaign','utm_content']){
          const value=url.searchParams.get(key)?.trim();
          if(value)attribution[`meta_${key}`]=value.slice(0,512);
        }
      }
    }catch{/* Invalid campaign URLs do not invent attribution. */}
  }
  return { phone: `+${from}`, text, replyToId, attribution };
}
