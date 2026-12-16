import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectOpsAlerts, runOpsAlerts } from '@/features/observability/application/ops-alerts';
import { logger } from '@/lib/observability/structured-log';
import type { DbClient } from '@/lib/db/types';

afterEach(() => vi.restoreAllMocks());

describe('ops alerts without Telegram settings', () => {
  const untouchedDb = (() => { throw new Error('DB_MUST_NOT_BE_USED'); }) as unknown as DbClient;

  it.each([
    [{}, ['OPS_ALERT_TELEGRAM_BOT_TOKEN', 'OPS_ALERT_TELEGRAM_CHAT_ID']],
    [{ OPS_ALERT_TELEGRAM_BOT_TOKEN: 'token' }, ['OPS_ALERT_TELEGRAM_CHAT_ID']],
    [{ OPS_ALERT_TELEGRAM_BOT_TOKEN: ' ', OPS_ALERT_TELEGRAM_CHAT_ID: '-1' }, ['OPS_ALERT_TELEGRAM_BOT_TOKEN']],
  ])('logs ops_alerts_unconfigured once per run with the missing names only: %j', async (env, missing) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const fetchMock = vi.fn<typeof fetch>();
    expect(await runOpsAlerts(untouchedDb, env, fetchMock))
      .toEqual({ configured: false, alerts: 0, sent: 0, missing });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ event: 'ops_alerts_unconfigured', missing });
  });
});

describe('support hold obligations reach the alert list', () => {
  it('turns support_hold_stale into an alert without any contact data', () => {
    const alerts = collectOpsAlerts({
      checks: [], obligations: [{ kind: 'support_hold_stale', open_count: 2, oldest_age_seconds: 300_000 }],
    } as unknown as Parameters<typeof collectOpsAlerts>[0]);
    expect(alerts).toEqual([{
      key: 'obligation:support_hold_stale',
      text: 'support_hold_stale: 2 abiertas, la mas vieja 300000s',
    }]);
  });
});
