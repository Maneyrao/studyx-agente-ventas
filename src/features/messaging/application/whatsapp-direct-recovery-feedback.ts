import { z } from '@bpinternal/zui';
import { TurnRejectionV1Schema } from '../../../../botpress-agent/src/schemas/turn-rejection';
import type { RecoveryFeedbackV1 } from '../../../../botpress-agent/src/lib/conversation/recovery-feedback';
import type { ClaimedTurn } from '../../../../botpress-agent/src/schemas/contracts';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppInboxJob } from '../ports/whatsapp-inbox-jobs';
const schema = z.object({ batch_id:z.string().uuid(),conversation_id:z.string().uuid(),turn_id:z.string().uuid(),
  selected_offering_code:z.string().max(160).nullable(),rejection:TurnRejectionV1Schema }).strict();

export async function readDirectRecoveryFeedback(db: DbClient, job: WhatsAppInboxJob, turn: ClaimedTurn): Promise<RecoveryFeedbackV1|null> {
  const [row]=await db<Array<{direct_recovery_feedback:unknown}>>`SELECT b.direct_recovery_feedback FROM inbound_batches b
    JOIN studyx_private.whatsapp_webhook_inbox i ON i.direct_batch_id=b.id
    WHERE b.id=${turn.batch.id}::uuid AND b.representative_turn_id=${turn.turn_id}::uuid AND i.id=${job.captureId}::uuid
      AND i.workspace_id=${job.scope.workspaceId}::uuid AND i.business_account_id=${job.scope.wabaId} AND i.phone_number_id=${job.scope.phoneNumberId}`;
  const value=schema.safeParse(row?.direct_recovery_feedback);
  return value.success && value.data.batch_id===turn.batch.id && value.data.turn_id===turn.turn_id
    && value.data.conversation_id===turn.batch.conversation_id ? value.data : null;
}

/** Caller holds current route/freshness checks in the same transaction as this claim-fenced write. */
export async function persistDirectRecoveryFeedback(db:DbClient,turn:ClaimedTurn,feedback:RecoveryFeedbackV1) {
  const value=schema.parse(feedback);
  if(value.batch_id!==turn.batch.id||value.turn_id!==turn.turn_id||value.conversation_id!==turn.batch.conversation_id)
    throw new Error('DIRECT_RECOVERY_IDENTITY_MISMATCH');
  const rows=await db`UPDATE inbound_batches SET direct_recovery_feedback=${db.json(value)}
    WHERE id=${turn.batch.id}::uuid AND representative_turn_id=${turn.turn_id}::uuid
      AND claim_token=${turn.batch.claim_token}::uuid AND state='claimed'
      AND NOT EXISTS(SELECT 1 FROM agent_decisions WHERE turn_id=${turn.turn_id}::uuid) RETURNING id`;
  if(!rows.length)throw new Error('DIRECT_RECOVERY_CLAIM_LOST');
}
