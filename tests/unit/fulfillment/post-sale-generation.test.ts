import { describe, expect, it, vi } from 'vitest';
import { createPostSaleNarrativeGenerator } from '@/shared/conversation/post-sale-generation';
import { buildPostSaleInstructions } from '@/shared/conversation/post-sale-instructions';
describe('shared post-sale generation',()=>{
  const claimed={kind:'payment_received' as const,academy_name:'Studyx',history:[]};
  it('retains the same Emma identity, instructions, model request and six-second budget',async()=>{
    const timeout=vi.spyOn(AbortSignal,'timeout');
    const fetchImpl=vi.fn(async()=>new Response(JSON.stringify({output_text:JSON.stringify({intro:'Recibimos tu pago. Estoy preparando tu acceso.',suggestion:''})}),{status:200}));
    try {
      const generated=await createPostSaleNarrativeGenerator({claimed,id:'fixture',advisorName:'Emma',apiKey:'synthetic',canonicalPrompt:'Soy {{NOMBRE_ASESOR}} de {{ACADEMIA}}.',fetchImpl})();
      expect(generated.usedFallback).toBe(false);expect(timeout).toHaveBeenCalledWith(6000);
      const [url,request]=fetchImpl.mock.calls[0] as unknown as [string,RequestInit];
      expect(url).toBe('https://api.deepseek.com/responses');
      const body=JSON.parse(String(request.body));
      expect(body).toMatchObject({model:'deepseek-v4-flash',temperature:0.3,stream:false,max_output_tokens:350,reasoning:{effort:'none'},
        instructions:buildPostSaleInstructions('Soy Emma de Studyx.',claimed),input:JSON.stringify(claimed)});
    }finally{timeout.mockRestore();}
  });
  it('keeps the existing safe narrative on model failure and makes no call when identity is missing',async()=>{
    const fetchImpl=vi.fn();
    const result=await createPostSaleNarrativeGenerator({claimed,id:'fixture',advisorName:'',apiKey:'synthetic',canonicalPrompt:'Soy {{NOMBRE_ASESOR}}.',fetchImpl})();
    expect(fetchImpl).not.toHaveBeenCalled();expect(result).toMatchObject({usedFallback:true,narrative:{intro:'Recibimos tu pago. Estoy preparando tu acceso.',suggestion:''}});
  });
});
