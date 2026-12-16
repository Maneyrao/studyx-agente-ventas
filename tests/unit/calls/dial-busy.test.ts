import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mapRetellLifecycleEvent } from '@/features/calls/adapters/retell-lifecycle';
import { projectCallState } from '@/features/calls/domain/call-state';
import { decidePostCallFollowup } from '@/features/calls/domain/post-call-followup';
import { createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { CallEventSchema } from '@/lib/contracts/call-event';
import type { ComposePostCallFollowupInput } from '@/features/calls/ports/post-call-followup-composer';

const callId = randomUUID();
const contactId = randomUUID();
const busyEnded = () => mapRetellLifecycleEvent({
  event: 'call_ended',
  call: {
    call_id: 'call_retell_busy', start_timestamp: 1_788_966_000_000, end_timestamp: 1_788_966_004_000,
    disconnection_reason: 'dial_busy',
    metadata: { internal_call_id: callId, contact_id: contactId, conversation_id: randomUUID() },
  },
}, callId, contactId);

describe('Retell dial_busy', () => {
  it('is recorded as an ended event with the busy reason and projects to a failed call', () => {
    const ended = busyEnded();
    expect(() => CallEventSchema.parse(ended)).not.toThrow();
    expect(ended.payload).toMatchObject({ event_type: 'ended', disconnection_reason: 'busy' });
    expect(projectCallState({ providerAccepted: true, cancelledAt: null, events: [ended] }).status).toBe('failed');
  });

  it('allows only a later retry or chat: never an immediate re-dial', () => {
    const verdict = decidePostCallFollowup({
      status: 'failed', result: null, analysisStatus: 'pending', paymentVerified: false, endReason: 'busy',
    });
    expect(verdict.action).toBe('send');
    if (verdict.action !== 'send') return;
    expect(verdict.brief.allowed_next_steps).toEqual(['retry_call_later', 'continue_chat']);
    expect(verdict.brief.allowed_next_steps).not.toContain('retry_call');
  });

  const input: ComposePostCallFollowupInput = {
    brief: { schema_version: 1, scenario: 'temporarily_unavailable', objective: 'recover_call_or_continue_chat',
      payment_state: 'not_applicable', allowed_next_steps: ['retry_call_later', 'continue_chat'] },
    call: { call_id: 'call-busy', status: 'failed', result: null, analysis_status: 'pending', disconnection_reason: 'busy' },
    context: {
      academy_name: 'StudyX',
      customer: { contact_intake: { nombre: 'Lucas', apellido: null, correo: null, telefono: null } },
      selected_course: null, selected_payment_plan: null, history: [],
      call_context: { course_interest: null, conversation_summary: null }, analysis: null, failure_code: null,
    },
  };
  const environment = { DEEPSEEK_API_KEY: 'test-key', AGENT_A_ADVISOR_NAME: 'Emma', AGENT_A_ACADEMY_NAME: 'StudyX' };
  const reply = (text: string) => Response.json({ output_text: JSON.stringify({ schema_version: 1, text }) });

  it('hands the model the busy reason, with no retry authorized in the contract', async () => {
    const fetch = vi.fn(async (...args: Parameters<typeof globalThis.fetch>) => (void args,
      reply('Lucas, la línea estaba ocupada. Si querés, lo intentamos de nuevo más tarde o seguimos por acá.')));
    await createAgentAPostCallComposer({ environment, fetch })(input);
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(body.input).toContain('"disconnection_reason":"busy"');
    expect(body.instructions).toContain('do not promise that a retry');
  });

  it('rejects a draft that claims the call happened after a busy line', async () => {
    const compose = createAgentAPostCallComposer({ environment, fetch: async () => reply('Lucas, ya hablamos en la llamada, quedó todo claro.') });
    await expect(compose(input)).rejects.toThrow('AGENT_A_FOLLOWUP_UNSUPPORTED_CALL_CLAIM');
  });
});
