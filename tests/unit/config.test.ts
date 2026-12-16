import { describe, expect, it } from 'vitest';
import {
  AGENT_A_REQUIRED_ENVIRONMENT,
  loadAgentACommercialConfig,
  loadAgentABrainConfig,
  loadConversationPipelineConfig,
} from '@/lib/config';

const environment = Object.fromEntries(
  AGENT_A_REQUIRED_ENVIRONMENT.map((key) => [key, key === 'BUSINESS_WORKSPACE_SLUG' ? 'studyx' : 'configured']),
) as NodeJS.ProcessEnv;

describe('loadAgentACommercialConfig', () => {
  it('returns the fixed workspace only when every commercial dependency is configured', () => {
    expect(loadAgentACommercialConfig(environment)).toEqual({ workspaceSlug: 'studyx' });
  });

  it.each(AGENT_A_REQUIRED_ENVIRONMENT)('fails closed when %s is absent', (missing) => {
    const incomplete = { ...environment, [missing]: '  ' } as NodeJS.ProcessEnv;

    expect(() => loadAgentACommercialConfig(incomplete))
      .toThrow(`MISSING_AGENT_A_CONFIG:${missing}`);
  });

  it('keeps the workspace slug validation on the mandatory commercial path', () => {
    expect(() => loadAgentACommercialConfig({ ...environment, BUSINESS_WORKSPACE_SLUG: 'wrong slug' }))
      .toThrow('INVALID_BUSINESS_CONFIG:BUSINESS_WORKSPACE_SLUG');
  });

  it('does not block a commercial turn when degradable providers are absent', () => {
    expect(loadAgentACommercialConfig({
      ...environment,
      GEMINI_API_KEY: '',
      GEMINI_MODEL: '',
      GOOGLE_SHEETS_CLIENT_EMAIL: '',
      GOOGLE_SHEETS_PRIVATE_KEY: '',
      GOOGLE_SHEETS_SPREADSHEET_ID: '',
      GOOGLE_SHEETS_TAB_NAME: '',
    })).toEqual({ workspaceSlug: 'studyx' });
  });
});

describe('payment link selection in the commercial gate', () => {
  const sandboxOnly = (() => {
    const copy = { ...environment, PAYMENT_LINK_ENVIRONMENT: 'test' } as Record<string, string | undefined>;
    for (const live of ['PAYMENT_LINK_12M', 'PAYMENT_LINK_6M', 'PAYMENT_LINK_CONTADO']) delete copy[live];
    return {
      ...copy,
      PAYMENT_LINK_SANDBOX_12M: 'configured',
      PAYMENT_LINK_SANDBOX_6M: 'configured',
      PAYMENT_LINK_SANDBOX_CONTADO: 'configured',
    } as unknown as NodeJS.ProcessEnv;
  })();

  it('accepts the sandbox names alone when PAYMENT_LINK_ENVIRONMENT=test', () => {
    expect(loadAgentACommercialConfig(sandboxOnly)).toEqual({ workspaceSlug: 'studyx' });
  });

  it.each(['PAYMENT_LINK_SANDBOX_12M', 'PAYMENT_LINK_SANDBOX_6M', 'PAYMENT_LINK_SANDBOX_CONTADO'])(
    'fails closed in test mode when %s is blank',
    (missing) => {
      expect(() => loadAgentACommercialConfig({ ...sandboxOnly, [missing]: ' ' }))
        .toThrow(`MISSING_AGENT_A_CONFIG:${missing}`);
    },
  );

  it('does not let live links substitute missing sandbox links', () => {
    expect(() => loadAgentACommercialConfig({
      ...sandboxOnly, PAYMENT_LINK_12M: 'live', PAYMENT_LINK_SANDBOX_12M: undefined,
    })).toThrow('MISSING_AGENT_A_CONFIG:PAYMENT_LINK_SANDBOX_12M');
  });

  it('keeps requiring the live names with PAYMENT_LINK_ENVIRONMENT=live or unset', () => {
    const withSandboxOnly = { ...environment, PAYMENT_LINK_12M: '', PAYMENT_LINK_SANDBOX_12M: 'x' };
    expect(() => loadAgentACommercialConfig(withSandboxOnly as NodeJS.ProcessEnv))
      .toThrow('MISSING_AGENT_A_CONFIG:PAYMENT_LINK_12M');
    expect(() => loadAgentACommercialConfig({ ...withSandboxOnly, PAYMENT_LINK_ENVIRONMENT: 'live' } as NodeJS.ProcessEnv))
      .toThrow('MISSING_AGENT_A_CONFIG:PAYMENT_LINK_12M');
  });

  it.each(['staging', 'TEST', ''])('rejects the unknown selector %j', (selector) => {
    expect(() => loadAgentACommercialConfig({ ...environment, PAYMENT_LINK_ENVIRONMENT: selector }))
      .toThrow('MISSING_AGENT_A_CONFIG:PAYMENT_LINK_ENVIRONMENT');
  });
});

describe('loadConversationPipelineConfig', () => {
  it('is disabled unless the exact true value is configured', () => {
    expect(loadConversationPipelineConfig({})).toEqual({ enabled: false });
    expect(loadConversationPipelineConfig({ CONVERSATION_PIPELINE_V1_ENABLED: '' }))
      .toEqual({ enabled: false });
    expect(loadConversationPipelineConfig({ CONVERSATION_PIPELINE_V1_ENABLED: 'invalid' }))
      .toEqual({ enabled: false });
  });

  it('accepts a trimmed case-insensitive true value', () => {
    expect(loadConversationPipelineConfig({ CONVERSATION_PIPELINE_V1_ENABLED: ' TRUE ' }))
      .toEqual({ enabled: true });
  });
});

describe('loadAgentABrainConfig', () => {
  it.each([
    [{}, { enabled: false, shadow: false, mode: 'legacy', ready: true }],
    [{ AGENT_A_BRAIN_V1_SHADOW: 'true' }, { enabled: false, shadow: true, mode: 'shadow', ready: true }],
    [{ AGENT_A_BRAIN_V1_ENABLED: 'true' }, { enabled: true, shadow: false, mode: 'authoritative', ready: true }],
    [{ AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'true' },
      { enabled: true, shadow: true, mode: 'invalid', ready: false }],
  ] as const)('maps %j to an explicit rollout mode', (input, expected) => {
    expect(loadAgentABrainConfig(input)).toEqual(expected);
  });

  it('fails closed for non-boolean values', () => {
    expect(loadAgentABrainConfig({
      AGENT_A_BRAIN_V1_ENABLED: 'yes', AGENT_A_BRAIN_V1_SHADOW: '1',
    })).toEqual({ enabled: false, shadow: false, mode: 'legacy', ready: true });
  });
});
