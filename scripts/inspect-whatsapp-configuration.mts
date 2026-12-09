/** Value-safe local environment inspection: no .env loading, network calls or writes. */
import {inspectWhatsAppDirectEnvironment} from '../src/features/observability/domain/whatsapp-direct-readiness.ts';
const report=inspectWhatsAppDirectEnvironment();
console.log(JSON.stringify({ready:report.ready,checks:report.checks,stabilization_mode:report.stabilizationMode,stabilization_blocks:report.stabilizationBlocks},null,2));
process.exitCode=report.ready?0:1;
