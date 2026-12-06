import { setTimeout as sleep } from 'node:timers/promises';
import { requireLocalWhatsAppPreviewDatabase } from '../src/features/messaging/domain/whatsapp-preview-input';
import { checkMetaTestNumber } from './lib/check-meta-test-number';
import { createMetaTestHttp } from './lib/meta-test-http';
import { ingestMetaTestTick, respondMetaTestTick } from './lib/meta-test-queue';

async function start() {
  requireLocalWhatsAppPreviewDatabase(process.env.DATABASE_URL);
  const id = process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID ?? '',
    waba = process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID ?? '';
  const version = process.env.WHATSAPP_CLOUD_GRAPH_API_VERSION ?? '',
    token = process.env.WHATSAPP_CLOUD_ACCESS_TOKEN ?? '';
  const recipients = [...new Set((process.env.STUDYX_META_TEST_RECIPIENTS ?? '').split(',').map((n) => n.trim()))];
  const port = Number(process.env.STUDYX_META_TEST_PORT ?? 8788);
  if (
    ![id, waba].every((v) => /^\d{1,32}$/.test(v)) ||
    !/^v[1-9]\d?\.\d+$/.test(version) ||
    !token ||
    !recipients.every((n) => /^\+[1-9]\d{7,14}$/.test(n) && !n.startsWith('+999')) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  )
    throw new Error('META_TEST_INVALID_CONFIGURATION');
  const { sql } = await import('@/lib/db/orchestrator');
  try {
    const [workspace] = await sql<
      { id: string }[]
    >`SELECT id FROM public.workspaces w WHERE w.slug='studyx-meta-test'
       AND w.environment IN ('staging','sandbox') AND w.status='active'
       AND EXISTS(SELECT 1 FROM public.offerings o WHERE o.workspace_id=w.id AND o.status='active')`;
    if (!workspace) throw new Error('META_TEST_APPLY_CATALOG_SQL');
    // These reads exercise privileges of the actual worker role before public GET can succeed.
    await sql`SELECT j.batch_id FROM studyx_private.meta_test_batches j
      JOIN studyx_private.meta_test_ingested i ON i.batch_id=j.batch_id LIMIT 0`;
    await sql`SELECT outbound_id FROM studyx_private.meta_test_deliveries LIMIT 0`;
    await sql`SELECT preview_batch_id FROM studyx_private.whatsapp_webhook_inbox LIMIT 0`;
    const { WhatsAppCloudChannel } = await import('@/features/messaging/adapters/whatsapp-cloud.channel');
    const { sendMetaTestPart, reconcileMetaTestStatuses, signalMetaTestTyping } = await import(
      '@/features/messaging/adapters/meta-test-delivery'
    );
    const { prepareMetaTestTurn } = await import('./lib/prepare-meta-test-turn');
    const { ingestMetaTestCapture } = await import('@/lib/services/ingestion.service');
    const handlers = await import('@/app/api/webhooks/whatsapp/route');
    // Read only. Verify ownership of the configured ID before listening, and explicitly exclude the real StudyX number.
    await checkMetaTestNumber({ version, waba, id, token });
    if (process.argv.includes('--check')) {
      console.log('Configuración local, catálogo y acceso de lectura al número de Meta verificados. Sin envíos.');
      return;
    }
    const scope = { workspaceId: workspace.id, businessAccountId: waba, phoneNumberId: id, recipients };
    const channel = new WhatsAppCloudChannel({
      accessToken: token,
      phoneNumberId: id,
      graphApiVersion: version,
      integrationId: waba + ':' + id,
      timeoutMs: 10_000,
    });
    const server = createMetaTestHttp(handlers);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    console.log(`Prueba Meta escuchando en 127.0.0.1:${port}/api/webhooks/whatsapp. Ctrl+C para detenerla.`);
    let stopped = false;
    const stop = () => {
      stopped = true;
      server.close();
      server.closeIdleConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const loop = async (task: () => Promise<unknown>, ms: number) => {
      while (!stopped) {
        try {
          await task();
        } catch (e) {
          console.error(
            'Meta test:',
            e instanceof Error && /^[A-Z0-9_]{1,90}$/.test(e.message) ? e.message : 'WORKER_RETRY',
          );
        }
        if (!stopped) await sleep(ms);
      }
    };
    await Promise.all([
      loop(() => ingestMetaTestTick(sql, scope, ingestMetaTestCapture), 500),
      loop(
        () =>
          respondMetaTestTick(sql, scope, {
            prepare: (batch, trace) =>
              prepareMetaTestTurn(batch, trace, process.env.DEEPSEEK_API_KEY!, signalMetaTestTyping),
            send: (part, phone, traceId) => sendMetaTestPart({ ...scope, part, phone, traceId }, channel),
          }),
        600,
      ),
      loop(() => reconcileMetaTestStatuses(scope.workspaceId, waba, id), 2000),
    ]);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
start().catch((e) => {
  console.error(e instanceof Error && /^[A-Z0-9_]{1,100}$/.test(e.message) ? e.message : 'META_TEST_START_FAILED');
  process.exitCode = 1;
});
