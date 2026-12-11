import { createAgentAPostCallComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { sql } from '@/lib/db/orchestrator';
import { createRetellEventHandler } from '@/app/retell/eventos/handler';
import { sendOutboundMessage } from '@/features/messaging/application/send-outbound-message';
import { PostgresChannelIdentityStore } from '@/features/messaging/adapters/postgres-channel-identity-store';
import { AuthorizedEgressContentAuthorizer } from '@/features/messaging/adapters/authorized-egress-content-authorizer';

// This app is launched only against a disposable local database. There are no
// credentials or real provider implementations in its transport dependencies.
const gates = globalThis as typeof globalThis & { postCallBackupGates?: Array<{ callId: string; release: () => void }> };
export const backups = () => gates.postCallBackupGates ??= [];
export const handler = createRetellEventHandler({
  getSql: async () => sql,
  waitForAnalysis: callId => new Promise<void>(resolve => { backups().push({ callId, release: resolve }); }),
  composeFollowup: async input => {
    const { brief, call, context } = input;
    if (context.failure_code === 'TEST_REJECTED_TEXT') {
      let attempts = 0;
      return createAgentAPostCallComposer({
        environment: { DEEPSEEK_API_KEY: 'synthetic', AGENT_A_ADVISOR_NAME: 'Emma' },
        fetch: async () => {
          const text = ++attempts === 1 ? 'Visita https://example.test' : '¿Seguimos por aquí?';
          return Response.json({ output_text: JSON.stringify({ schema_version: 1, text }) });
        },
      })(input);
    }
    console.log(JSON.stringify({ event: 'fixture.composition', call_id: call.call_id, scenario: brief.scenario }));
    if (context.failure_code === 'TEST_COMPOSER_FAIL') throw new Error('TEST_COMPOSER_FAIL');
    return 'Podemos continuar por aquí con tu consulta.';
  },
  sendOutbound: input => sendOutboundMessage(input, {
    identities: new PostgresChannelIdentityStore(sql),
    channels: { whatsapp: { channel: 'whatsapp', provider: 'whatsapp_cloud',
      integrationId: 'post-call-http-fixture', maxTextLength: 4096,
      sendText: async value => {
        console.log(JSON.stringify({ event: 'fixture.physical_attempt', correlation_id: value.correlationId }));
        return { providerMessageId: `fixture.${value.correlationId}`, acceptedAt: new Date().toISOString() };
      } } },
    preferenceOrder: ['whatsapp'],
    contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
    sideEffectAuthorizer: { authorize: async () => ({ allowed: true, reason: null }) }, db: sql,
  }),
});
