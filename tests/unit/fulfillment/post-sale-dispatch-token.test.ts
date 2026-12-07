import { describe, expect, it, vi } from 'vitest';
const { claimNotification, requestStudyxJson } = vi.hoisted(()=>({claimNotification:vi.fn(),requestStudyxJson:vi.fn()}));
vi.mock('@/features/fulfillment/post-sale/service',()=>({claimNotification}));
vi.mock('../../../botpress-agent/src/utils/http',()=>({requestStudyxJson}));
import { POST } from '@/app/api/agent/post-sale/[id]/claim/route';
import { NextRequest } from 'next/server';
import trigger from '../../../botpress-agent/src/triggers/postSale';
import { processPostSale } from '../../../botpress-agent/src/workflows/processPostSale';
import { client } from '../../helpers/botpress-runtime-stub';
const id='8ebdc504-59cc-4b32-9b18-4bfb2b96f88a';
const token='15357952-de34-498c-a877-7e19a8c9d266';
describe('post-sale per-dispatch identity',()=>{
  it.each([undefined,token])('forwards the optional dispatch token through the claim endpoint (%s)',async(dispatch_token)=>{
    claimNotification.mockResolvedValue({claimed:false});
    const body={botpress_conversation_id:'bp',...(dispatch_token?{dispatch_token}:{})};
    const response=await POST(new NextRequest('https://test/api/claim',{method:'POST',body:JSON.stringify(body)}),{params:Promise.resolve({id})});
    expect(response.status).toBe(200);expect(claimNotification).toHaveBeenLastCalledWith(id,'bp',{},dispatch_token);
  });
  it('uses dispatch identity for the durable workflow and forwards it to the backend',async()=>{
    requestStudyxJson.mockResolvedValue({claimed:false});
    const workflowHandler=(processPostSale as unknown as {definition:{handler:(args:unknown)=>Promise<unknown>}}).definition.handler;
    const getWorkflow=vi.spyOn(client,'getOrCreateWorkflow').mockImplementation(async(input)=>{
      await workflowHandler({input:(input as {input:unknown}).input,state:{},workflow:{id:'workflow'},client:{},
        step:async(_name:string,run:()=>Promise<unknown>)=>run()});
      return {workflow:{id:'workflow',status:'pending' as const,tags:{}}};
    });
    const handler=(trigger as unknown as {definition:{handler:(args:unknown)=>Promise<void>}}).definition.handler;
    await handler({event:{conversationId:'bp',payload:{notification_id:id,dispatch_token:token}}});
    expect(getWorkflow).toHaveBeenCalledWith(expect.objectContaining({tags:{key:`studyx-post-sale:${id}:${token}`}}));
    expect(requestStudyxJson).toHaveBeenCalledWith(expect.objectContaining({body:{botpress_conversation_id:'bp',dispatch_token:token},idempotencyKey:`post-sale-claim:${id}:${token}`}));
    getWorkflow.mockRestore();
  });
});
