import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '@/lib/db/types';

const ids = { contact_id: '00000000-0000-4000-8000-000000000001', conversation_id: '00000000-0000-4000-8000-000000000002' };

async function load(rows: unknown[]) {
  vi.stubEnv('DATABASE_URL', 'postgres://unit:unit@localhost:5432/unit');
  const { readOpenPurchasesV1 } = await import('@/features/payments/application/read-open-purchases');
  const db = (async () => rows) as unknown as DbClient;
  return readOpenPurchasesV1({ workspace_slug: 'studyx', ...ids }, db);
}

describe('readOpenPurchasesV1 mapping', () => {
  it('maps an unpaid delivered link and never exposes the checkout URL', async () => {
    const purchases = await load([{
      offering_code: 'excel_integral', offering_name: 'Excel Integral', plan_code: 'one_time', status: 'reserved',
      environment: 'test', link_delivered_at: new Date('2026-12-10T15:00:00.000Z'), paid_at: null,
      enrollment_status: null, access_message_status: null, access_sent_at: null, checkout_url: 'https://pay.example.test/secret',
    }]);
    expect(purchases).toEqual([{
      offering_code: 'excel_integral', offering_name: 'Excel Integral', plan_code: 'one_time', status: 'reserved',
      environment: 'test', link_delivered_at: '2026-12-10T15:00:00.000Z', paid_at: null,
    }]);
    expect(JSON.stringify(purchases)).not.toContain('secret');
  });

  it('keeps an undelivered link as null and maps the fulfillment of a paid purchase', async () => {
    const purchases = await load([{
      offering_code: 'ingles_1', offering_name: 'Inglés 1', plan_code: 'monthly_12', status: 'paid', environment: 'live',
      link_delivered_at: null, paid_at: '2026-12-09T10:00:00.000Z',
      enrollment_status: 'active', access_message_status: 'sent', access_sent_at: new Date('2026-12-09T10:05:00.000Z'),
    }]);
    expect(purchases).toEqual([{
      offering_code: 'ingles_1', offering_name: 'Inglés 1', plan_code: 'monthly_12', status: 'paid', environment: 'live',
      link_delivered_at: null, paid_at: '2026-12-09T10:00:00.000Z',
      fulfillment: { enrollment_status: 'active', access_message_status: 'sent', access_sent_at: '2026-12-09T10:05:00.000Z' },
    }]);
  });

  it('returns an empty list when nothing is open', async () => {
    expect(await load([])).toEqual([]);
  });
});
