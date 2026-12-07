import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const WORKFLOW = new URL(
  '../../../src/features/orchestration/application/run-agent-a-turn.ts',
  import.meta.url,
);
const RUNNER = new URL('../../../scripts/run-agent-a-conversations.ts', import.meta.url);

const LEGACY_DIRECT_MATCHERS = /match(?:CallHandoff|PaymentSelection|ContactCapture|CourseFacts|ConversationClose|CourseDiscovery|DeterministicGreeting)/u;

describe('commercial router wiring parity', () => {
  it('both channel adapters invoke the same shared motor', async () => {
    for (const file of ['../../../botpress-agent/src/workflows/processInboundTurn.ts',
      '../../../src/features/messaging/application/run-whatsapp-direct-job.ts']) {
      const source = await readFile(new URL(file, import.meta.url), 'utf8');
      expect(source).toContain('runAgentATurn(');
      expect(source).toContain('orchestration/application/run-agent-a-turn');
    }
  });
  it.each([
    ['shared Agent A motor', WORKFLOW, "from '../../../../botpress-agent/src/utils/commercial-router'"],
    ['local runner', RUNNER, "from '../botpress-agent/src/utils/commercial-router'"],
  ])('%s delegates capability ordering to the shared router', async (_name, file, expectedImport) => {
    const source = await readFile(file, 'utf8');

    expect(source).toContain(expectedImport);
    expect(source).toContain('routeCommercialTurn({');
    expect(source).not.toMatch(LEGACY_DIRECT_MATCHERS);
  });

  it.each([
    ['shared Agent A motor', WORKFLOW],
    ['local runner', RUNNER],
  ])('%s applies the final decision policy exactly once', async (_name, file) => {
    const source = await readFile(file, 'utf8');
    const callSites = source.match(/\bapplyDecisionPolicy\s*\(/gu) ?? [];

    expect(callSites).toHaveLength(1);
  });

  it.each([
    ['shared Agent A motor', WORKFLOW],
    ['local runner', RUNNER],
  ])('%s constrains model output to advisory exactly once', async (_name, file) => {
    const source = await readFile(file, 'utf8');
    const callSites = source.match(/\bconstrainModelToAdvisory\s*\(/gu) ?? [];

    expect(callSites).toHaveLength(1);
    expect(source).toContain('if (decisionWasModel)');
  });

  it('local runner commits the same router-authorized course as Botpress', async () => {
    const source = await readFile(RUNNER, 'utf8');

    expect(source).toContain('authorized_offering_code: authorizedOfferingCode');
  });
});
