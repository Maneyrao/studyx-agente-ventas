import { sql } from '../src/lib/db/orchestrator';
import { recoverWhatsAppLead } from '../src/features/messaging/application/recover-whatsapp-lead';

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !/^--apply=[0-9a-f]{64}$/u.test(args[0]))) throw new Error('CRM_BAD_ARGS');
  console.log(await recoverWhatsAppLead(sql, process.env.STUDYX_RECOVERY_PARTICIPANT ?? '', args[0]?.slice(8)));
} catch (error) {
  console.error(error instanceof Error && /^CRM_[A-Z_]+$/u.test(error.message) ? error.message : 'CRM_RECOVERY_FAILED');
  process.exitCode = 1;
} finally {
  await sql.end();
}
