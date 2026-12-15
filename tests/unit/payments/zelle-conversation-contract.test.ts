import { describe, expect, it } from 'vitest';
import { AgentATurnProposalV1Schema } from '@/features/conversation/adapters/agent-a-brain-schema';
import { authorizeAgentTurnV2 } from '@/features/conversation/domain/agent-turn-policy-v2';
import { createDefaultConversationStateV1 } from '@/features/conversation/domain/conversation-planner';
import type { AgentATurnProposalV1 } from '@/features/conversation/domain/agent-a-brain';
import { selectsZelleV1, requestsZelleInstructionsV1 } from '@/features/payments/domain/zelle-selection';
import { isZelleEnabled, zelleEnvironment } from '@/features/payments/domain/zelle';

const id = '10000000-0000-4000-8000-000000000001';
const proposal: AgentATurnProposalV1 = {schema_version:1,
  move:{schema_version:1,move:'request_payment_link',secondary_moves:[],vetoes:[],confidence:1},
  response:{messages:['Te comparto las instrucciones.']},
  proposed_action:{type:'send_zelle_instructions',offering_code:'ingles_1',payment_plan:'one_time',
    channel_selection:{source_message_id:id,source_quote:'Quiero pagar por Zelle'}},
  course_mentions:[],used_fact_ids:[],used_memory_ids:[],memory_candidates:[],repair_of:null};
function authorize(enabled: boolean, override: Partial<AgentATurnProposalV1> = {}, intake = true) {
  return authorizeAgentTurnV2({zelle_enabled:enabled,proposal:{...proposal,...override},
    state:{...createDefaultConversationStateV1({workspace_id:id,conversation_id:id,contact_id:id}),
      selected_offering_code:'ingles_1',selected_payment_plan:'one_time',stage:'plan_selected',awaiting_reply:'payment_confirmation'},
    offerings:[{code:'ingles_1',display_name:'Inglés 1'}],facts:[{id:'plan:one_time',kind:'payment_plan_label',offering_code:'ingles_1',payment_plan:'one_time',source:'payment_config',value:'Pago único'}],
    contact_intake:{nombre:'Ana',apellido:'Paz',correo:intake?'ana@example.test':null,telefono:'+15125550101'},
    current_customer_messages:['Quiero pagar por Zelle'],call_policy:{may_offer_call:false,may_request_call_now:false}});
}
describe('Zelle explicit conversation contract', () => {
  it('accepts only the typed one-time effect with source evidence and no bank details', () => {
    expect(AgentATurnProposalV1Schema.safeParse(proposal).success).toBe(true);
    expect(AgentATurnProposalV1Schema.safeParse({...proposal,proposed_action:{...proposal.proposed_action,payment_plan:'monthly_12'}}).success).toBe(false);
    expect(AgentATurnProposalV1Schema.safeParse({...proposal,proposed_action:{...proposal.proposed_action,recipient:'invented@example.test'}}).success).toBe(false);
  });
  it('keeps checkout authority and the Zelle rail when available', () => {
    expect(authorize(true)).toMatchObject({ok:true,action:{type:'send_zelle_instructions',payment_plan:'one_time'}});
  });
  it('rejects an unavailable rail, incomplete identity and an attempted automatic Stripe substitution', () => {
    expect(authorize(false)).toMatchObject({ok:false});
    const missing = authorize(true,{},false);
    expect(missing.ok && missing.action.type === 'send_zelle_instructions').toBe(false);
    expect(authorize(false,{proposed_action:{type:'send_payment_link',offering_code:'ingles_1',payment_plan:'one_time'}})).toMatchObject({ok:false});
  });
  it.each(['No quiero pagar por Zelle','Aceptan Zelle?','No tengo Zelle','No prefiero Zelle','prefiero tarjeta'])('does not treat %s as a Zelle choice', text => {
    expect(selectsZelleV1(text)).toBe(false);
  });
  it('requires an affirmative resend request', () => {
    expect(requestsZelleInstructionsV1('Reenvíame las instrucciones para pagar')).toBe(true);
    expect(requestsZelleInstructionsV1('No me reenvíes las instrucciones')).toBe(false);
    expect(requestsZelleInstructionsV1('Nunca me mandes esos datos')).toBe(false);
  });
  it('requires flag, confirmation secret, primary email channel and configured HTTPS origin', () => {
    expect(isZelleEnabled({})).toBe(false);
    expect(isZelleEnabled({STUDYX_ZELLE_ENABLED:'true'})).toBe(false);
    expect(zelleEnvironment({})).toBeNull();
    expect(zelleEnvironment({PAYMENT_LINK_ENVIRONMENT:'staging'})).toBeNull();
    const unscoped = {STUDYX_ZELLE_ENABLED:'true',ZELLE_CONFIRM_SECRET:'fixture',RESEND_API_KEY:'fixture',ZELLE_NOTIFY_EMAIL:'ops@example.test',ZELLE_NOTIFY_FROM:'zelle@example.test',ZELLE_CONFIRM_BASE_URL:'https://confirm.example.test'};
    expect(isZelleEnabled(unscoped)).toBe(false);
    expect(isZelleEnabled({...unscoped,PAYMENT_LINK_ENVIRONMENT:'staging'})).toBe(false);
    expect(isZelleEnabled({STUDYX_ZELLE_ENABLED:'true',ZELLE_CONFIRM_SECRET:'fixture',RESEND_API_KEY:'fixture',
      PAYMENT_LINK_ENVIRONMENT:'test',ZELLE_NOTIFY_EMAIL:'ops@example.test',ZELLE_NOTIFY_FROM:'zelle@example.test',ZELLE_CONFIRM_BASE_URL:'https://confirm.example.test'})).toBe(true);
  });
});
