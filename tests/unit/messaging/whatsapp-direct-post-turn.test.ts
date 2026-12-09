import { afterEach,describe,expect,it,vi } from 'vitest';
vi.mock('@/lib/db/orchestrator',()=>({sql:vi.fn()}));
import type { DbClient } from '@/lib/db/types';
import { scheduleDirectPostTurnMaintenance } from '@/features/messaging/application/whatsapp-direct-post-turn';
const scope={workspaceId:'c00748c1-798f-4bee-b452-b790a23d9a6d',wabaId:'123',phoneNumberId:'456'};
const job={scope,expectedRevision:1,captureId:'e00748c1-798f-4bee-b452-b790a23d9a6d',kind:'message' as const,token:'token',attempts:1,decisionId:null};
const turn={decisionId:'a00748c1-798f-4bee-b452-b790a23d9a6d',traceId:'b00748c1-798f-4bee-b452-b790a23d9a6d'};
afterEach(()=>vi.unstubAllEnvs());
function fixture(){
  const now=new Date(),enabledAt=new Date(now.getTime()-1000).toISOString();
  vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','true');
  vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,participantPhoneE164:'+1512555555555',enabledAt,blocks:['post_turn']}));
  const db=vi.fn().mockResolvedValue([{contact_id:'d00748c1-798f-4bee-b452-b790a23d9a6d',batch_id:'f00748c1-798f-4bee-b452-b790a23d9a6d',sender_id:'1512555555555',received_at:now,created_at:now}]);
  const tasks:Array<()=>Promise<void>>=[];
  const schedule=vi.fn((work:()=>Promise<void>)=>tasks.push(work));
  const flush=vi.fn().mockResolvedValue({claimed:1,completed:1,failed:0,skipped:0});
  const project=vi.fn().mockResolvedValue({examined:1,completed:1,rejected:0,failed:0});
  const embed=vi.fn().mockResolvedValue({claimed:1,completed:1,failed:0,skipped:0,lease_lost:0,deadline_reached:false});
  return {db,tasks,schedule,flush,project,embed,deps:{db:db as unknown as DbClient,schedule,flush,project,embed}};
}
describe('scoped direct post-turn maintenance',()=>{
  it('revalidates public projection permissions before the callback',async()=>{
    const f=fixture();
    vi.stubEnv('STUDYX_WHATSAPP_PUBLIC_ENABLED','true');
    const grant=(allowedEffects:string[])=>vi.stubEnv('STUDYX_WHATSAPP_PILOT_SCOPE_JSON',JSON.stringify({...scope,mode:'public',allowedEffects}));
    grant(['turn','projection','followup']);
    vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON',JSON.stringify({...scope,mode:'public',enabledAt:new Date(Date.now()-60000).toISOString(),blocks:['post_turn']}));
    await scheduleDirectPostTurnMaintenance(job,turn,f.deps);
    expect(f.schedule).toHaveBeenCalledOnce();
    grant(['turn','followup']);
    await f.tasks[0]();
    expect(f.flush).not.toHaveBeenCalled();
    expect(f.project).not.toHaveBeenCalled();
    expect(f.embed).not.toHaveBeenCalled();
  });
  it('schedules derived work after the turn without waiting for provider acceptance or its own queues',async()=>{
    const f=fixture();await scheduleDirectPostTurnMaintenance(job,turn,f.deps);
    expect(f.schedule).toHaveBeenCalledOnce();expect(f.flush).not.toHaveBeenCalled();expect(f.project).not.toHaveBeenCalled();
    expect(f.db.mock.calls[0][0].join('')).not.toContain('whatsapp_direct_attempts');
    await f.tasks[0]();
    expect(f.flush).toHaveBeenCalledWith(expect.objectContaining({scope:expect.objectContaining({workspace_id:scope.workspaceId,decision_id:turn.decisionId}),limit:1,deadline_ms:1500}),expect.anything());
    expect(f.project).toHaveBeenCalledWith(expect.objectContaining({decision_id:turn.decisionId}),expect.anything());
    expect(f.embed).toHaveBeenCalledWith(expect.objectContaining({scope:expect.objectContaining({decision_id:turn.decisionId}),limit:2,deadline_ms:1500}));
  });
  it('does not let Sheets failure cancel memory projection or embeddings',async()=>{
    const f=fixture();f.flush.mockRejectedValue(new Error('fixture unavailable'));
    await scheduleDirectPostTurnMaintenance(job,turn,f.deps);await expect(f.tasks[0]()).resolves.toBeUndefined();
    expect(f.project).toHaveBeenCalledOnce();expect(f.embed).toHaveBeenCalledOnce();
  });
  it('does not let memory failure cancel Sheets',async()=>{
    const f=fixture();f.project.mockRejectedValue(new Error('fixture unavailable'));
    await scheduleDirectPostTurnMaintenance(job,turn,f.deps);await expect(f.tasks[0]()).resolves.toBeUndefined();
    expect(f.flush).toHaveBeenCalledOnce();expect(f.embed).not.toHaveBeenCalled();
  });
  it('does not schedule a historical source, even for a newly committed decision',async()=>{
    const f=fixture();f.db.mockResolvedValue([{contact_id:'contact',batch_id:'batch',sender_id:'1512555555555',received_at:new Date(0),created_at:new Date()}]);
    await scheduleDirectPostTurnMaintenance(job,turn,f.deps);expect(f.schedule).not.toHaveBeenCalled();
  });
  it('leaves unrelated or disabled operations inert',async()=>{
    const f=fixture();vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','');
    await scheduleDirectPostTurnMaintenance(job,turn,f.deps);expect(f.db).not.toHaveBeenCalled();expect(f.schedule).not.toHaveBeenCalled();
  });
  it.each(['pause','revoke','disable'] as const)('revalidates %s before a deferred callback can execute maintenance',async(change)=>{
    const f=fixture();await scheduleDirectPostTurnMaintenance(job,turn,f.deps);
    if(change==='pause')f.db.mockResolvedValue([]);
    else if(change==='revoke')vi.stubEnv('STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON','');
    else vi.stubEnv('STUDYX_WHATSAPP_DIRECT_ENABLED','false');
    await f.tasks[0]();
    expect(f.flush).not.toHaveBeenCalled();expect(f.project).not.toHaveBeenCalled();expect(f.embed).not.toHaveBeenCalled();
  });
});
