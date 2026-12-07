import { buildCommercialFollowupInstructions, CommercialFollowupNarrativeSchema,
  type CommercialFollowupClaim } from './commercial-followup-instructions';

/** Shared provider request for both scheduled consumers. No transport ownership enters model context. */
export async function generateCommercialFollowupNarrative(claim: CommercialFollowupClaim, options: {
  canonicalPrompt: string; model: string; apiKey: string; transport?: typeof fetch;
}) {
  const schema = claim.kind === 'promotion_review'
    ? { type:'object',additionalProperties:false,required:['kind','value_angle','cta','treatment'],properties:{
      kind:{type:'string',const:'promotion_review'},value_angle:{type:'string',enum:['progression','practical_value','career_possibilities','confidence','goal_alignment']},
      cta:{type:'string',enum:['advance','explain_next_step','resolve_doubt']},treatment:{type:'string',enum:['tu','vos']} } }
    : {type:'object',additionalProperties:false,required:['kind','message'],properties:{kind:{type:'string',const:'price_objection_checkin'},message:{type:'string',minLength:1,maxLength:900}}};
  const response = await (options.transport ?? fetch)('https://api.deepseek.com/responses', {method:'POST',signal:AbortSignal.timeout(6000),
    headers:{authorization:`Bearer ${options.apiKey}`,'content-type':'application/json'},
    body:JSON.stringify({model:options.model,instructions:buildCommercialFollowupInstructions(options.canonicalPrompt,claim),input:JSON.stringify(claim),
      reasoning:{effort:'none'},temperature:0.45,stream:false,max_output_tokens:300,text:{format:{type:'json_schema',name:'studyx_commercial_followup',schema}}})});
  if (!response.ok) throw new Error('COMMERCIAL_FOLLOWUP_MODEL_FAILED');
  const body = await response.json() as {output_text?:string;output?:{content?:{type:string;text?:string}[]}[]};
  const raw = body.output_text ?? body.output?.flatMap(item=>item.content ?? []).filter(item=>item.type==='output_text').map(item=>item.text ?? '').join('');
  return CommercialFollowupNarrativeSchema.parse(JSON.parse(raw ?? ''));
}

/** Preserve the existing trigger's generation/invalid-content fallback parity across owners. */
export async function executeCommercialFollowup<T extends {outcome:string;reason?:string}>(options: {
  claim: CommercialFollowupClaim;
  generate: () => Promise<import('./commercial-followup-instructions').CommercialFollowupNarrative>;
  deliver: (narrative: import('./commercial-followup-instructions').CommercialFollowupNarrative, fallback: boolean) => Promise<T>;
  onFallback?: () => void;
}): Promise<T> {
  const { fallbackCommercialFollowupNarrative } = await import('./commercial-followup-instructions');
  let narrative: import('./commercial-followup-instructions').CommercialFollowupNarrative;
  let usedFallback=false;
  try { narrative=await options.generate(); }
  catch { narrative=fallbackCommercialFollowupNarrative(options.claim);usedFallback=true;options.onFallback?.(); }
  let result=await options.deliver(narrative,usedFallback);
  if(result.outcome==='invalid_content' && !usedFallback) {
    usedFallback=true;options.onFallback?.();
    result=await options.deliver(fallbackCommercialFollowupNarrative(options.claim),true);
  }
  if(result.outcome==='invalid_content') throw new Error(result.reason ?? 'COMMERCIAL_FOLLOWUP_SAFE_FALLBACK_INVALID');
  return result;
}
