import { afterEach, describe, expect, it, vi } from 'vitest';
import { officialVoiceMaterial, STUDYX_STORIES } from '@/features/calls/domain/retell-material';
import { COURSE_PROGRAM_ASSETS_V1 } from '@/shared/catalog/course-programs';
import { STUDYX_AGENT_A_CANONICAL_PROMPT } from '@/shared/prompts/studyx-agent-a-canonical.generated';
import { buildRetellMaterialAuthorization } from '@/features/calls/adapters/postgres-retell-orchestration-store';

describe('official voice materials', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('authorizes the registered PDF for each course without taking URLs from the caller', () => {
    vi.stubEnv('STUDYX_PUBLIC_ASSET_BASE_URL', 'https://assets.example.test/');
    for (const [code, asset] of COURSE_PROGRAM_ASSETS_V1) {
      const material = officialVoiceMaterial('temario', code)!;
      expect(material.content).toContain('https://assets.example.test/' + asset.document.path);
      expect(buildRetellMaterialAuthorization(material.content, material.metadata), code).not.toBeNull();
    }
    expect(officialVoiceMaterial('temario', 'https://example.test/injected')).toBeNull();
  });
  it('uses only named cases from the current canonical prompt', () => {
    for (const story of Object.values(STUDYX_STORIES)) expect(STUDYX_AGENT_A_CANONICAL_PROMPT).toContain(story);
    expect(officialVoiceMaterial('testimonios', 'introduccion_catering')?.content).toContain('Cristian y Ana María');
    expect(officialVoiceMaterial('testimonios', 'diseno_photoshop')?.content).toContain('Amparo y Edson');
  });
});
