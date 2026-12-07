import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '@/lib/db/types';
vi.mock('@/lib/db/orchestrator', () => ({ sql: undefined }));
const { upsertInboundLeadProjection } = await import('@/lib/services/projection.service');

describe('inbound lead projection strict recovery', () => {
  it('preserves default best-effort behavior and throws a sanitized failure only for strict callers', async () => {
    const broken = vi.fn(async () => { throw new Error('private database detail'); }) as unknown as DbClient;
    const input = { contactId: '18a823e8-27c2-4279-9956-058f45f33cd5', phone: '+5491169004497', traceId: '18a823e8-27c2-4279-9956-058f45f33cd5' };
    const deps = { sql: broken, loadSheetsConfig: () => ({ spreadsheetId: 'fixture', tabName: 'Leads' }),
      loadWorkspaceConfig: () => ({ workspaceSlug: 'studyx' }) };
    expect(await upsertInboundLeadProjection(input, deps)).toBe('skipped');
    await expect(upsertInboundLeadProjection(input, { ...deps, strict: true })).rejects.toThrow(/^INBOUND_LEAD_PROJECTION_UNAVAILABLE$/u);
  });
});
