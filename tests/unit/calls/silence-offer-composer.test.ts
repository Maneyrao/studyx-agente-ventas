import { describe, expect, it, vi } from 'vitest';
import { composeSilenceOffer, SILENCE_OFFER_ANGLES } from '@/features/calls/adapters/agent-a-post-call-narrative';

function provider(text = 'Si prefieres, también puedo seguir asesorándote por llamada, te sirve?') {
  return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ schema_version: 1, text }) }] }],
  }));
}
const request = (fetch: ReturnType<typeof provider>) => JSON.parse(String(fetch.mock.calls[0][1]?.body));
const env = { DEEPSEEK_API_KEY: 'test-key' } as unknown as NodeJS.ProcessEnv;

describe('composeSilenceOffer', () => {
  it('uses the owner tone (keep advising by call) and never the fixed «más cómodo que escribir» formula', async () => {
    const fetch = provider();
    await composeSilenceOffer({ course: 'Fotografía Profesional', previouslyOffered: false }, env, fetch, () => 0);
    const body = request(fetch);
    expect(body.instructions).toContain('si prefieres, puedo seguir asesorándote por llamada');
    expect(body.instructions).not.toMatch(/alternativa cómoda a escribir/u);
    expect(body.instructions).toMatch(/no uses .*más cómodo que escribir/iu);
  });

  it('gives each offer a different angle so customers do not all receive the same sentence', async () => {
    expect(SILENCE_OFFER_ANGLES.length).toBeGreaterThanOrEqual(4);
    const angles = new Set<string>();
    for (let i = 0; i < SILENCE_OFFER_ANGLES.length; i++) {
      const fetch = provider();
      await composeSilenceOffer({ course: null, previouslyOffered: false }, env, fetch, () => i / SILENCE_OFFER_ANGLES.length);
      angles.add(JSON.parse(request(fetch).input).angle);
    }
    expect(angles.size).toBe(SILENCE_OFFER_ANGLES.length);
  });

  it('keeps the composed text untouched apart from the opening question mark', async () => {
    const fetch = provider('¿Si prefieres, sigo asesorándote por llamada?');
    await expect(composeSilenceOffer({ course: null, previouslyOffered: true, previousInvitation: 'x' }, env, fetch, () => 0.5))
      .resolves.toBe('Si prefieres, sigo asesorándote por llamada?');
  });
});
