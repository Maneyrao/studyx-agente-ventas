import { afterEach, expect, it, vi } from 'vitest';
import type { DbClient } from '@/lib/db/types';
import { isRestrictedLocalMetaTestTurn, isRestrictedMetaTestCommit, type RestrictedMetaTestCommit } from '@/features/messaging/adapters/restricted-meta-test-turn';
vi.mock('@/features/messaging/adapters/postgres-whatsapp-meta-test-ingress', () => ({assertMetaTestBatchScope:vi.fn()}));
afterEach(() => vi.unstubAllEnvs());
function input(): RestrictedMetaTestCommit { return { decision:{business_action:null},agent_turn_v2:{conversation_only:true,
  proposal:{proposed_action:{type:'none'},response:{call_offer:null}}} }; }
it('accepts only conversation-only none or exact deterministic opt-out acknowledgement', () => {
  expect(isRestrictedMetaTestCommit(input())).toBe(true);
  expect(isRestrictedMetaTestCommit({decision:{intent:'opt_out',response_type:'opt_out_ack',reason_code:'EXPLICIT_OPT_OUT_ACK'}})).toBe(true);
  expect(isRestrictedMetaTestCommit({decision:{intent:'opt_out',response_type:'opt_out_ack',reason_code:'other'}})).toBe(false);
  expect(isRestrictedMetaTestCommit({decision:{}})).toBe(false);
});
it('rejects commercial effects, ownership, alternate engines and disabled conversation-only mode', () => {
  const cases = [ { ...input(),transport_ownership:{} },{ ...input(),conversation_pipeline_v1:{} },
    { ...input(),decision:{business_action:{type:'send_payment_link'}} } ];
  for (const candidate of cases) expect(isRestrictedMetaTestCommit(candidate)).toBe(false);
  for (const patch of [ {conversation_only:false}, {requested_action:{type:'request_call_now'}},
    {proposal:{...input().agent_turn_v2!.proposal,proposed_action:{type:'offer_course_bonus'}}},
    {proposal:{...input().agent_turn_v2!.proposal,chat_followup:{}}},
    {proposal:{...input().agent_turn_v2!.proposal,call_destination:{}}},
    {proposal:{...input().agent_turn_v2!.proposal,response:{call_offer:'Call?'}}} ]) {
    expect(isRestrictedMetaTestCommit({...input(),agent_turn_v2:{...input().agent_turn_v2!,...patch}})).toBe(false);
  }
});
it('refuses a remote database with the same preview database name before any query', async () => {
  vi.stubEnv('DATABASE_URL','postgresql://postgres@remote.example:55433/studyx_whatsapp_preview');
  const db = vi.fn() as unknown as DbClient;
  expect(await isRestrictedLocalMetaTestTurn(db,'00000000-0000-0000-0000-000000000001')).toBe(false);
  expect(db).not.toHaveBeenCalled();
});
