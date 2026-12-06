import { it, expect, vi } from 'vitest';
import { checkMetaTestNumber } from '../../../scripts/lib/check-meta-test-number';
const cfg = { version: 'v23.0', waba: '123', id: '456', token: 'fake' };
it('requires the sender to belong to the selected account, including later pages', async () => {
  const get = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ data: [], paging: { next: 'https://other.invalid/', cursors: { after: 'xyz' } } }),
    )
    .mockResolvedValueOnce(Response.json({ data: [{ id: '456', display_phone_number: '+1 202 555 0199' }] }));
  await checkMetaTestNumber(cfg, get);
  expect(String(get.mock.calls[1][0])).toContain('https://graph.facebook.com/v23.0/123/phone_numbers?');
  expect(get.mock.calls[1][1]?.method).toBeUndefined();
});
it('refuses the actual customer-facing StudyX phone and mismatched accounts', async () => {
  await expect(
    checkMetaTestNumber(cfg, async () =>
      Response.json({ data: [{ id: '456', display_phone_number: '+1 (786) 916-4375' }] }),
    ),
  ).rejects.toThrow('WRONG_SENDING_NUMBER');
  await expect(checkMetaTestNumber(cfg, async () => Response.json({ data: [{ id: '789' }] }))).rejects.toThrow(
    'NUMBER_NOT_IN_ACCOUNT',
  );
});
