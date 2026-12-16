import type { DbClient } from '@/lib/db/types';
import { logger } from '@/lib/observability/structured-log';
import { inspectWhatsAppDirectReadiness } from '../adapters/whatsapp-direct-readiness';

export const OPS_ALERT_DEDUPE_MINUTES = 30;
/** A channel that is paused on purpose is not an incident. */
const IGNORED_READINESS_CHECKS = new Set(['channel_enabled']);
type Env = Readonly<Record<string, string | undefined>>;
export interface OpsAlert { key: string; text: string }

/** Alerts carry technical names, codes and counts only. No contact data, no message text, no values. */
export function collectOpsAlerts(report: Awaited<ReturnType<typeof inspectWhatsAppDirectReadiness>>): OpsAlert[] {
  const alerts: OpsAlert[] = [];
  for (const check of report.checks) {
    if (check.required && !check.ready && !IGNORED_READINESS_CHECKS.has(check.name))
      alerts.push({ key: `readiness:${check.name}:${check.reason}`, text: `readiness ${check.name}: ${check.reason}` });
  }
  for (const item of report.obligations ?? []) {
    if (item.open_count > 0)
      alerts.push({ key: `obligation:${item.kind}`, text: `${item.kind}: ${item.open_count} abiertas, la mas vieja ${item.oldest_age_seconds ?? '?'}s` });
  }
  return alerts;
}

async function sendTelegram(token: string, chatId: string, text: string, fetchImpl: typeof fetch) {
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`TELEGRAM_HTTP_${response.status}`);
}

export async function runOpsAlerts(db: DbClient, env: Env = process.env, fetchImpl: typeof fetch = fetch):
  Promise<{ configured: boolean; alerts: number; sent: number; missing?: string[] }> {
  const token = env.OPS_ALERT_TELEGRAM_BOT_TOKEN?.trim(), chatId = env.OPS_ALERT_TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) {
    // Names only. Without this line an unconfigured deployment looks like "no incidents".
    const missing = [...(token ? [] : ['OPS_ALERT_TELEGRAM_BOT_TOKEN']), ...(chatId ? [] : ['OPS_ALERT_TELEGRAM_CHAT_ID'])];
    logger.warn({ event: 'ops_alerts_unconfigured', missing });
    return { configured: false, alerts: 0, sent: 0, missing };
  }
  const alerts = collectOpsAlerts(await inspectWhatsAppDirectReadiness(db, env));
  if (alerts.length === 0) return { configured: true, alerts: 0, sent: 0 };
  // The claim is the dedupe: only keys not alerted within the window come back.
  const claimed = await db<{ alert_key: string }[]>`
    INSERT INTO studyx_private.ops_alerts_sent(alert_key) SELECT k FROM unnest(${alerts.map(a => a.key)}::text[]) k
    ON CONFLICT (alert_key) DO UPDATE SET last_sent_at=clock_timestamp(), send_count=studyx_private.ops_alerts_sent.send_count+1
      WHERE studyx_private.ops_alerts_sent.last_sent_at < clock_timestamp() - make_interval(mins=>${OPS_ALERT_DEDUPE_MINUTES})
    RETURNING alert_key`;
  const fresh = alerts.filter(a => claimed.some(row => row.alert_key === a.key));
  if (fresh.length === 0) return { configured: true, alerts: alerts.length, sent: 0 };
  try {
    await sendTelegram(token, chatId, ['StudyX ops', ...fresh.map(a => `- ${a.text}`)].join('\n'), fetchImpl);
  } catch (error) {
    // Give the keys back so the next run retries instead of staying silent for the whole window.
    await db`UPDATE studyx_private.ops_alerts_sent SET last_sent_at='epoch'::timestamptz WHERE alert_key=ANY(${fresh.map(a => a.key)}::text[])`;
    logger.error({ event: 'ops.alerts_send_failed', reason: error instanceof Error ? error.message.slice(0, 40) : 'UNKNOWN' });
    return { configured: true, alerts: alerts.length, sent: 0 };
  }
  return { configured: true, alerts: alerts.length, sent: fresh.length };
}
