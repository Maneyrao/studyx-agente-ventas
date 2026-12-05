import { setTimeout } from 'node:timers/promises';
import { requireLocalWhatsAppPreviewDatabase } from '@/features/messaging/domain/whatsapp-preview-input';

async function main() {
  const captureId = process.argv[2];
  if (!captureId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(captureId)) {
    throw new Error('EXPECTED_WHATSAPP_CAPTURE_UUID');
  }
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('WHATSAPP_PREVIEW_DEEPSEEK_KEY_REQUIRED');
  // Apply process-local safety settings before any DB-dependent module loads.
  process.env.DATABASE_URL = requireLocalWhatsAppPreviewDatabase(process.env.STUDYX_WHATSAPP_PREVIEW_DATABASE_URL);
  process.env.AGENT_A_BRAIN_V1_ENABLED = 'false';
  process.env.AGENT_A_BRAIN_V1_SHADOW = 'true';
  const [{ runCapturedWhatsAppPreview }, { sql }] = await Promise.all([
    import('./lib/run-whatsapp-preview-turn'), import('@/lib/db/orchestrator'),
  ]);
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = await runCapturedWhatsAppPreview(captureId, apiKey);
      if (result.outcome === 'waiting' && 'retryAfterMs' in result) {
        await setTimeout(Math.max(100, Math.min(5000, result.retryAfterMs)));
        continue;
      }
      // Draft text stays in the isolated DB rather than in command logs.
      console.info(JSON.stringify({ outcome: result.outcome, batch_id: result.batchId,
        conversation_id: result.conversationId, turn_id: result.turnId }));
      return;
    }
    throw new Error('WHATSAPP_PREVIEW_BATCH_STILL_WAITING');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch(error => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/u.test(error.message)
    ? error.message : 'WHATSAPP_PREVIEW_FAILED';
  console.error(code);
  process.exitCode = 1;
});
